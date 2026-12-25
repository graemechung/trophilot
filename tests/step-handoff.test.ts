import { expect, test } from "bun:test";
import { createHandoff, type Start } from "../src/step-handoff";
import { operationJournal } from "../src/operation-journal";
import { acquireLegacy } from "../src/execution-fence";
import type { BoundaryPort, Observation } from "../src/boundary";

function fixture(overrides: Partial<Observation> = {}) {
  const from = { providerID: "p", id: "a" }, target = { ...from, id: "b" };
  const state: Observation = { activity: "busy", model: from, generation: "g", tools: 0, pending: 0, ...overrides };
  const actions: string[] = [];
  const map = new Map();
  const journal = operationJournal({ get: async k => map.get(k), set: async (k,v) => { map.set(k,v); } });
  const port: BoundaryPort = {
    observe: async () => ({ ...state }),
    switchAtBoundary: async (_,model) => { actions.push("switch"); state.model = model; },
    continue: async (_,compression) => { actions.push(compression ? "compress" : "continue"); },
  };
  const api = createHandoff(port,journal);
  const request: Start = { id: crypto.randomUUID(), session: crypto.randomUUID(), root: "r", nodeKey: "n",
    digest: "d", timeout: 500, compression: true, role: "deep", from, target, validate: async () => {} };
  return { api, state, actions, journal, port, request };
}
test("one tool settles before step; one switch + steer; confirmation needs a target execution", async () => {
  const { api, request, actions, state } = fixture({ tools: 1, token: "t" });
  expect((await api.start(request)).phase).toBe("waiting_tool");
  state.tools = 0;
  const [result, duplicate] = await Promise.all([api.step(request.session),api.step(request.session)]);
  expect(duplicate).toBeUndefined();
  expect(result?.phase).toBe("awaiting_execution");
  expect((await api.executed(request.session,"msg",request.target))?.executionVerified).toBeTrue();
  expect((await api.start(request)).phase).toBe("confirmed");
  expect(actions).toEqual(["switch","compress"]);
});
test("idle adopts without steer; mismatch after send remains uncertain, never retries", async () => {
  const idle = fixture({ activity:"idle" });
  expect((await idle.api.start(idle.request)).phase).toBe("adopted");
  expect(idle.actions).toEqual(["switch"]);
  const lost = fixture({ activity:"idle" });
  lost.port.switchAtBoundary = async () => { lost.actions.push("sent"); };
  expect(await lost.api.start(lost.request)).toMatchObject({ phase:"uncertain", reason:"READBACK_MISMATCH" });
  await createHandoff(lost.port,lost.journal).status("r",lost.request.id,"operationReconcile");
  expect(lost.actions).toEqual(["sent"]);
});
test("multiple tools, inbox, cancellation and timeout prevent dispatch", async () => {
  for (const [change,code] of [[{ tools:2 },"MULTIPLE_TOOLS"],[{ pending:1 },"INPUT_PENDING"]] as const) {
    const { api, request, actions } = fixture(change);
    expect((await api.start(request)).reason).toBe(code);
    expect(actions).toEqual([]);
  }
  const { api, request, actions } = fixture();
  await api.start(request);
  expect((await api.status("r",request.id,"operationCancel")).phase).toBe("cancelled");
  await api.step(request.session);
  expect(actions).toEqual([]);
  const timeout = fixture();
  await timeout.api.start({ ...timeout.request, timeout: 5 });
  await Bun.sleep(20);
  expect((await timeout.api.status("r",timeout.request.id,"operationStatus")).reason).toBe("TIMEOUT");
  expect(timeout.actions).toEqual([]);
});
test("automatic mode cannot escalate an idle decision; tool churn invalidates an armed boundary", async () => {
  const automatic = fixture();
  expect((await automatic.api.start({ ...automatic.request, activity: "idle" })).reason).toBe("MODE_EXCLUDED");
  expect(automatic.actions).toEqual([]);
  const pending = fixture({ toolEpoch: 1 });
  await pending.api.start(pending.request);
  pending.state.toolEpoch = 2;
  expect((await pending.api.step(pending.request.session))?.reason).toBe("TOOL_UNTRACKED");
  expect(pending.actions).toEqual([]);
});
test("restart fences a different UUID after an ambiguous dispatch and never sends again", async () => {
  const { api, request, actions, port, journal } = fixture({ activity:"idle" });
  port.switchAtBoundary = async () => { actions.push("switch"); throw Error(); };
  expect((await api.start(request)).phase).toBe("uncertain");
  const restarted = createHandoff(port,journal);
  await expect(restarted.start({ ...request, id: crypto.randomUUID() })).rejects.toThrow("OPERATION_CONFLICT");
  expect(() => acquireLegacy(request.session)).toThrow("OPERATION_CONFLICT");
  expect((await restarted.status("r", request.id, "operationReconcile")).phase).toBe("uncertain");
  expect(() => acquireLegacy(request.session)).toThrow("OPERATION_CONFLICT");
  expect(actions).toEqual(["switch"]);
});
test("journal stalls at switch and continuation intents expire the step without late dispatch", async () => {
  for (const phase of ["switch_pending","continuation_pending"]) {
    const {api,request,journal,actions} = fixture();
    const release = Promise.withResolvers<void>();
    const write = journal.write;
    journal.write = async row => {
      if (row.result && "phase" in row.result && row.result.phase === phase) await release.promise;
      await write(row);
    };
    await api.start({...request,timeout:40});
    const op = await Promise.race([api.step(request.session),Bun.sleep(400).then(() => undefined)]);
    expect(op?.reason).toBe("TIMEOUT");
    expect(op?.phase).toBe(phase === "switch_pending" ? "blocked" : "uncertain");
    release.resolve();
    await Bun.sleep(5);
    expect(actions).toEqual(phase === "switch_pending" ? [] : ["switch"]);
    if (phase === "continuation_pending") expect(() => acquireLegacy(request.session)).toThrow("OPERATION_CONFLICT");
  }
});
test("timed out dispatch remains fenced until explicit reconciliation of a verified terminal receipt", async () => {
  const {api,request,journal,port} = fixture();
  const complete = Promise.withResolvers<void>();
  port.switchAtBoundary = () => complete.promise;
  await api.start({...request,timeout:40});
  expect((await api.step(request.session))?.phase).toBe("uncertain");
  expect(() => acquireLegacy(request.session)).toThrow("OPERATION_CONFLICT");
  complete.resolve();
  const row = (await journal.read(request.id))!;
  if (!row.result || !("phase" in row.result)) throw Error();
  await journal.write({...row,intent:"ack",result:{...row.result,phase:"confirmed",switchVerified:true,executionVerified:true,canCancel:false}});
  expect(() => acquireLegacy(request.session)).toThrow("OPERATION_CONFLICT");
  await api.status("r",request.id,"operationReconcile");
  acquireLegacy(request.session)();
});
test("execution changing during a switch cannot be reported as idle adoption", async () => {
  const { api, request, state, port } = fixture({ activity:"idle" });
  port.switchAtBoundary = async (_, model) => { state.model = model; state.generation = "another"; };
  expect(await api.start(request)).toMatchObject({ phase:"uncertain",reason:"EXECUTION_CHANGED" });
});
