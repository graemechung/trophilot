import { afterEach, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ModelRefInput } from "../../src/host";
import {
  handoffJournalFileName,
  handoffRpc,
  provisionHandoffStore,
  setupHandoff,
  type HandoffAction,
  type HandoffCallerContext,
  type HandoffEvidence,
  type HandoffExecution,
  type HandoffInstallContext,
  type HandoffMessage,
  type HandoffObservationPort,
  type HandoffReceipt,
  type HandoffResult,
  type HandoffSessionPort,
  type HandoffStore,
  type HandoffSwitch,
  type HandoffSwitchPort,
} from "../../src/handoff";

/**
 * Joint replay drill, offline only.
 *
 * Real coordinator + real file journal (real trusted-file beneath) +
 * real registration layer + real session adapter, in front of a synthetic
 * session domain and observation port. No real host, service, credential
 * or live session is involved.
 *
 * "Compaction" here only drops the plugin-side instances (journal handle,
 * adapter host, coordinator, registration) and rebuilds fresh ones over
 * the same journal directory plus the same external synthetic host state.
 * It simulates loss of in-memory context only; it does not simulate any
 * host guarantee, compaction behaviour or autonomous agent behaviour.
 */

const PARENT = "ses_parent";
const CHILD = "ses_child";
const TARGET: ModelRefInput = { id: "target-model", providerID: "provider", variant: "high" };
const BEFORE: ModelRefInput = { id: "before-model", providerID: "provider", variant: "high" };

type Phase = Extract<HandoffResult, { ok: true }>["phase"];
type Reason = Extract<HandoffResult, { ok: false }>["reason"];
const ok = (operationID: string, phase: Phase): HandoffResult => ({ ok: true, operationID, phase });
const failed = (reason: Reason): HandoffResult => ({ ok: false, reason });

type SessionRecord = Awaited<ReturnType<HandoffSessionPort["get"]>>;
type SyntheticInput = Parameters<HandoffSessionPort["synthetic"]>[0];
type SyntheticRecord = Awaited<ReturnType<HandoffSessionPort["synthetic"]>>;
type SwitchInput = Parameters<HandoffSessionPort["switchModel"]>[0];

function sessionRecord(model: ModelRefInput | undefined): SessionRecord {
  return {
    id: CHILD,
    parentID: PARENT,
    projectID: "project_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    title: "synthetic child",
    metadata: {},
    location: { directory: "/synthetic" },
    ...(model ? { model: { ...model } } : {}),
  } as unknown as SessionRecord;
}

function syntheticRecord(input: SyntheticInput): SyntheticRecord {
  return {
    id: input.id,
    sessionID: input.sessionID,
    time: { created: 1 },
    type: "synthetic",
    payload: { text: input.text },
    delivery: input.delivery,
  } as unknown as SyntheticRecord;
}

interface World {
  model: ModelRefInput | undefined;
  active: boolean;
  inbox: boolean;
  switches: number;
  syntheticCalls: SyntheticInput[];
  receipts: Map<string, HandoffReceipt>;
  receiptProbes: HandoffMessage[];
  executionProbes: HandoffExecution[];
  failNextSynthetic: boolean;
  switchHook: (() => void) | undefined;
  receiptAnswer: ((message: HandoffMessage) => HandoffReceipt | undefined) | undefined;
  execution: ((request: HandoffExecution) => HandoffEvidence | undefined) | undefined;
}

/** Synthetic session domain behind the real adapter; state is the "host", so it survives compaction rebuilds. */
class FakeSession implements HandoffSessionPort {
  constructor(private readonly world: World) {}

  get = async (input: Parameters<HandoffSessionPort["get"]>[0]) => ({
    ...sessionRecord(this.world.model),
    id: input.sessionID,
  });

  switchModel = async (input: SwitchInput): Promise<void> => {
    this.world.switches++;
    if (this.world.switchHook) this.world.switchHook();
    else this.world.model = { ...input.model };
  };

  synthetic = async (input: SyntheticInput): Promise<SyntheticRecord> => {
    this.world.syntheticCalls.push({ ...input });
    // The notice is enqueued under its fixed ID even when the ack is lost.
    this.world.receipts.set(input.id!, { sessionID: input.sessionID, messageID: input.id! });
    if (this.world.failNextSynthetic) {
      this.world.failNextSynthetic = false;
      throw new Error("synthetic ack lost");
    }
    return syntheticRecord(input);
  };
}

/** Per-call RPC caller binding: each call's signal resolves (or not) on its own. */
class Binder {
  readonly owners = new WeakMap<AbortSignal, string>();
  readonly calls: AbortSignal[] = [];

  resolve = ({ signal }: HandoffCallerContext): string | undefined => {
    this.calls.push(signal);
    return this.owners.get(signal);
  };

  signalFor(caller?: string): AbortSignal {
    const signal = new AbortController().signal;
    if (caller !== undefined) this.owners.set(signal, caller);
    return signal;
  }
}

type ToolExecute = (input: unknown, context: unknown) => Promise<{ output: HandoffResult }>;
interface CapturedTool {
  name: string;
  id: string;
  execute: ToolExecute;
  [key: string]: unknown;
}
type RpcHandlersMap = Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<HandoffResult>>;
interface FakeEditor {
  get(id: string): CapturedTool | undefined;
  list(): CapturedTool[];
  add(tool: CapturedTool): void;
  namespace(): never;
  update(): never;
  remove(): never;
}

/** Minimal plugin context (tool registry + RPC register) for the real registration layer. */
class FakePluginHost {
  readonly entries = new Map<string, CapturedTool>();
  tool: CapturedTool | undefined;
  handlers: RpcHandlersMap | undefined;
  definition: unknown;

  context(): HandoffInstallContext {
    return {
      tool: {
        list: async () => [...this.entries.values()],
        transform: async (callback: (editor: FakeEditor) => void) => {
          const added: string[] = [];
          const editor: FakeEditor = {
            get: (id) => this.entries.get(id),
            list: () => [...this.entries.values()],
            add: (tool) => {
              const entry = { ...tool, id: tool.name };
              this.entries.set(tool.name, entry);
              this.tool = entry;
              added.push(tool.name);
            },
            namespace: () => { throw new Error("namespace must not be used"); },
            update: () => { throw new Error("update must not be used"); },
            remove: () => { throw new Error("remove must not be used"); },
          };
          callback(editor);
          return {
            dispose: async () => {
              for (const name of added) this.entries.delete(name);
            },
          };
        },
      },
      rpc: {
        register: async (definition: unknown, handlers: RpcHandlersMap) => {
          this.definition = definition;
          this.handlers = handlers;
          return { dispose: async () => {} };
        },
      },
    } as unknown as HandoffInstallContext;
  }
}

interface Built {
  host: FakePluginHost;
  tool(input: unknown, sessionID?: string): Promise<{ output: HandoffResult }>;
  rpc(action: HandoffAction, input: unknown, signal?: AbortSignal): Promise<HandoffResult>;
  dispose(): Promise<void>;
}

// Private scratch under this worktree's .local, whatever TMPDIR says.
const repoRoot = path.resolve(import.meta.dir, "..", "..");
const localRoot = path.join(repoRoot, ".local");
const scratchRoot = path.join(localRoot, "joint-replay-tests");

function ensureScratchLayer(directory: string, ownerOnly: boolean): void {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`scratch layer is not a real directory: ${directory}`);
  }
  if (ownerOnly && (info.mode & 0o077) !== 0) {
    throw new Error(`scratch layer is group/world accessible: ${directory}`);
  }
}

function makeDir(): string {
  ensureScratchLayer(localRoot, false);
  ensureScratchLayer(scratchRoot, true);
  return mkdtempSync(path.join(scratchRoot, "case-"));
}

function makeFixture() {
  const directory = makeDir();
  const world: World = {
    model: { ...BEFORE },
    active: false,
    inbox: false,
    switches: 0,
    syntheticCalls: [],
    receipts: new Map(),
    receiptProbes: [],
    executionProbes: [],
    failNextSynthetic: false,
    switchHook: undefined,
    receiptAnswer: undefined,
    execution: undefined,
  };
  const binder = new Binder();
  const session = new FakeSession(world);
  const observation: Required<HandoffObservationPort> = {
    active: async () => world.active,
    inbox: async () => world.inbox,
    receipt: async (message) => {
      world.receiptProbes.push({ ...message });
      return world.receiptAnswer ? world.receiptAnswer(message) : world.receipts.get(message.messageID);
    },
    execution: async (request) => {
      world.executionProbes.push({ ...request, model: { ...request.model } });
      return world.execution?.(request);
    },
  };

  let built: Built | undefined;

  const store: HandoffStore = { directory, handover: { previousWriterExited: true }, storeID: crypto.randomUUID() };
  let correlatedSwitch: HandoffSwitchPort | undefined;

  async function open(selected = store): Promise<Built> {
    const pluginHost = new FakePluginHost();
    const install = await setupHandoff({ ...pluginHost.context(), session }, {
      store: selected, observation, resolveCaller: binder.resolve, correlatedSwitch,
    });
    expect(pluginHost.definition).toBe(handoffRpc);
    const instance: Built = {
      host: pluginHost,
      tool: (input, sessionID = PARENT) => {
        if (!pluginHost.tool) throw new Error("handoff tool was not registered");
        return pluginHost.tool.execute(input, { sessionID, signal: new AbortController().signal });
      },
      rpc: (action, input, signal) => {
        if (!pluginHost.handlers) throw new Error("handoff RPC was not registered");
        return pluginHost.handlers[action]!(input, { signal: signal ?? binder.signalFor(PARENT) });
      },
      dispose: () => install.dispose(),
    };
    built = instance;
    return instance;
  }

  async function build(port?: HandoffSwitchPort) {
    correlatedSwitch = port;
    await provisionHandoffStore(store);
    return open();
  }

  /** Simulated compaction: release, then rebuild every plugin-side instance over the same directory. */
  async function compact(): Promise<Built> {
    await built?.dispose();
    return open();
  }

  async function cleanup(): Promise<void> {
    await built?.dispose();
    built = undefined;
    rmSync(directory, { recursive: true, force: true });
  }

  return { directory, world, binder, build, compact, cleanup, store, open };
}

type Fixture = ReturnType<typeof makeFixture>;
const fixtures: Fixture[] = [];
function fixture(): Fixture {
  const created = makeFixture();
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  for (const created of fixtures.splice(0)) await created.cleanup();
});

test("restart requires the same intact store, clean writer handover and no recovery residue", async () => {
  const fx = fixture();
  const file = path.join(fx.directory, handoffJournalFileName);
  await expect(fx.open()).rejects.toThrow();
  const first = await fx.build();
  const key = { operationID: "disk" };
  expect(await first.rpc("begin", { ...key, childID: CHILD, model: TARGET })).toEqual(ok("disk", "ready"));
  await first.dispose();
  const before = lstatSync(file);
  const bytes = readFileSync(file, "utf8");
  const backup = `${file}.bak`;
  const previous = readFileSync(backup);
  const previousInode = lstatSync(backup).ino;
  const noncanonical = Buffer.from(`\uFEFF${bytes}`);
  writeFileSync(file, noncanonical);
  await expect(fx.open()).rejects.toThrow("Missing or invalid handoff store");
  expect(readFileSync(file)).toEqual(noncanonical);
  expect(lstatSync(file).ino).toBe(before.ino);
  expect(readFileSync(backup)).toEqual(previous);
  expect(lstatSync(backup).ino).toBe(previousInode);
  writeFileSync(file, bytes);
  await expect(provisionHandoffStore(fx.store)).rejects.toThrow();
  await expect(fx.open({ ...fx.store, storeID: crypto.randomUUID() })).rejects.toThrow();
  await expect(fx.open({
    ...fx.store, handover: { previousWriterExited: true, previousWriterPid: process.pid },
  })).rejects.toThrow();
  writeFileSync(`${file}.lock`, "unknown writer", { mode: 0o600 });
  await expect(fx.open()).rejects.toThrow();
  unlinkSync(`${file}.lock`);
  const reopened = await fx.open();
  expect(await reopened.rpc("status", key)).toEqual(ok("disk", "ready"));
  expect(lstatSync(file).ino).toBe(before.ino);
  expect(readFileSync(file, "utf8")).toBe(bytes);
  unlinkSync(file);
  expect(await reopened.rpc("begin", { ...key, childID: CHILD, model: TARGET })).toEqual(failed("unavailable"));
  await reopened.dispose();
  await expect(fx.open()).rejects.toThrow();
  await expect(provisionHandoffStore(fx.store)).rejects.toThrow(); // orphaned backup
  writeFileSync(file, JSON.stringify({ ...JSON.parse(bytes), graph: '{"version":1,"records":[0],"records":[]}' }), { mode: 0o600 });
  await expect(fx.open()).rejects.toThrow("Missing or invalid handoff store");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(bytes), graph: "{}" }));
  await expect(fx.open()).rejects.toThrow("Invalid handoff graph");
  expect(fx.world.switches).toBe(0);
  expect(fx.world.syntheticCalls).toHaveLength(0);
});

test("lost switch and continuation acknowledgements across disk reopen: reconcile, never replay", async () => {
  const fx = fixture();
  const { world } = fx;
  const attempts: HandoffSwitch[] = [];
  world.active = true;
  let b = await fx.build({
    async dispatch(input) {
      attempts.push(input);
      world.model = input.model;
      throw Error("private switch failure");
    },
    async receipt() {
      return { ...attempts[0], outcome: "applied" };
    },
  });
  const key = { operationID: "lost" };
  const begin = { ...key, childID: CHILD, model: TARGET, pause: true };
  expect(await b.rpc("begin", begin)).toEqual(ok("lost", "pause_queued"));
  world.active = false;
  expect(await b.rpc("commit", key)).toEqual(failed("uncertain"));
  b = await fx.compact();
  expect(await b.rpc("status", key)).toEqual(ok("lost", "switch_pending"));
  expect(await b.rpc("confirm", key)).toEqual(ok("lost", "switched"));
  expect(world.syntheticCalls).toHaveLength(1);
  b = await fx.compact();
  world.failNextSynthetic = true;
  await Promise.all([b.rpc("commit", key), b.tool({ action: "commit", ...key })]);
  b = await fx.compact();
  expect(await b.rpc("status", key)).toEqual(ok("lost", "resume_pending"));
  expect(await b.rpc("confirm", key)).toEqual(ok("lost", "resume_queued"));
  expect((await b.rpc("abandon", key)).ok).toBe(false);
  expect((await b.rpc("begin", { ...begin, operationID: "replacement" })).ok).toBe(false);
  world.execution = ({ after, messageID }) => ({
    sessionID: CHILD, operationID: key.operationID, model: TARGET, createdAt: after + 1, messageID,
  });
  b = await fx.compact();
  expect(await b.rpc("confirm", key)).toEqual(ok("lost", "confirmed"));
  expect(await b.rpc("commit", key)).toEqual(ok("lost", "confirmed"));
  expect(world.syntheticCalls.map(c => c.resume)).toEqual([false, true]);
  expect(attempts).toHaveLength(1);
  expect(world.switches).toBe(0);
  const disk = readFileSync(path.join(fx.directory, handoffJournalFileName), "utf8");
  expect(disk).not.toContain("private switch failure");
  for (const call of world.syntheticCalls) expect(disk).not.toContain(call.text);
});

test("busy child: pause, switch and resume exactly once across tool/RPC replay and compaction rebuilds", async () => {
  const fx = fixture();
  const { world } = fx;
  const op = "op-busy";
  world.active = true;
  let b = await fx.build();

  // Begin (busy, pause requested): exactly one steer pause, no switch yet.
  const beginTool = { action: "begin", operationID: op, childID: CHILD, model: TARGET, pause: true };
  expect(await b.tool(beginTool)).toEqual({ output: ok(op, "pause_queued") });
  expect(world.syntheticCalls).toHaveLength(1);
  expect(world.syntheticCalls[0]).toMatchObject({ sessionID: CHILD, delivery: "steer", resume: false });
  const pauseID = world.syntheticCalls[0]!.id!;
  expect(pauseID).toMatch(/^msg_[a-f0-9]{32}$/);
  expect(world.switches).toBe(0);

  // Replay the same begin over RPC, then tool again: still one pause.
  expect(await b.rpc("begin", { operationID: op, childID: CHILD, model: TARGET, pause: true }))
    .toEqual(ok(op, "pause_queued"));
  expect(await b.tool(beginTool)).toEqual({ output: ok(op, "pause_queued") });
  expect(world.syntheticCalls).toHaveLength(1);

  // Compaction: rebuild instances over the same journal directory.
  b = await fx.compact();
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "pause_queued"));
  expect(await b.tool({ action: "status", operationID: op })).toEqual({ output: ok(op, "pause_queued") });

  // Verify is busy while active, then ready once idle.
  expect(await b.tool({ action: "verify", operationID: op })).toEqual({ output: failed("busy") });
  world.active = false;
  expect(await b.rpc("verify", { operationID: op })).toEqual(ok(op, "ready"));

  // Commit: exactly one switch and one queued resume.
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: ok(op, "resume_queued") });
  expect(world.switches).toBe(1);
  expect(world.model).toEqual(TARGET);
  expect(world.syntheticCalls).toHaveLength(2);
  expect(world.syntheticCalls[1]).toMatchObject({ sessionID: CHILD, delivery: "queue", resume: true });
  const resumeID = world.syntheticCalls[1]!.id!;
  expect(resumeID).not.toBe(pauseID);

  // Replay commit over RPC and tool: no second switch, pause or resume.
  expect(await b.rpc("commit", { operationID: op })).toEqual(ok(op, "resume_queued"));
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: ok(op, "resume_queued") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(2);

  // Compaction again: replay still does not duplicate any effect.
  b = await fx.compact();
  expect(await b.rpc("commit", { operationID: op })).toEqual(ok(op, "resume_queued"));
  expect(await b.tool({ action: "status", operationID: op })).toEqual({ output: ok(op, "resume_queued") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(2);

  // Execution proof must be strictly after the boundary and match
  // operation, child, model and the applicable resume ID.
  const proof = (patch: Partial<HandoffEvidence>) => (request: HandoffExecution): HandoffEvidence => ({
    sessionID: CHILD,
    operationID: op,
    model: { ...TARGET },
    createdAt: request.after + 1,
    messageID: request.messageID,
    ...patch,
  });
  for (const [bad, viaRpc] of [
    [proof({ sessionID: "ses_other" }), false],
    [proof({ operationID: "op_other" }), true],
    [proof({ model: { ...TARGET, variant: "low" } }), false],
    [proof({ messageID: undefined }), true],
    [proof({ messageID: pauseID }), false],
  ] as const) {
    world.execution = bad;
    const result = viaRpc
      ? await b.rpc("confirm", { operationID: op })
      : (await b.tool({ action: "confirm", operationID: op })).output;
    expect(result).toEqual(ok(op, "resume_queued"));
  }
  // The boundary case needs the live `after`, so probe it directly last.
  world.execution = (request) => ({ ...proof({ createdAt: request.after })(request) });
  expect(await b.rpc("confirm", { operationID: op })).toEqual(ok(op, "resume_queued"));
  expect(world.executionProbes.at(-1)).toMatchObject({
    childID: CHILD, operationID: op, model: TARGET, messageID: resumeID,
  });
  expect(world.executionProbes.at(-1)!.after).toBeGreaterThan(0);

  world.execution = proof({});
  expect(await b.rpc("confirm", { operationID: op })).toEqual(ok(op, "confirmed"));

  // Rebuild once more and replay: confirmed is durable, effects stay at one each.
  b = await fx.compact();
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: ok(op, "confirmed") });
  expect(await b.rpc("begin", { operationID: op, childID: CHILD, model: TARGET, pause: true }))
    .toEqual(ok(op, "confirmed"));
  expect(await b.tool({ action: "confirm", operationID: op })).toEqual({ output: ok(op, "confirmed") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls.map((call) => call.id)).toEqual([pauseID, resumeID]);

  // Release first, stale callbacks are inert, then reopen the same directory.
  const staleTool = b.host.tool!;
  const staleHandlers = b.host.handlers!;
  const resolveCalls = fx.binder.calls.length;
  await b.dispose();
  expect(await staleTool.execute({ action: "status", operationID: op }, {
    sessionID: PARENT, signal: new AbortController().signal,
  })).toEqual({ output: failed("unavailable") });
  expect(await staleHandlers["status"]!({ operationID: op }, { signal: fx.binder.signalFor(PARENT) }))
    .toEqual(failed("unavailable"));
  expect(fx.binder.calls).toHaveLength(resolveCalls);

  b = await fx.compact();
  expect(await b.tool({ action: "status", operationID: op })).toEqual({ output: ok(op, "confirmed") });

  // RPC binds the caller per call and rejects unbound or foreign callers.
  const before = fx.binder.calls.length;
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "confirmed"));
  expect(await b.rpc("status", { operationID: op }, fx.binder.signalFor())).toEqual(failed("unauthorized"));
  expect(await b.rpc("status", { operationID: op }, fx.binder.signalFor("ses_other")))
    .toEqual(failed("unauthorized"));
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "confirmed"));
  expect(fx.binder.calls.slice(before)).toHaveLength(4);
  expect(new Set(fx.binder.calls.slice(before)).size).toBe(4);
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(2);
});

test("idle child: one switch, zero wakes, proof without a resume ID, replayed across tool/RPC and rebuilds", async () => {
  const fx = fixture();
  const { world } = fx;
  const op = "op-idle";
  let b = await fx.build();

  // Even with pause requested, an idle child needs no pause wake.
  expect(await b.rpc("begin", { operationID: op, childID: CHILD, model: TARGET, pause: true }))
    .toEqual(ok(op, "ready"));
  expect(await b.tool({ action: "begin", operationID: op, childID: CHILD, model: TARGET, pause: true }))
    .toEqual({ output: ok(op, "ready") });
  expect(world.syntheticCalls).toHaveLength(0);

  b = await fx.compact();
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: ok(op, "adopted") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(0);

  expect(await b.rpc("commit", { operationID: op })).toEqual(ok(op, "adopted"));
  b = await fx.compact();
  expect(await b.rpc("commit", { operationID: op })).toEqual(ok(op, "adopted"));
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(0);

  // For an adopted (never resumed) operation the applicable proof carries
  // no message ID, and must still be strictly after the boundary.
  const proof = (patch: Partial<HandoffEvidence>) => (request: HandoffExecution): HandoffEvidence => ({
    sessionID: CHILD,
    operationID: op,
    model: { ...TARGET },
    createdAt: request.after + 1,
    messageID: request.messageID,
    ...patch,
  });
  world.execution = (request) => proof({ createdAt: request.after })(request);
  expect(await b.tool({ action: "confirm", operationID: op })).toEqual({ output: ok(op, "adopted") });
  world.execution = proof({ messageID: `msg_${"1".repeat(32)}` });
  expect(await b.rpc("confirm", { operationID: op })).toEqual(ok(op, "adopted"));
  world.execution = proof({ model: { ...TARGET, id: "other-model" } });
  expect(await b.tool({ action: "confirm", operationID: op })).toEqual({ output: ok(op, "adopted") });
  expect(world.executionProbes.at(-1)).toMatchObject({ childID: CHILD, operationID: op, model: TARGET });
  expect(world.executionProbes.at(-1)!.messageID).toBeUndefined();

  world.execution = proof({});
  expect(await b.rpc("confirm", { operationID: op })).toEqual(ok(op, "confirmed"));
  expect(await b.tool({ action: "confirm", operationID: op })).toEqual({ output: ok(op, "confirmed") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(0);
});

test("pending pause reconciles only by its fixed ID and is never resent", async () => {
  const fx = fixture();
  const { world } = fx;
  const op = "op-pending-pause";
  world.active = true;
  world.failNextSynthetic = true; // enqueued under the fixed ID, ack lost
  let b = await fx.build();

  expect(await b.tool({ action: "begin", operationID: op, childID: CHILD, model: TARGET, pause: true }))
    .toEqual({ output: failed("uncertain") });
  expect(world.syntheticCalls).toHaveLength(1);
  const pauseID = world.syntheticCalls[0]!.id!;
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "pause_pending"));

  b = await fx.compact();
  expect(await b.tool({ action: "status", operationID: op })).toEqual({ output: ok(op, "pause_pending") });
  expect(await b.rpc("commit", { operationID: op })).toEqual(failed("uncertain"));
  expect(await b.tool({ action: "abandon", operationID: op })).toEqual({ output: failed("uncertain") });
  expect(world.syntheticCalls).toHaveLength(1);

  // A receipt for any other ID does not reconcile the pending pause.
  world.receiptAnswer = () => ({ sessionID: CHILD, messageID: `msg_${"0".repeat(32)}` });
  expect(await b.tool({ action: "confirm", operationID: op })).toEqual({ output: failed("uncertain") });
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "pause_pending"));
  expect(world.syntheticCalls).toHaveLength(1);

  // The durable receipt under the exact fixed ID reconciles after a rebuild,
  // without dispatching the synthetic notice a second time.
  world.receiptAnswer = undefined;
  b = await fx.compact();
  expect(await b.rpc("confirm", { operationID: op })).toEqual(ok(op, "pause_queued"));
  expect(world.syntheticCalls).toHaveLength(1);
  expect(world.receiptProbes.length).toBeGreaterThan(0);
  expect(world.receiptProbes.every((probe) => probe.messageID === pauseID && probe.kind === "pause")).toBe(true);

  world.active = false;
  expect(await b.rpc("verify", { operationID: op })).toEqual(ok(op, "ready"));
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: ok(op, "resume_queued") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(2);
});

test("switch_pending is neither retried nor released even when the model now matches", async () => {
  const fx = fixture();
  const { world } = fx;
  const op = "op-switch-pending";
  world.switchHook = () => { world.model = { ...TARGET, variant: "low" }; }; // dispatched, readback mismatch
  let b = await fx.build();

  expect(await b.rpc("begin", { operationID: op, childID: CHILD, model: TARGET, pause: false }))
    .toEqual(ok(op, "ready"));
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: failed("uncertain") });
  expect(world.switches).toBe(1);
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "switch_pending"));

  // The model now matches exactly; that alone must not prove or release it.
  world.switchHook = undefined;
  world.model = { ...TARGET };
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: failed("uncertain") });
  expect(await b.rpc("confirm", { operationID: op })).toEqual(failed("uncertain"));
  expect(await b.tool({ action: "abandon", operationID: op })).toEqual({ output: failed("uncertain") });
  expect(await b.rpc("begin", { operationID: op, childID: CHILD, model: TARGET, pause: false }))
    .toEqual(ok(op, "switch_pending"));
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(0);

  b = await fx.compact();
  expect(await b.rpc("status", { operationID: op })).toEqual(ok(op, "switch_pending"));
  expect(await b.tool({ action: "commit", operationID: op })).toEqual({ output: failed("uncertain") });
  expect(world.switches).toBe(1);
  expect(world.syntheticCalls).toHaveLength(0);
});
