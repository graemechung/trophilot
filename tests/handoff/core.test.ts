import { expect, test } from "bun:test";
import type { ModelRefInput } from "../../src/host";
import {
  createHandoffCoordinator,
  emptyHandoffGraph,
  handoffResultSchema,
  validateHandoffGraph,
  type HandoffEvidence,
  type HandoffHost,
  type HandoffMessage,
  type HandoffRequest,
  type HandoffResult,
  type HandoffSwitch,
  type HandoffSwitchPort,
} from "../../src/handoff/core";
import type { Journal } from "../../src/handoff/journal";

const model = { id: "target", providerID: "provider", variant: "high" };
const begin = { action: "begin", operationID: "op", childID: "child", model } as const;
const actions = ["status", "verify", "commit", "confirm", "abandon"] as const;
const success = (phase: Extract<HandoffResult, { ok: true }>["phase"]) =>
  ({ ok: true as const, operationID: "op", phase });
const failure = (reason: Extract<HandoffResult, { ok: false }>["reason"]) =>
  ({ ok: false as const, reason });
const receipt = (m: HandoffMessage) => ({ sessionID: m.childID, messageID: m.messageID });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(correlatedSwitch?: HandoffSwitchPort) {
  const state = {
    parent: "parent",
    id: "child",
    current: undefined as ModelRefInput | undefined,
    active: false as boolean | undefined,
    inbox: false as boolean | undefined,
    evidence: undefined as HandoffEvidence | undefined,
    data: null as string | null,
    version: 0,
    reads: 0,
    switches: 0,
    messages: [] as HandoffMessage[],
  };
  const journal: Journal = {
    async read() { return { version: String(state.version), data: state.data }; },
    async write(version, data) {
      if (version !== String(state.version)) throw Error("stale private version");
      state.data = data;
      state.version++;
    },
  };
  const host: HandoffHost = {
    correlatedSwitch,
    async get() {
      state.reads++;
      return { id: state.id, parentID: state.parent, model: state.current };
    },
    async active() { state.reads++; return state.active; },
    async inbox() { state.reads++; return state.inbox; },
    async switchModel(_, target) {
      state.switches++;
      state.current = target;
    },
    async synthetic(message) {
      state.messages.push(message);
      return receipt(message);
    },
    async receipt() { state.reads++; return undefined; },
    async execution() { state.reads++; return state.evidence; },
  };
  const rebuild = () => createHandoffCoordinator({ journal, host });
  const { run } = rebuild();
  const act = (action: typeof actions[number], signal?: AbortSignal) =>
    run({ action, operationID: "op" }, "parent", signal);
  async function paused() {
    state.active = true;
    expect(await run({ ...begin, pause: true }, "parent")).toEqual(success("pause_queued"));
    state.active = false;
  }
  return { state, journal, host, rebuild, run, act, paused };
}

test("six actions bind the parent, validate inputs and expose only local status", async () => {
  const { state, run, act } = fixture();
  const requests: HandoffRequest[] = [begin, ...actions.map(action => ({ action, operationID: "op" }))];
  expect(await run(begin, "parent")).toEqual(success("ready"));
  const { reads, version } = state;
  for (const request of requests) {
    for (const owner of [undefined, " ", "other"]) {
      expect(await run(request, owner)).toEqual(failure("unauthorized"));
    }
    for (const patch of [{ operationID: "" }, { ownerID: "parent" }]) {
      expect(await run({ ...request, ...patch }, "parent")).toEqual(failure("invalid_input"));
    }
  }
  expect(await run({ action: "status", operationID: "missing" }, "parent")).toEqual(failure("unauthorized"));
  expect(await act("status")).toEqual(success("ready"));
  expect(state.reads).toBe(reads);
  expect(state.version).toBe(version);
  expect(handoffResultSchema.safeParse({ ...success("ready"), note: "private" }).success).toBe(false);
});

test("refuses self, non-child, unknown, busy without pause, and pending inbox", async () => {
  for (const params of [
    { id: "other" }, { parent: "other" }, { active: undefined }, { inbox: undefined },
    { active: true }, { inbox: true },
  ]) {
    const { state, run } = fixture();
    Object.assign(state, params);
    expect((await run(begin, "parent")).ok).toBe(false);
    expect(state.messages).toHaveLength(0);
    expect(state.version).toBe(0);
  }
  const { state, run } = fixture();
  expect(await run({ ...begin, childID: "parent" }, "parent")).toEqual(failure("unauthorized"));
  expect(state.reads).toBe(0);
});

test("idle stays silent; repeated IDs are immutable through confirmation and reconstruction", async () => {
  const { state, run, act, host, rebuild } = fixture();
  const req = { ...begin, pause: true };
  expect(await run(req, "parent")).toEqual(success("ready"));
  for (const patch of [{ pause: false }, { childID: "other" }, { model: { ...model, variant: "low" } }]) {
    expect((await run({ ...req, ...patch }, "parent")).ok).toBe(false);
  }
  expect(await act("commit")).toEqual(success("adopted"));
  expect(await act("commit")).toEqual(success("adopted"));
  expect(await act("confirm")).toEqual(success("adopted"));
  const proof = { sessionID: "child", operationID: "op", model };
  for (const patch of [
    { sessionID: "other" }, { operationID: "other" }, { model: { ...model, variant: "low" } },
    { model: { ...model, providerID: "other" } }, { model: { ...model, id: "other" } },
    { createdAt: 0 }, { createdAt: NaN }, { messageID: "unrelated" },
  ]) {
    host.execution = async ({ after }) => ({ ...proof, createdAt: after + 1, ...patch });
    expect(await act("confirm")).toEqual(success("adopted"));
  }
  host.execution = async ({ after }) => ({ ...proof, createdAt: after });
  expect(await act("confirm")).toEqual(success("adopted"));
  host.execution = async ({ after }) => ({ ...proof, createdAt: after + 1 });
  expect(await act("confirm")).toEqual(success("confirmed"));
  expect(await rebuild().run(req, "parent")).toEqual(success("confirmed"));
  expect(await act("commit")).toEqual(success("confirmed"));
  expect(state.messages).toHaveLength(0);
  expect(state.switches).toBe(1);
  expect(await run({ ...begin, operationID: "next" }, "parent")).toMatchObject({ ok: true });
});

test("steer once, verify boundary, recheck before switch and again before resume", async () => {
  const { state, host, act, paused, run } = fixture();
  await paused();
  expect(await run({ ...begin, pause: true }, "parent")).toEqual(success("pause_queued"));
  state.active = true;
  expect(await act("verify")).toEqual(failure("busy"));
  state.active = false;
  expect(await act("verify")).toEqual(success("ready"));
  for (const patch of [{ parent: "other" }, { id: "other" }, { active: true }, { inbox: true },
    { active: undefined }, { inbox: undefined }]) {
    const original = { id: state.id, parent: state.parent, active: state.active, inbox: state.inbox };
    Object.assign(state, patch);
    expect((await act("commit")).ok).toBe(false);
    Object.assign(state, original);
  }
  expect(state.switches).toBe(0);
  const switchModel = host.switchModel;
  host.switchModel = async (...args) => {
    await switchModel(...args);
    state.inbox = true;
  };
  expect((await act("commit")).ok).toBe(false);
  expect(await act("status")).toEqual(success("switched"));
  state.inbox = false;
  for (const patch of [{ parent: "other" }, { id: "other" }, { current: undefined },
    { active: true }, { active: undefined }, { inbox: undefined }]) {
    const original = { id: state.id, parent: state.parent, active: state.active, inbox: state.inbox, current: state.current };
    Object.assign(state, patch);
    expect((await act("commit")).ok).toBe(false);
    Object.assign(state, original);
  }
  expect(state.messages).toHaveLength(1);
  expect(await act("commit")).toEqual(success("resume_queued"));
  expect(await act("commit")).toEqual(success("resume_queued"));
  expect(state.messages.map(m => m.kind)).toEqual(["pause", "resume"]);
  for (const m of state.messages) expect(m.messageID).toMatch(/^msg_[a-f0-9]{32}$/);
  expect(state.messages[0].messageID).not.toBe(state.messages[1].messageID);
  expect(state.switches).toBe(1);
  expect(await act("confirm")).toEqual(success("resume_queued"));
  expect(await act("abandon")).toEqual(failure("uncertain"));
  expect(await run({ ...begin, operationID: "next" }, "parent")).toEqual(failure("conflict"));
  const proof = { sessionID: "child", operationID: "op", model };
  for (const messageID of [undefined, state.messages[0].messageID]) {
    host.execution = async ({ after }) => ({ ...proof, messageID, createdAt: after + 1 });
    expect(await act("confirm")).toEqual(success("resume_queued"));
  }
  host.execution = async ({ after }) => ({ ...proof, messageID: state.messages[1].messageID, createdAt: after + 1 });
  expect(await act("confirm")).toEqual(success("confirmed"));
});

test("switch readback is exact, including absent variant; mismatches never replay", async () => {
  for (const patch of [{ id: "wrong" }, { parent: "other" }, { current: undefined },
    { current: { ...model, variant: undefined } }, { current: { ...model, providerID: "wrong" } },
    { current: { ...model, id: "wrong" } }, { current: model }]) {
    const { state, host, run, act } = fixture();
    const target = patch.current === model ? { ...model, variant: undefined } : model;
    await run({ ...begin, model: target }, "parent");
    host.switchModel = async () => { state.switches++; Object.assign(state, patch); };
    expect(await act("commit")).toEqual(failure("uncertain"));
    Object.assign(state, { parent: "parent", id: "child", current: target });
    expect(await act("status")).toEqual(success("switch_pending"));
    for (const action of ["commit", "confirm", "abandon"] as const) {
      expect((await act(action)).ok).toBe(false);
    }
    expect(state.switches).toBe(1);
    expect(state.messages).toHaveLength(0);
  }
});

for (const kind of ["pause", "resume"] as const) {
  test(`${kind} mismatch/lost result blocks replacement until matching durable receipt`, async () => {
    const { state, host, act, run, paused, rebuild } = fixture();
    if (kind === "resume") await paused();
    else state.active = true;
    host.synthetic = async m => {
      state.messages.push(m);
      if (kind === "resume") throw Error("private timeout");
      return { ...receipt(m), sessionID: "wrong" };
    };
    const req = { ...begin, pause: true };
    expect(await (kind === "pause" ? run(req, "parent") : act("commit"))).toEqual(failure("uncertain"));
    const pending = `${kind}_pending` as const;
    expect(await act("status")).toEqual(success(pending));
    expect(state.data).not.toContain("private");
    const fresh = rebuild();
    expect(await fresh.run(req, "parent")).toEqual(success(pending));
    expect((await fresh.run({ ...req, operationID: "next" }, "parent")).ok).toBe(false);
    expect((await act("abandon")).ok).toBe(false);
    expect((await act("commit")).ok).toBe(false);
    expect((await act("confirm")).ok).toBe(false);
    host.receipt = async m => ({ ...receipt(m), messageID: "unrelated" });
    expect((await act("confirm")).ok).toBe(false);
    expect(await act("status")).toEqual(success(pending));
    host.receipt = async m => {
      expect(m).toEqual(state.messages.at(-1)!);
      return receipt(m);
    };
    expect(await act("confirm")).toEqual(success(`${kind}_queued`));
    expect(state.messages.filter(m => m.kind === kind)).toHaveLength(1);
    expect(state.switches).toBe(kind === "pause" ? 0 : 1);
  });
}

test("CAS elects one writer across coordinators; in-flight intent excludes reentry and abandon", async () => {
  const { state, run, host, act, rebuild } = fixture();
  await run(begin, "parent");
  const entered = deferred(), release = deferred();
  host.switchModel = async (_, target) => {
    state.switches++;
    entered.resolve();
    await release.promise;
    state.current = target;
  };
  const results = Promise.all([act("commit"), rebuild().run({ action: "commit", operationID: "op" }, "parent")]);
  await entered.promise;
  try {
    const fresh = rebuild();
    expect(await act("status")).toEqual(success("switch_pending"));
    expect((await fresh.run({ ...begin, operationID: "new" }, "parent")).ok).toBe(false);
    expect((await act("abandon")).ok).toBe(false);
    expect((await act("confirm")).ok).toBe(false);
    expect(state.switches).toBe(1);
  } finally {
    release.resolve();
  }
  expect((await results).filter(r => r.ok)).toEqual([success("adopted")]);
});

test("racing pause IDs elect one sender; a late receipt cannot revive an abandoned operation", async () => {
  const { state, host, run, rebuild } = fixture();
  state.active = true;
  const entered = deferred(), release = deferred();
  host.synthetic = async m => {
    state.messages.push(m);
    entered.resolve();
    await release.promise;
    return receipt(m);
  };
  const calls = Promise.all([run, rebuild().run].map((send, index) =>
    send({ ...begin, pause: true, operationID: String(index) }, "parent")));
  await entered.promise;
  const [m] = state.messages;
  const status = { action: "status", operationID: m.operationID } as const;
  try {
    expect(state.messages).toHaveLength(1);
    expect(await rebuild().run(status, "parent")).toMatchObject({ phase: "pause_pending" });
    expect(await run(status, "other")).toEqual(failure("unauthorized"));
    host.receipt = async () => receipt(m);
    expect(await run({ ...status, action: "confirm" }, "parent")).toMatchObject({ phase: "pause_queued" });
    expect(await run({ ...status, action: "abandon" }, "parent")).toMatchObject({ phase: "abandoned" });
  } finally {
    release.resolve();
  }
  await calls;
  expect(await run(status, "parent")).toMatchObject({ phase: "abandoned" });
  expect(state.messages).toHaveLength(1);
});

test("an unrelated parent's progress survives a slow switch and neither parent can read the other", async () => {
  const { state, host, run, act, rebuild } = fixture();
  await run(begin, "parent");
  const entered = deferred(), release = deferred();
  host.get = async id => ({ id, parentID: id === "child" ? "parent" : "other", model: state.current });
  host.switchModel = async (_, target) => {
    entered.resolve();
    await release.promise;
    state.current = target;
  };
  const first = act("commit");
  await entered.promise;
  const second = { ...begin, operationID: "other-op", childID: "other-child" };
  const secondStatus = { action: "status", operationID: second.operationID } as const;
  try {
    expect(await rebuild().run(second, "other")).toMatchObject({ phase: "ready" });
    expect(await run(secondStatus, "parent")).toEqual(failure("unauthorized"));
    expect(await run({ action: "confirm", operationID: "op" }, "other")).toEqual(failure("unauthorized"));
  } finally {
    release.resolve();
  }
  expect(await first).toEqual(success("adopted"));
  expect(await rebuild().run(secondStatus, "other")).toMatchObject({ phase: "ready" });
});

test("abandon preserves tombstone and does not retract a queued pause", async () => {
  const { state, paused, act, rebuild } = fixture();
  await paused();
  expect(await act("abandon")).toEqual(success("abandoned"));
  expect(await rebuild().run({ ...begin, pause: true }, "parent")).toEqual(success("abandoned"));
  expect((await act("commit")).ok).toBe(false);
  expect(state.messages.map(m => m.kind)).toEqual(["pause"]);
  expect(state.switches).toBe(0);
});

test("cancellation before dispatch stops host writes; ignored signal and late result cannot advance", async () => {
  const { state, host, run, act, paused } = fixture();
  expect(await run(begin, "parent", AbortSignal.abort())).toEqual(failure("aborted"));
  expect(state.reads).toBe(0);
  await paused();
  const controller = new AbortController(), entered = deferred(), release = deferred();
  host.switchModel = async (_, target) => {
    state.switches++;
    entered.resolve();
    await release.promise;
    state.current = target;
  };
  const running = act("commit", controller.signal);
  await entered.promise;
  controller.abort();
  try {
    expect(await running).toEqual(failure("aborted"));
  } finally {
    release.resolve();
  }
  expect(await act("status")).toEqual(success("switch_pending"));
  expect((await act("commit")).ok).toBe(false);
  expect(state.switches).toBe(1);
  expect(state.messages).toHaveLength(1);
});

test("abort while persisting an intent cannot dispatch, even if the journal finishes", async () => {
  const { state, journal, run, act } = fixture();
  const controller = new AbortController();
  await run(begin, "parent");
  const write = journal.write;
  journal.write = async (...args) => {
    await write(...args);
    controller.abort();
  };
  expect(await act("commit", controller.signal)).toEqual(failure("aborted"));
  expect(await act("status")).toEqual(success("switch_pending"));
  expect(state.switches).toBe(0);
});

test("abort during synthetic leaves an intent; only independent receipt reconciliation advances it", async () => {
  const { state, host, run, act } = fixture();
  const controller = new AbortController();
  state.active = true;
  host.synthetic = m => {
    state.messages.push(m);
    controller.abort();
    throw Error("private host error after abort");
  };
  expect(await run({ ...begin, pause: true }, "parent", controller.signal)).toEqual(failure("aborted"));
  expect(await act("status")).toEqual(success("pause_pending"));
  host.receipt = async () => receipt(state.messages[0]);
  expect(await act("confirm")).toEqual(success("pause_queued"));
  expect(state.messages).toHaveLength(1);
});

test("failure before write never dispatches; failure saving result keeps durable intent", async () => {
  const { state, host, journal, run, act } = fixture();
  await run(begin, "parent");
  const save = journal.write;
  journal.write = async () => { throw Error("private stale write"); };
  expect(await act("commit")).toEqual(failure("unavailable"));
  expect(state.switches).toBe(0);
  journal.write = save;
  host.switchModel = async (_, target) => {
    state.switches++;
    state.current = target;
    journal.write = async () => { throw Error("private failed save"); };
  };
  expect(await act("commit")).toEqual(failure("uncertain"));
  journal.write = save;
  expect(await act("status")).toEqual(success("switch_pending"));
  expect((await act("commit")).ok).toBe(false);
  expect(state.switches).toBe(1);
});

test("invalid graphs fail closed before probes, including impossible phases and duplicate locks", async () => {
  const { state, run, act } = fixture();
  await run(begin, "parent");
  const graph = JSON.parse(state.data!);
  const [record] = graph.records;
  const { reads, version } = state;
  for (const data of [
    "", "null", "{}", "truncated", JSON.stringify({ ...graph, note: "private" }),
    ...[
      [{ ...record, ownerID: "child" }], [{ ...record, note: "private" }],
      [{ ...record, phase: "resume_queued" }], [{ ...record, phase: "unknown" }],
      [{ ...record, phase: "confirmed", after: -1 }], [record, record],
      [record, { ...record, operationID: "another" }],
      [record, { ...record, childID: "another" }],
    ].map(records => JSON.stringify({ ...graph, records })),
  ]) {
    state.data = data;
    expect(() => validateHandoffGraph(data)).toThrow();
    expect(await act("commit")).toEqual(failure("unavailable"));
    expect(await act("status")).toEqual(failure("unavailable"));
  }
  expect(state.version).toBe(version);
  expect(state.reads).toBe(reads);
});

test("graph and public requests bound identifiers and exclude control characters", async () => {
  const { run, state } = fixture();
  validateHandoffGraph(emptyHandoffGraph);
  for (const value of ["x".repeat(257), "op\n", "a\0b", "a\u007fb", "x\u009fy"]) {
    expect(await run(begin, value)).toEqual(failure("unauthorized"));
    for (const patch of [
      { operationID: value }, { childID: value }, { model: { ...model, variant: value } },
      { model: { ...model, providerID: value } }, { model: { ...model, id: value } },
    ]) {
      expect(await run({ ...begin, ...patch }, "parent")).toEqual(failure("invalid_input"));
    }
  }
  expect(state.reads).toBe(0);
  expect((await run({ ...begin, operationID: "x".repeat(256) }, "parent")).ok).toBe(true);
  const graph = JSON.parse(state.data!);
  const [row] = graph.records;
  for (const patch of [{ ownerID: "bad\nid" }, { attemptID: crypto.randomUUID() },
    { phase: "switch_pending", attemptID: "bad" }]) {
    expect(() => validateHandoffGraph(JSON.stringify({ ...graph, records: [{ ...row, ...patch }] }))).toThrow();
  }
});

test("only exact terminal switch proof and fresh parent/model readback recover a lost dispatch", async () => {
  const attempts: HandoffSwitch[] = [];
  const port: HandoffSwitchPort = {
    async dispatch(input) { attempts.push(input); throw Error("lost"); },
    async receipt() { return undefined; },
  };
  const { run, state, act, rebuild, journal, host } = fixture(port);
  await run(begin, "parent");
  state.current = model;
  expect(await act("commit")).toEqual(failure("uncertain"));
  const [input] = attempts;
  const [pending] = JSON.parse(state.data!).records;
  expect(input).toEqual({ operationID: "op", childID: "child", model, attemptID: pending.attemptID });
  expect(pending.attemptID).toBeString();
  const duplicate = { ...pending, operationID: "next", childID: "other" };
  expect(() => validateHandoffGraph(JSON.stringify({ version: 1, records: [pending, duplicate] }))).toThrow();
  const confirm = { action: "confirm", operationID: "op" } as const;
  const stock = createHandoffCoordinator({ journal, host: { ...host, correlatedSwitch: undefined } });
  expect(await stock.run(confirm, "parent")).toEqual(failure("uncertain"));
  expect(await act("confirm")).toEqual(failure("uncertain"));
  const applied = { ...input, outcome: "applied" as const };
  for (const patch of [
    { outcome: "rejected" }, { outcome: "pending" }, { attemptID: crypto.randomUUID() },
    { childID: "other" }, { operationID: "other" }, { model: { ...model, variant: undefined } },
    { model: { ...model, providerID: "other" } }, { model: { ...model, id: "other" } },
  ]) {
    port.receipt = async () => ({ ...applied, ...patch } as typeof applied);
    expect(await rebuild().run(confirm, "parent")).toEqual(failure("uncertain"));
  }
  port.receipt = async () => { state.parent = "other"; return applied; };
  expect(await act("confirm")).toEqual(failure("unauthorized"));
  state.parent = "parent";
  state.current = { ...model, variant: "other" };
  port.receipt = async () => applied;
  expect(await act("confirm")).toEqual(failure("uncertain"));
  expect(await act("abandon")).toEqual(failure("uncertain"));
  expect(await act("commit")).toEqual(failure("uncertain"));
  expect(await act("status")).toEqual(success("switch_pending"));
  state.current = model;
  const before = Date.now();
  expect(await rebuild().run(confirm, "parent")).toEqual(success("adopted"));
  expect(JSON.parse(state.data!).records[0].after).toBeGreaterThanOrEqual(before);
  expect(state.messages).toHaveLength(0);
  expect(state.switches).toBe(0);
  expect(attempts).toHaveLength(1);
});

test("recovery wins against late dispatch; neither sends a resume until explicit commit", async () => {
  const entered = deferred(), release = deferred();
  const attempts: HandoffSwitch[] = [];
  const { state, paused, act, rebuild } = fixture({
    async dispatch(input) {
      attempts.push(input);
      state.current = input.model;
      entered.resolve();
      await release.promise;
    },
    async receipt(input) {
      expect(input).toEqual(attempts[0]);
      return { ...input, outcome: "applied" };
    },
  });
  await paused();
  const running = act("commit");
  await entered.promise;
  try {
    expect(await rebuild().run({ action: "confirm", operationID: "op" }, "parent")).toEqual(success("switched"));
  } finally {
    release.resolve();
  }
  expect(await running).toEqual(failure("uncertain"));
  expect(state.messages.map(m => m.kind)).toEqual(["pause"]);
  expect(await act("commit")).toEqual(success("resume_queued"));
  expect(attempts).toHaveLength(1);
  expect(state.switches).toBe(0);
  expect(state.messages.map(m => m.kind)).toEqual(["pause", "resume"]);
});

for (const kind of ["pause", "switch", "resume"] as const) {
  test(`${kind} rechecks the boundary after CAS, undoes only unsent intent, permits fresh retry`, async () => {
    for (const change of ["parent", "inbox", "activity", ...(kind === "resume" ? ["model"] : [])]) {
      const attempts: HandoffSwitch[] = [];
      const { state, journal, act, run, paused } = fixture({
        async dispatch(input) { attempts.push(input); state.current = input.model; },
        async receipt() { return undefined; },
      });
      if (kind === "pause") state.active = true;
      else await paused();
      const send = () => kind === "pause" ? run({ ...begin, pause: true }, "parent") : act("commit");
      const write = journal.write;
      let blockedID: string | undefined;
      journal.write = async (version, data) => {
        await write(version, data);
        const [row] = JSON.parse(data).records;
        if (row?.phase !== `${kind}_pending`) return;
        blockedID = row.resumeID ?? row.attemptID ?? row.pauseID;
        if (change === "parent") state.parent = "other";
        if (change === "inbox") state.inbox = true;
        if (change === "activity") state.active = !state.active;
        if (change === "model") state.current = undefined;
      };
      expect((await send()).ok).toBe(false);
      expect(blockedID).toBeString();
      expect(attempts).toHaveLength(kind === "resume" ? 1 : 0);
      expect(state.messages).toHaveLength(kind === "pause" ? 0 : 1);
      expect(await act("status")).toEqual(kind === "pause" ? failure("unauthorized") :
        success(kind === "switch" ? "pause_queued" : "switched"));
      journal.write = write;
      Object.assign(state, { parent: "parent", inbox: false, active: kind === "pause", current: model });
      expect(await send()).toEqual(success(kind === "pause" ? "pause_queued" : "resume_queued"));
      expect(kind === "switch" ? attempts[0].attemptID : state.messages.at(-1)!.messageID).not.toBe(blockedID);
      expect(attempts).toHaveLength(kind === "pause" ? 0 : 1);
      expect(state.switches).toBe(0);
    }
  });
}

test("a blocked resume restores switched but invalidates a competing commit's earlier boundary", async () => {
  const { state, journal, host, paused, act, rebuild } = fixture();
  await paused();
  const entered = deferred(), release = deferred();
  const inbox = host.inbox;
  host.inbox = async (...args) => {
    if (JSON.parse(state.data!).records[0].phase === "switched") {
      host.inbox = inbox;
      entered.resolve();
      await release.promise;
    }
    return inbox(...args);
  };
  const first = act("commit");
  await entered.promise;
  const write = journal.write;
  try {
    journal.write = async (version, data) => {
      await write(version, data);
      state.inbox = JSON.parse(data).records[0].phase === "resume_pending";
    };
    expect(await rebuild().run({ action: "commit", operationID: "op" }, "parent")).toEqual(failure("inbox"));
    expect(await act("status")).toEqual(success("switched"));
  } finally {
    journal.write = write;
    release.resolve();
  }
  expect((await first).ok).toBe(false);
  expect(state.messages.map(m => m.kind)).toEqual(["pause"]);
  expect(await act("commit")).toEqual(success("resume_queued"));
  expect(state.switches).toBe(1);
});

test("failed rollback leaves an unsent stock switch locked even if a port appears later", async () => {
  const { state, journal, host, run, act } = fixture();
  await run(begin, "parent");
  const write = journal.write;
  journal.write = async (version, data) => {
    await write(version, data);
    state.active = true;
    journal.write = async () => { throw Error("CAS lost"); };
  };
  expect(await act("commit")).toEqual(failure("unavailable"));
  journal.write = write;
  state.active = false;
  state.current = model;
  let probes = 0;
  const fresh = createHandoffCoordinator({ journal, host: { ...host, correlatedSwitch: {
    async dispatch() { state.switches++; },
    async receipt(input) { probes++; return { ...input, outcome: "applied" }; },
  } } });
  for (const action of ["commit", "confirm", "abandon"] as const) {
    expect(await fresh.run({ action, operationID: "op" }, "parent")).toEqual(failure("uncertain"));
  }
  expect(await act("status")).toEqual(success("switch_pending"));
  expect(probes).toBe(0);
  expect(state.switches).toBe(0);
});
