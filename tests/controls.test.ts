import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { setupControls } from "../src/controls";
import { statusEvidenceSchema, trophilotRpc, type ControlResult } from "../src/index";
import { parsePresetConfig } from "../src/presets";
import { slimSessionPresetRpcID } from "../src/slim";

const target = { sessionID: "ses_controls" };
const call = { signal: new AbortController().signal };
// Policy v2: a fixed zhipu-led default and an explicit gpt-led rule. Slim
// names ("base", "fast") are mappings; decisions name the logical preset.
const teams = {
  base: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } },
  fast: {
    deep: { model: "openai/gpt-5.2", variant: "high" },
    coordinator: { model: "openai/gpt-5.2", variant: "high" },
  },
};
const config = JSON.stringify({
  version: 2,
  auto: false,
  presets: {
    default: { slim: "base", roles: teams.base },
    "gpt-led": { slim: "fast", roles: teams.fast },
  },
  rules: [{ preset: "gpt-led", time: { timeZone: "UTC", start: 540, end: 1020 } }],
});

type Methods = typeof trophilotRpc.methods;
type Handlers = {
  [K in keyof Methods]: (input: unknown, context: typeof call) => Promise<ReturnType<Methods[K]["output"]["parse"]>>;
};
type Command = (input: typeof target) => Promise<void>;
type Tool = {
  name: string;
  execute(input: unknown, context: typeof call & typeof target): Promise<{ output: ControlResult }>;
};

// Only the host boundary is simulated. The policy parser, runtime, storage
// access, Slim adapter and every registered callback run as in plugin setup.
function fixture() {
  const storage = new Map<string, boolean>();
  const applied: { sessionID: string; presetName: string }[] = [];
  const sessions: string[] = [];
  const disposed: string[] = [];
  const timers = new Set<() => void>();
  const commands = new Map<string, Command>();
  const registration = (name: string) => ({
    async dispose() {
      disposed.push(name);
      if (name === "prompt") throw new Error("private host error");
    },
  });
  const host = {
    failInstall: false,
    failSession: false,
    failSetting: false,
    failRead: false,
    failSave: false,
    preset: "base",
    bound: true,
    session: {} as { parentID?: string | null; model?: object },
    // Overrides the team Slim reports, to model wrong or missing evidence.
    team: undefined as Record<string, { model: string; variant: string }> | undefined,
    prompt: undefined as unknown as Command,
    before: undefined as unknown as (input: typeof target & { tool: string }) => Promise<void> | void,
    tool: undefined as unknown as Tool,
    handlers: {} as Handlers,
  };
  // Slim reports the team of the bound preset, as upstream does.
  function state(sessionID: string) {
    const roles: Record<string, { model: string; variant: string }> =
      host.team ?? teams[host.preset as keyof typeof teams] ?? {};
    return {
      sessionID, affects: "future-children-only",
      status: host.bound ? "bound" : "unbound",
      presetName: host.bound ? host.preset : null,
      ...(host.bound ? { team: {
        agentModels: Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, r.model])),
        agentVariants: Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, r.variant])),
        inheritance: {},
      } } : {}),
    };
  }
  const ctx = {
    session: {
      async get({ sessionID }: typeof target) {
        sessions.push(sessionID);
        if (host.failSession) throw new Error("private session error");
        return { id: sessionID, ...host.session };
      },
      async hook(name: string, callback: Command) {
        host.prompt = callback;
        return registration(name);
      },
    },
    rpc: Object.assign(({ id }: { id: string }) => {
      if (id !== slimSessionPresetRpcID) throw new Error("unexpected peer");
      return {
        async read({ sessionID }: typeof target) {
          if (host.failRead) throw new Error("private peer error");
          return state(sessionID);
        },
        async apply(input: typeof applied[number]) {
          applied.push(input);
          host.preset = input.presetName;
          return state(input.sessionID);
        },
      };
    }, {
      async register(definition: unknown, handlers: typeof host.handlers) {
        expect(definition).toBe(trophilotRpc);
        host.handlers = handlers;
        return registration("rpc");
      },
    }),
    storage: {
      get: async (key: string) => {
        if (host.failSetting) throw new Error("private setting error");
        return storage.get(key);
      },
      set: async (key: string, value: boolean) => {
        if (host.failSave) throw new Error("private storage error");
        storage.set(key, value);
      },
    },
    command: {
      async transform(edit: (editor: { add(command: { name: string; execute: Command }): void }) => void) {
        edit({ add: ({ name, execute }) => commands.set(name, execute) });
        return registration("command");
      },
    },
    tool: {
      async transform(edit: (editor: { get(): undefined; add(tool: Tool): void }) => void) {
        edit({ get: () => undefined, add: (tool) => { host.tool = tool; } });
        return registration("tool");
      },
      async hook(name: string, callback: typeof host.before) {
        host.before = callback;
        if (host.failInstall) throw new Error("private host error");
        return registration(name);
      },
    },
  } as unknown as Plugin.Context;
  const setup = (text = config) => setupControls(ctx, () => parsePresetConfig(text), {
    now: () => Date.UTC(2026, 11, 23, 12),
    schedule(callback) {
      timers.add(callback);
      return () => timers.delete(callback);
    },
  });
  return { ctx, setup, host, commands, sessions, applied, storage, timers, disposed };
}

test("correlation and policy are opt-in, detached from runtime and never model-facing", async () => {
  const { setup, host, sessions } = fixture();
  const dispose = await setup();
  const input = { ...target, requestID: "status-1" };
  for (const requestID of ["", "x".repeat(65), "two words", 2]) {
    await expect(host.handlers.applyOnce({ ...target, requestID }, call)).rejects.toThrow();
  }
  expect(sessions).toEqual([]);
  const expected = parsePresetConfig(config);
  if (!expected) throw Error("invalid fixture");
  const read = async () => {
    const raw = await host.handlers.status(input, call);
    expect(raw).toEqual(trophilotRpc.methods.status.output.parse(raw));
    return raw;
  };
  const reply = await read();
  if (!("policy" in reply) || !reply.policy) throw Error("missing policy");
  expect(reply.policy).toEqual(expected);
  reply.policy.rules.length = 0;
  expect(await read()).toMatchObject({ ...input, policy: expected });
  expect(await host.handlers.status(target, call)).not.toHaveProperty("policy");
  expect(await host.handlers.status(target, call)).not.toHaveProperty("evidence");
  const tool = await host.tool.execute({ action: "status" }, { ...call, ...target });
  expect(tool.output).not.toHaveProperty("policy");
  expect(tool.output).not.toHaveProperty("evidence");
  await expect(host.tool.execute({ action: "status", requestID: "x" }, { ...call, ...target })).rejects.toThrow();
  await dispose();
  const release = await setup("invalid");
  expect(await read()).toMatchObject({
    ...input, policy: null,
    evidence: { hold: "invalid configuration", apply: { eligible: false, reason: "invalid" } },
  });
  await release();
});

test("correlated status withholds policy and private errors on failed session or setting reads", async () => {
  const { setup, host, storage, applied } = fixture();
  const dispose = await setup();
  const input = { ...target, requestID: "status-2" };
  for (const failure of ["failSession", "failSetting"] as const) {
    host[failure] = true;
    await expect(host.handlers.status(input, call)).rejects.toThrow(/^Trophilot status unavailable$/);
    const legacy = await host.handlers.status(target, call);
    expect(legacy.decision.result).toBe("failed");
    expect(legacy).not.toHaveProperty("policy");
    expect(legacy).not.toHaveProperty("evidence");
    expect(JSON.stringify(legacy)).not.toContain("private");
    host[failure] = false;
  }
  expect(storage.size).toBe(0);
  expect(applied).toEqual([]);
  await dispose();
});

test("non-status replies echo correlation but never include policy, even on peer failure", async () => {
  const { setup, host, applied } = fixture();
  const dispose = await setup();
  const input = { ...target, requestID: "x".repeat(64) };
  host.failRead = true;
  for (const method of ["preview", "applyOnce", "auto"] as const) {
    const args = method === "auto" ? { ...input, enabled: false } : input;
    const reply = await host.handlers[method](args, call);
    expect(trophilotRpc.methods[method].output.parse(reply)).toMatchObject(input);
    expect(reply).not.toHaveProperty("policy");
    expect(reply).not.toHaveProperty("evidence");
    expect(JSON.stringify(reply)).not.toContain("private");
    if (method === "applyOnce") expect(reply.decision.result).toBe("failed");
  }
  expect(applied).toEqual([]);
  await dispose();
});

test("a partial SDK context cannot initiate config loading", async () => {
  const { ctx } = fixture();
  let loads = 0;
  const load = () => { loads++; return undefined; };
  const release = await setupControls({ session: ctx.session } as Plugin.Context, load);
  await release();
  const incomplete = { session: ctx.session, storage: ctx.storage } as Plugin.Context;
  await expect(setupControls(incomplete, load)).rejects.toThrow("Incomplete Trophilot host context");
  expect(loads).toBe(0);
});

test("typed RPC preview, apply-once and per-session persisted auto share the command runtime", async () => {
  const { setup, host, commands, sessions, applied, storage, timers, disposed } = fixture();
  const cleanup = await setup();
  expect(trophilotRpc.id).toBe("trophilot.v1");
  expect(sessions).toEqual([]);
  await host.prompt(target);
  const preview = await host.handlers.preview(target, call);
  expect(preview.decision).toMatchObject({ result: "selected", preset: "gpt-led" });
  expect(applied).toEqual([]);
  expect(storage.size).toBe(0);
  expect((await host.handlers.applyOnce(target, call)).decision.result).toBe("applied");
  expect(applied).toEqual([{ ...target, presetName: "fast" }]);
  expect(storage.size).toBe(0);
  expect((await host.handlers.status(target, call)).recent[0]?.result).toBe("applied");
  await commands.get("trophilot-auto-on")!(target);
  expect(timers.size).toBe(1);
  expect([...storage.values()]).toEqual([true]);
  await cleanup();
  await cleanup();
  expect(timers.size).toBe(0);
  expect(disposed).toEqual(["execute.before", "prompt", "command", "tool", "rpc"]);

  host.preset = "base";
  const release = await setup();
  expect((await host.handlers.status({ sessionID: "ses_other" }, call)).enabled).toBe(false);
  const prompt = Object.freeze({ ...target, get prompt(): never { throw new Error("prompt accessed"); } });
  await host.prompt(prompt);
  expect(applied.length).toBe(2);
  await commands.get("trophilot-auto-off")!(prompt);
  host.preset = "base";
  await host.prompt(prompt);
  expect(applied.length).toBe(2);
  await commands.get("trophilot-apply-once")!(prompt);
  expect(applied.length).toBe(3);
  expect([...storage.values()]).toEqual([false]);
  await release();
});

test("task and subagent hooks observe only the invoking session; stale callbacks cannot write", async () => {
  const { setup, host, commands, sessions, applied, timers } = fixture();
  const cleanup = await setup();
  await host.handlers.auto({ ...target, enabled: true }, call);
  const count = sessions.length;
  await host.before({ ...target, tool: "trophilot_control" });
  expect(sessions.length).toBe(count);
  for (const tool of ["task", "subagent"]) {
    host.preset = "base";
    await host.before({ ...target, tool });
  }
  expect(applied.map(input => input.sessionID)).toEqual([target.sessionID, target.sessionID]);
  await cleanup();
  expect(timers.size).toBe(0);
  host.preset = "base";
  await host.prompt(target);
  await host.before({ ...target, tool: "task" });
  await expect(commands.get("trophilot-apply-once")!(target)).rejects.toThrow();
  await expect(host.handlers.applyOnce(target, call)).rejects.toThrow();
  expect(applied.length).toBe(2);
});

test("direct tool calls cannot bypass read-only validation or override the host session", async () => {
  const { setup, host, sessions, storage, applied } = fixture();
  const cleanup = await setup();
  expect(host.tool.name).toBe("trophilot_control");
  const invoke = (input: unknown) => host.tool.execute(input, { ...call, ...target });
  for (const input of [
    { action: "auto", enabled: true }, { action: "apply-once" },
    { action: "preview", sessionID: "ses_other" }, { action: "status", enabled: true },
  ]) await expect(invoke(input)).rejects.toThrow();
  await expect(host.handlers.auto({ ...target, enabled: "false" }, call)).rejects.toThrow();
  await expect(host.handlers.applyOnce(target, { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(sessions).toEqual([]);
  // The host reports a native model; the model-facing tool still gets none
  // of the evidence a trusted, correlated status would.
  host.session = { model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" } };
  const inspected = await invoke({ action: "status" });
  expect(inspected.output.enabled).toBe(false);
  expect(Object.keys(inspected.output).sort()).toEqual(["decision", "enabled", "recent"]);
  expect(JSON.stringify(inspected)).not.toContain("glm-5.4");
  expect(JSON.stringify(inspected)).not.toContain("evidence");
  expect((await invoke({ action: "preview" })).output.decision.result).toBe("selected");
  expect(sessions).toEqual([target.sessionID, target.sessionID]);
  expect(storage.size).toBe(0);
  expect(applied).toEqual([]);
  await cleanup();
});

test("RPC and tool parse failures never echo untrusted keys or accessor errors", async () => {
  const { setup, host, sessions } = fixture();
  const cleanup = await setup();
  const extra = { ["x".repeat(100_000)]: true };
  const invalid = /^Invalid Trophilot input$/;
  for (const handler of [host.handlers.status, host.handlers.preview, host.handlers.applyOnce]) {
    await expect(handler({ ...target, ...extra }, call)).rejects.toThrow(invalid);
  }
  await expect(host.handlers.auto({ ...target, enabled: true, ...extra }, call)).rejects.toThrow(invalid);
  await expect(host.tool.execute({ action: "status", ...extra }, { ...target, ...call }))
    .rejects.toThrow(invalid);
  await expect(host.handlers.status({ get sessionID() { throw new Error("private"); } }, call))
    .rejects.toThrow(invalid);
  expect(sessions).toEqual([]);
  await cleanup();
});

test("all control and activity surfaces bound session IDs before runtime access", async () => {
  const { setup, host, commands, sessions } = fixture();
  const cleanup = await setup();
  const long = { sessionID: "s".repeat(257) };
  await expect(host.handlers.applyOnce(long, call)).rejects.toThrow(/^Invalid Trophilot input$/);
  await expect(host.handlers.auto({ ...long, enabled: true }, call)).rejects.toThrow();
  await expect(host.tool.execute({ action: "status" }, { ...long, ...call })).rejects.toThrow();
  await expect(commands.get("trophilot-auto-on")!(long)).rejects.toThrow();
  await host.prompt(long);
  await host.before({ ...long, tool: "task" });
  expect(sessions).toEqual([]);
  const sessionID = "s".repeat(256);
  await host.handlers.status({ sessionID }, call);
  expect(sessions).toEqual([sessionID]);
  await cleanup();
});

test("a failed disable rejects without exposing storage errors", async () => {
  const { setup, host, commands, storage } = fixture();
  const cleanup = await setup();
  await commands.get("trophilot-auto-on")!(target);
  host.failSave = true;
  await expect(commands.get("trophilot-auto-off")!(target)).rejects.toThrow(
    /^Trophilot command did not complete$/,
  );
  expect([...storage.values()]).toEqual([true]);
  await cleanup();
});

test("invalid config leaves controls available but inert; peer errors do not leak", async () => {
  const { setup, host, commands, sessions, storage, applied } = fixture();
  const cleanup = await setup("invalid");
  await expect(commands.get("trophilot-auto-on")!(target)).rejects.toThrow(
    /^Trophilot command did not complete$/,
  );
  await host.prompt(target);
  expect((await host.handlers.applyOnce(target, call)).decision.result).toBe("hold");
  expect((await host.handlers.status(target, call)).enabled).toBe(false);
  expect(sessions).toEqual([]);
  expect(storage.size).toBe(0);
  await cleanup();
  const release = await setup();
  host.failRead = true;
  const result = await host.handlers.applyOnce(target, call);
  expect(result.decision.result).toBe("failed");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(applied).toEqual([]);
  await release();
});

test("a late registration error rolls back, even if one dispose fails", async () => {
  const { setup, host, disposed, sessions } = fixture();
  host.failInstall = true;
  await expect(setup()).rejects.toThrow("Trophilot registration failed");
  expect(disposed).toEqual(["prompt", "command", "tool", "rpc"]);
  await host.prompt(target);
  await expect(host.handlers.applyOnce(target, call)).rejects.toThrow();
  expect(sessions).toEqual([]);
});

const evidenceOf = (reply: Awaited<ReturnType<Handlers["status"]>>) =>
  "evidence" in reply ? reply.evidence : undefined;

test("a correlated status carries detached, sanitized evidence for the session, binding and policy", async () => {
  const { setup, host, applied, storage, sessions, timers } = fixture();
  const cleanup = await setup();
  const input = { ...target, requestID: "status-3" };
  const read = async () => {
    const raw = await host.handlers.status(input, call);
    // The reply is exactly what the declared output round-trips to.
    expect(raw).toEqual(trophilotRpc.methods.status.output.parse(raw));
    return raw;
  };
  host.session = { model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" } };
  const first = await read();
  const evidence = statusEvidenceSchema.parse(evidenceOf(first));
  expect(evidence).toEqual({
    session: "root",
    model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" },
    slim: { status: "bound", presetName: "base" },
    roles: [
      {
        role: "deep", status: "mismatch",
        expected: { model: "openai/gpt-5.2", variant: "high" },
        observed: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
      },
      {
        role: "coordinator", status: "missing",
        expected: { model: "openai/gpt-5.2", variant: "high" },
        observed: { model: null, variant: null },
      },
    ],
    target: { preset: "gpt-led", reason: "rule matched", slim: "fast" },
    hold: null,
    apply: { eligible: true },
  });
  // The evidence itself names no session, request or parent identifier.
  expect(JSON.stringify(evidence)).not.toMatch(/ses_|status-3/);
  // Each reply owns its evidence: a caller's mutation cannot leak ahead.
  if (!("evidence" in first)) throw Error("missing evidence");
  first.evidence.apply = { eligible: false, reason: "stale" };
  first.evidence.roles = null;
  first.evidence.slim = { status: "unbound" };
  expect(evidenceOf(await read())).toEqual(evidence);
  // The uncorrelated method and the model-facing tool never receive it.
  expect(await host.handlers.status(target, call)).not.toHaveProperty("evidence");
  const tool = await host.tool.execute({ action: "status" }, { ...call, ...target });
  expect(tool.output).not.toHaveProperty("evidence");
  expect(JSON.stringify(tool)).not.toContain("glm-5.4");
  expect(JSON.stringify(tool)).not.toContain("evidence");

  // Evidence is not an input: callers cannot request or suppress it.
  const before = sessions.length;
  for (const extra of [{ evidence: true }, { requestID: "x", evidence: false }]) {
    await expect(host.handlers.status({ ...target, ...extra }, call))
      .rejects.toThrow(/^Invalid Trophilot input$/);
    await expect(host.handlers.preview({ ...target, ...extra }, call))
      .rejects.toThrow(/^Invalid Trophilot input$/);
  }
  expect(sessions.length).toBe(before);

  // Once applied, every critical role of the target is observed to match.
  await host.handlers.applyOnce({ ...target, requestID: "apply-1" }, call);
  expect(applied).toEqual([{ ...target, presetName: "fast" }]);
  const matched = evidenceOf(await read());
  expect(matched).toMatchObject({
    session: "root", slim: { status: "bound", presetName: "fast" },
    target: { preset: "gpt-led", slim: "fast" }, hold: null, apply: { eligible: true },
  });
  expect(matched?.roles?.map(role => [role.role, role.status]))
    .toEqual([["deep", "match"], ["coordinator", "match"]]);
  expect(storage.size).toBe(0);
  expect(timers.size).toBe(0);
  await cleanup();
});

test("evidence withholds values that are not safe identifiers, whole", async () => {
  const { setup, host, sessions } = fixture();
  const cleanup = await setup();
  const input = { ...target, requestID: "status-4" };
  host.session = { model: { providerID: "secret provider", id: "glm-5.4" } };
  host.preset = "private preset";
  host.team = { deep: { model: "private model", variant: "private variant" } };
  const reply = await host.handlers.status(input, call);
  expect(evidenceOf(reply)).toMatchObject({
    model: null,
    slim: { status: "bound", presetName: null },
    roles: [
      {
        role: "deep", status: "mismatch",
        expected: { model: "openai/gpt-5.2", variant: "high" },
        observed: { model: null, variant: null },
      },
      { role: "coordinator", status: "missing" },
    ],
  });
  expect(JSON.stringify(reply)).not.toMatch(/secret|private/);
  host.preset = "base";
  host.team = { deep: { model: "openai/gpt-5.2", variant: "high" } };
  expect(evidenceOf(await host.handlers.status(input, call))).toMatchObject({
    roles: [
      { role: "deep", status: "match" },
      { role: "coordinator", status: "missing", observed: { model: null, variant: null } },
    ],
  });
  // Each status adds exactly one session read; nothing else was touched.
  expect(sessions.length).toBe(2);
  await cleanup();
});

test("a child session is reported with its parent withheld and is written only on a proven binding", async () => {
  const { setup, host, applied, storage, timers } = fixture();
  const cleanup = await setup();
  const input = { ...target, requestID: "status-5" };
  host.session = { parentID: "ses_parent" };
  host.bound = false;
  expect(evidenceOf(await host.handlers.status(input, call))).toMatchObject({
    session: "child", slim: { status: "unbound" }, roles: null,
    target: { preset: "gpt-led", slim: "fast" }, hold: null,
    apply: { eligible: false, reason: "unbound child" },
  });
  expect((await host.handlers.applyOnce({ ...target, requestID: "apply-1" }, call)).decision)
    .toMatchObject({ result: "hold", reason: "child unbound" });
  expect(applied).toEqual([]);
  // A preset the policy does not map is not this session's to change.
  host.bound = true;
  host.preset = "private";
  const foreign = await host.handlers.status(input, call);
  expect(evidenceOf(foreign)).toMatchObject({
    session: "child", slim: { status: "bound", presetName: "private" },
    apply: { eligible: false, reason: "child bound" },
  });
  expect(JSON.stringify(foreign)).not.toContain("ses_parent");
  expect((await host.handlers.applyOnce(target, call)).decision)
    .toMatchObject({ result: "hold", reason: "child bound" });
  expect(applied).toEqual([]);
  // Bound to the default mapping with its exact roles: the switch of the
  // child's own future team is offered, and only its own session is written.
  host.preset = "base";
  const proven = await host.handlers.status(input, call);
  expect(evidenceOf(proven)).toMatchObject({
    session: "child", slim: { status: "bound", presetName: "base" },
    target: { preset: "gpt-led", slim: "fast" }, apply: { eligible: true },
  });
  expect(JSON.stringify(proven)).not.toContain("ses_parent");
  const switched = await host.handlers.applyOnce({ ...target, requestID: "apply-2" }, call);
  expect(switched.decision).toMatchObject({ result: "applied", preset: "gpt-led" });
  expect(applied).toEqual([{ sessionID: target.sessionID, presetName: "fast" }]);
  // Unreadable bindings are never described as unbound.
  host.failRead = true;
  expect(evidenceOf(await host.handlers.status(input, call))).toMatchObject({
    session: "child", slim: { status: "unavailable" }, roles: null,
    apply: { eligible: false, reason: "unavailable" },
  });
  expect(JSON.stringify(await host.handlers.status(input, call))).not.toContain("private");
  expect(storage.size).toBe(0);
  expect(timers.size).toBe(0);
  await cleanup();
});

test("a misclassified session is reported invalid and blocks every control", async () => {
  const { setup, host, applied, storage, commands } = fixture();
  const cleanup = await setup();
  const input = { ...target, requestID: "status-6" };
  for (const parentID of ["", "ses_controls", null]) {
    host.session = { parentID };
    expect(evidenceOf(await host.handlers.status(input, call))).toMatchObject({
      session: "invalid", model: null, slim: { status: "unavailable" }, target: null, hold: null,
      apply: { eligible: false, reason: "invalid" },
    });
    expect((await host.handlers.applyOnce(target, call)).decision)
      .toMatchObject({ result: "hold", reason: "invalid session" });
    await commands.get("trophilot-auto-on")!(target).catch(() => undefined);
    expect((await host.handlers.auto({ ...target, enabled: true }, call)).decision)
      .toMatchObject({ result: "hold", reason: "invalid session" });
  }
  expect(applied).toEqual([]);
  expect(storage.size).toBe(0);
  await cleanup();
});

test("the evidence wire contract is strict, bounded and closed", () => {
  const role = {
    role: "deep", status: "match" as const,
    expected: { model: "openai/gpt-5.2", variant: "high" },
    observed: { model: "openai/gpt-5.2", variant: "high" },
  };
  const valid = {
    session: "root" as const,
    model: { providerID: "openai", id: "gpt-5.2", variant: "high" },
    slim: { status: "bound" as const, presetName: "fast" },
    roles: [role],
    target: { preset: "gpt-led" as const, reason: "rule matched" as const, slim: "fast" },
    hold: null,
    apply: { eligible: true as const },
  };
  expect(statusEvidenceSchema.parse(valid)).toEqual(valid);
  for (const broken of [
    { ...valid, sessionID: "ses_controls" },
    { ...valid, model: { providerID: "openai", id: "gpt-5.2", secret: "x" } },
    { ...valid, slim: { status: "bound", presetName: "fast", team: {} } },
    { ...valid, roles: Array.from({ length: 17 }, () => role) },
    { ...valid, roles: [{ ...role, status: "proven" }] },
    { ...valid, target: { preset: "zhipu", reason: "rule matched", slim: "fast" } },
    { ...valid, hold: "preset not allowed" },
    { ...valid, apply: { eligible: false, reason: "because" } },
    { ...valid, apply: { eligible: "true" } },
  ]) {
    expect(statusEvidenceSchema.safeParse(broken).success).toBe(false);
  }
  // No identifier carries text that is not safe to show as an identifier.
  for (const unsafe of ["secret provider", "a\nb", "", "x".repeat(129)]) {
    expect(statusEvidenceSchema.safeParse({ ...valid, model: { providerID: unsafe, id: "m" } }).success)
      .toBe(false);
    expect(statusEvidenceSchema.safeParse({ ...valid, slim: { status: "bound", presetName: unsafe } }).success)
      .toBe(false);
  }
});
