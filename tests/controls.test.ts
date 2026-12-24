import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { setupControls } from "../src/controls";
import { trophilotRpc, type ControlResult } from "../src/index";
import { parsePresetConfig } from "../src/presets";
import { slimSessionPresetRpcID } from "../src/slim";

const target = { sessionID: "ses_controls" };
const call = { signal: new AbortController().signal };
const config = JSON.stringify({
  version: 1,
  auto: false,
  allowedPresets: ["fast", "base"],
  rules: [{ preset: "fast", time: { timeZone: "UTC", start: 540, end: 1020 } }],
  fallback: "base",
});

type Invoke = (input: unknown, context: typeof call) => Promise<ControlResult>;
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
    failRead: false,
    failSave: false,
    preset: "base",
    prompt: undefined as unknown as Command,
    before: undefined as unknown as (input: typeof target & { tool: string }) => Promise<void> | void,
    tool: undefined as unknown as Tool,
    handlers: {} as Record<keyof typeof trophilotRpc.methods, Invoke>,
  };
  function state(sessionID: string) {
    return { sessionID, presetName: host.preset, status: "bound", affects: "future-children-only" };
  }
  const ctx = {
    session: {
      async get({ sessionID }: typeof target) {
        sessions.push(sessionID);
        return { id: sessionID };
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
      get: async (key: string) => storage.get(key),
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
  expect(preview.decision).toMatchObject({ result: "selected", preset: "fast" });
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
  expect((await invoke({ action: "status" })).output.enabled).toBe(false);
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
