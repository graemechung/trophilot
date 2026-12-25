import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { setupControls, trophilotRpc } from "../src/controls";
import { phase6Methods, type Phase6RpcMethods } from "../src/phase6-contract";
import { configSchema, teamConfigSchema, type Policy } from "../src/presets";
import { createPhase6 } from "../src/phase6-rpc";

const policy = configSchema.parse({
  version: 2, rules: [], presets: { default: { slim: "base", roles: {
    deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
  } } },
});
const scope = { sessionID: "child", requestID: "req" };
const global = { requestID: "req" };
const call = { signal: new AbortController().signal };
type Handlers = Record<string, (input: unknown, options: typeof call) => Promise<any>>;
function fixture(fail?: string, saved: Policy = policy) {
  const handlers: Handlers = {};
  const released: string[] = [];
  const reads: string[] = [];
  const writes: string[] = [];
  const snapshots: string[] = [];
  const registration = async (key: string) => {
    if (fail === key) throw Error("private");
    return { dispose: async () => { released.push(key); } };
  };
  const session = (id: string) => ({
    id, parentID: id === "child" ? "root" : undefined, time: {}, agent: "deep", projectID: "project",
    location: { directory: "/offline" }, title: "private",
  });
  const models = [
    { providerID: "p", id: "m", name: "Model", enabled: true, variants: [{ id: "fast" }] },
    { providerID: "p", id: "off", name: "Disabled", enabled: false, variants: [] },
    { providerID: "zhipuai-coding-plan", id: "glm-5.4", name: "GLM", enabled: true, variants: [{ id: "max" }] },
  ];
  const ctx = {
    event: { subscribe: async function* () {} },
    storage: { get: async (key: string) => { reads.push(key); return true; }, set: () => writes.push("storage") },
    session: {
      get: async ({ sessionID }: typeof scope) => session(sessionID),
      list: async ({ parentID }: { parentID: string }) => ({ data: parentID === "root" ? [session("child")] : [], cursor: {} }),
      hook: registration, switchModel: () => writes.push("switch"),
    },
    tool: { hook: registration, transform: () => registration("tool") },
    command: { transform: () => registration("command") },
    model: { list: async () => ({ data: models }) }, provider: { list: async () => ({ data: [] }) },
    rpc: Object.assign(() => ({
      snapshot: async ({ sessionID }: typeof scope) => { snapshots.push(sessionID); throw Error("offline"); },
      read: async ({ sessionID }: typeof scope) => ({
        sessionID, status: "bound", presetName: "base", affects: "future-children-only",
      }),
      apply: () => writes.push("apply"),
    }), { register: async (definition: unknown, methods: Handlers) => {
      expect(definition).toBe(trophilotRpc);
      Object.assign(handlers, methods);
      return registration("rpc");
    } }),
  } as unknown as Plugin.Context;
  return { ctx, handlers, reads, writes, released, snapshots, models, setup: () => setupControls(ctx, () => saved, { now: () => 1000 }) };
}
test("saved and rules-selected role chains require unique live models and supported variants", async () => {
  const { setup, handlers, models } = fixture();
  const dispose = await setup();
  const draft = { kind: "rules", value: { rules: [], fallback: { type: "select", preset: "default" } } };
  const enabled = models.pop()!;
  const disabled = { ...enabled, enabled: false };
  async function held(reason: string) {
    for (const input of [scope, { ...scope, draft }]) {
      const reply = await handlers.dryRun(input, call);
      expect(reply.data).toMatchObject({ targetPreset: "default", authorized: false, reason, wouldChange: false });
      for (const plan of reply.data.plan) expect(plan).toMatchObject({ eligible: false, action: "none" });
    }
    expect((await handlers.panelSnapshot(scope, call)).data.summary.hold).toBe(reason);
  }
  await held("MODEL_UNAVAILABLE");
  models.push({ ...enabled, variants: [] });
  await held("VARIANT_UNSUPPORTED");
  models.pop();
  for (const pair of [[disabled, enabled], [enabled, disabled]]) {
    models.push(...pair);
    expect((await handlers.modelCatalog({ ...global, limit: 1 }, call)).error.code).toBe("CATALOG_CHANGED");
    await held("MODEL_UNAVAILABLE");
    models.splice(-2);
  }
  await dispose();
});
test("all reads use the strict envelope, route child to root and never mutate", async () => {
  const { handlers, setup, reads, writes, snapshots } = fixture();
  const dispose = await setup();
  const inputs = {
    capabilities: global, editorRead: global, launchOptions: global, backupSnapshot: global, modelCatalog: global,
    panelSnapshot: scope, indicator: scope, sessionTree: scope, history: scope, turnEvents: { ...scope, messageIDs: [] },
    dryRun: { ...scope, draftID: "draft" },
  };
  for (const [name, input] of Object.entries(inputs)) {
    const reply = await handlers[name](input, call);
    expect(phase6Methods[name as keyof typeof inputs].output.parse(reply)).toMatchObject({ ...global, ok: true });
    expect(JSON.stringify(reply)).not.toContain("private");
    if (name === "panelSnapshot") expect(reply.data.summary).toMatchObject({
      rootSessionID: "root", currentSessionID: "child", auto: true,
      hold: "EVIDENCE_MISMATCH",
      current: { roleProven: false, binding: { status: "bound", presetName: "base" } },
    });
    if (name === "dryRun") expect(reply.data.draftID).toBe("draft");
  }
  expect(reads).toEqual(["trophilot.v1.auto.root", "trophilot.v1.auto.root"]);
  expect(snapshots).toEqual([]);
  expect(writes).toEqual([]);
  expect((await handlers.history(scope, call)).data.events).toEqual([]);
  expect((await handlers.sessionTree(scope, { signal: AbortSignal.abort() })).error.code).toBe("CANCELLED");
  await dispose();
  expect((await handlers.indicator(scope, call)).error.code).toBe("DISPOSED");
});
test("snapshot failure vetoes an earlier weekday winner; effective draft rules govern actual peer calls", async () => {
  const role = { model: "p/m", variant: "fast" };
  const saved = teamConfigSchema.parse({
    version: 3, timeZone: "Asia/Shanghai",
    presets: Object.fromEntries(["default", "zhipu", "opencode-go"].map(slim =>
      [slim, { slim, roles: { deep: role, designer: role, fixer: role } }])),
    rules: [
      { id: "first", enabled: true, when: { type: "weekday", id: "day", days: [4] },
        then: { type: "select", preset: "default" } },
      { id: "quota", enabled: true, when: { type: "remaining", id: "remaining",
        source: { provider: "openai", period: "week" }, op: "gt", value: 10 }, then: { type: "observe" } },
    ], fallback: { type: "select", preset: "zhipu" },
  });
  const { setup, handlers, snapshots } = fixture(undefined, saved);
  const dispose = await setup();
  const root = { ...scope, sessionID: "root" };
  expect((await handlers.preview(root, call)).decision).toMatchObject({ result: "hold", reason: "quota unavailable" });
  const panel = (await handlers.panelSnapshot(scope, call)).data;
  expect(panel.summary.health).toMatchObject({ rules: "held", quota: "unavailable" });
  for (const evaluation of [panel.evaluation, (await handlers.dryRun(scope, call)).data]) {
    expect(evaluation).toMatchObject({ winner: "first", authorized: false, reason: "QUOTA_UNAVAILABLE", wouldChange: false });
    for (const plan of evaluation.plan) expect(plan).toMatchObject({ action: "none", eligible: false });
  }
  expect(snapshots).toEqual(["root", "root", "root"]);
  const value = { rules: [saved.rules[0], { ...saved.rules[1], enabled: false }], fallback: saved.fallback };
  const reply = await handlers.dryRun({ ...scope, draft: { kind: "rules", value } }, call);
  expect(reply.data).toMatchObject({ authorized: true, winner: "first" });
  expect(snapshots).toHaveLength(3);
  await dispose();

  const legacy = fixture();
  const close = await legacy.setup();
  const draft = { kind: "rules", value: { rules: saved.rules, fallback: saved.fallback } };
  expect((await legacy.handlers.dryRun({ ...scope, draft }, call)).data.reason).toBe("QUOTA_UNAVAILABLE");
  expect((await legacy.handlers.indicator(scope, call)).data.health.quota).toBe("not-required");
  expect(legacy.snapshots).toEqual(["root"]);
  await close();
});
test("reject unsafe own keys before record parsing; verify every draft model and variant", async () => {
  const { setup, handlers, writes } = fixture();
  const dispose = await setup();
  const run = (roles: unknown) => handlers.dryRun({ ...scope, draft: {
    kind: "preset", preset: { name: "new", slim: "new", roles },
  } }, call);
  const model = { providerID: "p", id: "m", variant: "fast" };
  const deep = { models: [model] };
  for (const key of ["__proto__", "prototype", "constructor"]) {
    const roles = JSON.parse(`{"${key}":${JSON.stringify(deep)},"deep":${JSON.stringify(deep)}}`);
    expect((await run(roles)).error.code).toBe("INVALID_INPUT");
  }
  expect((await run({})).error.code).toBe("INVALID_INPUT");
  for (const [change, reason] of [
    [{ id: "missing" }, "MODEL_UNAVAILABLE"], [{ id: "off" }, "MODEL_UNAVAILABLE"],
    [{ variant: "slow" }, "VARIANT_UNSUPPORTED"],
  ] as const) {
    const ref = { ...model, ...change };
    const preset = await run({ deep: { models: [model, ref] } });
    const orchestrator = await handlers.dryRun({ ...scope, draft: { kind: "orchestrator", value: {
      version: 3, enabled: true, mode: "active-handoff", rules: [], fallback: ref,
    } } }, call);
    for (const reply of [preset, orchestrator]) {
      expect(reply.revisions.catalog).toBeString();
      expect(reply.data).toMatchObject({ authorized: false, reason, wouldChange: false });
      for (const plan of reply.data.plan) expect(plan).toMatchObject({ action: "none", eligible: false });
    }
  }
  expect((await run({ deep })).data.plan[0]).toMatchObject({ action: "bind", eligible: true });
  expect(writes).toEqual([]);
  await dispose();
});
test("root applies recorded before discovery correlate with current tree and panel keys", async () => {
  const phase = createPhase6(fixture().ctx, policy, () => true, () => 1000);
  phase.applied("root", "default", 500, "manual");
  const handlers = phase.handlers as unknown as Handlers;
  const panel = (await handlers.panelSnapshot(scope, call)).data;
  const history = (await handlers.history(scope, call)).data;
  expect(history.events[0].nodeKey).toBe(panel.tree.rootKey);
  expect(panel.recent[0].nodeKey).toBe(panel.tree.rootKey);
  phase.dispose();
});
test("all reserved methods reject without side effects", async () => {
  const { handlers, setup, reads, writes } = fixture();
  const dispose = await setup();
  const operationID = crypto.randomUUID();
  const operation = { ...scope, operationID };
  const { data, revisions } = await handlers.editorRead(global, call);
  const write = { ...operation, expected: revisions };
  const model = { providerID: "p", id: "m" };
  const inputs = {
    rootAuto: { ...write, enabled: true }, rootApplyOnce: write, sessionPolicySet: { ...write, policy: "locked" },
    presetSave: { ...write, preset: data.presets[0] }, presetDuplicate: { ...write, sourceName: "a", newName: "b" },
    presetDelete: { ...write, name: "a" }, presetApply: { ...write, name: "a", target: { kind: "root" } },
    rulesSave: { ...write, value: { rules: [], fallback: { type: "select", preset: "default" } } },
    orchestratorSave: { ...write, value: { version: 3, mode: "new-only", rules: [], fallback: model, enabled: true } },
    settingsSave: { ...write, value: data.settings }, launchPreset: { ...write, presetName: "a" },
    backupRestore: { ...write, backupID: "a" }, quickHandoff: { ...write, model },
    handoffStart: { ...write, model, target: { kind: "current" } },
    operationStatus: operation, operationCancel: operation, operationReconcile: operation,
  } satisfies Partial<{ [K in keyof Phase6RpcMethods]: Phase6RpcMethods[K]["input"] }>;
  for (const [name, input] of Object.entries(inputs)) {
    const reply = await handlers[name](input, call);
    expect(reply).toMatchObject({ ...scope, ok: false, error: { effect: "none", operationID, retryable: false } });
    expect(["HOST_UNSUPPORTED", "BOUNDARY_UNSUPPORTED"]).toContain(reply.error.code);
    expect((await handlers[name]({ ...input, operationID: "bad" }, call)).error.code).toBe("INVALID_INPUT");
  }
  expect(reads).toEqual([]);
  expect(writes).toEqual([]);
  await dispose();
});
test("partial registration unwinds in reverse, leaked RPC is inert", async () => {
  const host = fixture("experimental.idle");
  await expect(host.setup()).rejects.toThrow("Trophilot registration failed");
  expect(host.released).toEqual(["execute.after", "execute.before", "prompt", "command", "tool", "rpc"]);
  expect((await host.handlers.indicator(scope, call)).error.code).toBe("DISPOSED");
});
