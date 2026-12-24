import { afterEach, describe, expect, test } from "bun:test";
import type { Plugin, Rpc } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type {
  RpcCallContext,
  RpcHandlers,
} from "@opencode/plugin/promise/rpc";
import type {
  Info as ToolInfo,
  ToolContext,
  ToolEditor,
  ToolHooks,
} from "@opencode/plugin/promise/tool";
import type { z } from "zod";
import {
  HandoffInstallError,
  handoffActions,
  handoffRpc,
  handoffRpcID,
  handoffToolName,
  installHandoff,
  type HandoffAction,
  type HandoffCallerResolver,
  type HandoffInstall,
  type HandoffInstallContext,
} from "../../src/handoff/registration";
import {
  handoffRequestSchema,
  handoffResultSchema,
  type HandoffCoordinator,
  type HandoffRequest,
  type HandoffResult,
} from "../../src/handoff/core";

/**
 * Synthetic host only: no real host, plugin peer, session store, credentials
 * or network are involved. The fakes model the pinned `@opencode/plugin` 2.6.6
 * surfaces as they are declared (`tool.transform`/`list`, `rpc.register`),
 * so passing here never claims real-host behaviour. The coordinator is a
 * recorder: these tests cover the binding layer (identity, input, signal,
 * install and release), not handoff policy.
 */

// --- Compile-time checks against the pinned declarations ---------------------

function assertType<Actual extends Expected, Expected>(): void {}

// The tool hook input exposes codemode and an optional info; a hook is an
// observation, never proof that a tool ran for a caller.
type Before = ToolHooks["execute.before"];
type After = ToolHooks["execute.after"];
assertType<Before["codemode"], boolean>();
assertType<After["codemode"], boolean>();
assertType<undefined, Before["info"]>();
assertType<undefined, After["info"]>();
assertType<Exclude<Before["info"], undefined>, ToolInfo>();
// Tool execution reads the session and the cooperative-stop signal.
assertType<ToolContext["signal"], AbortSignal>();
assertType<AbortSignal, ToolContext["signal"]>();
assertType<ToolContext["sessionID"], string>();
// The RPC call context carries only signal and error: no caller identity.
type BeginContext = RpcCallContext<(typeof handoffRpc)["methods"]["begin"]>;
assertType<keyof BeginContext, "signal" | "error">();
assertType<"signal" | "error", keyof BeginContext>();
assertType<BeginContext["signal"], AbortSignal>();
// No method declares errors, so failures travel in the output and the
// context's error factory has no valid name.
assertType<Rpc.ErrorName<(typeof handoffRpc)["methods"]["begin"]>, never>();
// RPC inputs never carry action; outputs are the coordinator's result.
type BeginInput = Rpc.Output<(typeof handoffRpc)["methods"]["begin"]["input"]>;
type BeginRequest = Extract<HandoffRequest, { action: "begin" }>;
assertType<BeginInput, Omit<BeginRequest, "action">>();
assertType<Omit<BeginRequest, "action">, BeginInput>();
assertType<Rpc.Output<(typeof handoffRpc)["methods"]["status"]["input"]>, { operationID: string }>();
assertType<Rpc.HandlerOutput<(typeof handoffRpc)["methods"]["begin"]["output"]>, HandoffResult>();
assertType<HandoffResult, Rpc.HandlerOutput<(typeof handoffRpc)["methods"]["begin"]["output"]>>();
// A full plugin context satisfies the minimal install context.
assertType<Plugin.Context, HandoffInstallContext>();

// --- Fakes -------------------------------------------------------------------

type ToolEntry = ToolInfo & { readonly id: string };
type AnyHandler = (input: unknown, context: unknown) => Promise<unknown>;
type HostRegistration = Registration & { disposeCalls: number; fail: boolean };
type RpcRecord = HostRegistration & {
  definition: unknown;
  handlers: Record<string, AnyHandler>;
};

function hostRegistration(onDispose: () => void): HostRegistration {
  const registration: HostRegistration = {
    disposeCalls: 0,
    fail: false,
    dispose: async () => {
      registration.disposeCalls += 1;
      // A failing dispose still unregisters in this fake (the host reports
      // the failure after teardown), so a later install sees a clean host.
      onDispose();
      if (registration.fail) throw new Error("host dispose failure");
    },
  };
  return registration;
}

const existingTool = (description: string): ToolEntry => ({
  id: handoffToolName,
  name: handoffToolName,
  input: handoffRequestSchema,
  description,
  execute: async () => ({}),
});

class FakeToolDomain {
  readonly entries = new Map<string, ToolEntry>();
  readonly registrations: HostRegistration[] = [];
  listCalls = 0;
  transformCalls = 0;
  hookCalls = 0;
  addCalls = 0;
  failList: Error | null = null;
  failTransform: Error | null = null;
  /** A tool only visible inside the transform editor (a concurrent registrant). */
  racingTool: ToolEntry | null = null;
  lastAdded: ToolEntry | null = null;

  list = async (): Promise<readonly ToolEntry[]> => {
    this.listCalls += 1;
    if (this.failList) throw this.failList;
    return [...this.entries.values()];
  };

  transform = async (
    callback: (editor: ToolEditor) => void,
  ): Promise<Registration> => {
    this.transformCalls += 1;
    if (this.failTransform) throw this.failTransform;
    const staged = new Map<string, ToolEntry>();
    if (this.racingTool) staged.set(this.racingTool.name, this.racingTool);
    const editor: ToolEditor = {
      list: () => [...this.entries.values(), ...staged.values()],
      get: (id) => this.entries.get(id) ?? staged.get(id),
      namespace: () => {
        throw new Error("namespace must not be used");
      },
      add: (tool) => {
        this.addCalls += 1;
        const entry = { ...tool, id: tool.name };
        staged.set(tool.name, entry);
        this.lastAdded = entry;
      },
      update: () => {
        throw new Error("update must not be used");
      },
      remove: () => {
        throw new Error("remove must not be used");
      },
    };
    callback(editor);
    const racing = this.racingTool?.name;
    const added = [...staged].filter(([name]) => name !== racing);
    for (const [name, entry] of added) this.entries.set(name, entry);
    const registration = hostRegistration(() => {
      for (const [name] of added) this.entries.delete(name);
    });
    this.registrations.push(registration);
    return registration;
  };

  hook = async (): Promise<Registration> => {
    this.hookCalls += 1;
    throw new Error("tool hooks must not be registered");
  };
}

class FakeRpcDomain {
  readonly registrations: RpcRecord[] = [];
  registerCalls = 0;
  failRegister: Error | null = null;

  register = async (
    definition: unknown,
    handlers: Record<string, AnyHandler>,
  ): Promise<Registration> => {
    this.registerCalls += 1;
    if (this.failRegister) throw this.failRegister;
    // Assign onto the registration itself (no spread): its dispose closure
    // counts calls on that same object.
    const registration: RpcRecord = Object.assign(hostRegistration(() => {}), {
      definition,
      handlers,
    });
    this.registrations.push(registration);
    return registration;
  };
}

class FakeHost {
  readonly tool = new FakeToolDomain();
  readonly rpc = new FakeRpcDomain();

  context(): HandoffInstallContext {
    return {
      tool: this.tool as unknown as HandoffInstallContext["tool"],
      rpc: this.rpc as unknown as HandoffInstallContext["rpc"],
    };
  }

  toolEntry(): ToolEntry {
    const entry = this.tool.entries.get(handoffToolName);
    if (!entry) throw new Error("handoff tool was not registered");
    return entry;
  }

  handlers(): RpcHandlers<typeof handoffRpc> {
    const registered = this.rpc.registrations[0];
    if (!registered) throw new Error("handoff RPC was not registered");
    return registered.handlers as RpcHandlers<typeof handoffRpc>;
  }
}

type RunCall = {
  request: HandoffRequest;
  ownerID: string | undefined;
  signal: AbortSignal | undefined;
};

class FakeCoordinator {
  readonly calls: RunCall[] = [];
  respond: (call: RunCall) => HandoffResult | Promise<HandoffResult> = () => ({
    ok: false,
    reason: "unauthorized",
  });

  run = async (
    request: HandoffRequest,
    ownerID: string | undefined,
    signal?: AbortSignal,
  ): Promise<HandoffResult> => {
    const call = { request, ownerID, signal };
    this.calls.push(call);
    return this.respond(call);
  };
}

const PARENT = "ses_parent";
const MODEL = { id: "glm-5.4", providerID: "zhipuai-coding-plan" } as const;
const BEGIN = {
  action: "begin",
  operationID: "op_1",
  childID: "ses_child",
  model: MODEL,
} as const;
const STATUS = { action: "status", operationID: "op_1" } as const;
const READY: HandoffResult = { ok: true, operationID: "op_1", phase: "ready" };
const UNAUTHORIZED: HandoffResult = { ok: false, reason: "unauthorized" };
const INVALID_INPUT: HandoffResult = { ok: false, reason: "invalid_input" };
const ABORTED: HandoffResult = { ok: false, reason: "aborted" };
const UNAVAILABLE: HandoffResult = { ok: false, reason: "unavailable" };
/** Resolves when the coordinator's signal aborts, like a coordinator that stops. */
const untilAborted = (call: RunCall): Promise<HandoffResult> =>
  new Promise<HandoffResult>((resolve) => {
    call.signal?.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });

class CallerResolver {
  readonly calls: Array<{ keys: string[]; signal: AbortSignal }> = [];
  answer: string | undefined | Error | Promise<string | undefined> = PARENT;

  readonly resolve: HandoffCallerResolver = (context) => {
    this.calls.push({ keys: Object.keys(context).sort(), signal: context.signal });
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  };
}

function toolContext(
  options: {
    sessionID?: string;
    omitSessionID?: boolean;
    signal?: AbortSignal;
    omitSignal?: boolean;
    onReadSignal?: () => void;
  } = {},
): ToolContext {
  const context: Record<string, unknown> = {
    agent: "agent_test",
    messageID: "msg_test",
    id: "call_test",
    progress: async () => {},
    tool: {
      call: () => {
        throw new Error("tool.call must not be used");
      },
    },
  };
  if (!options.omitSessionID) context.sessionID = options.sessionID ?? PARENT;
  if (!options.omitSignal) {
    const signal = options.signal ?? new AbortController().signal;
    Object.defineProperty(context, "signal", {
      get: () => {
        options.onReadSignal?.();
        return signal;
      },
      enumerable: true,
    });
  }
  return context as unknown as ToolContext;
}

function callContext(
  signal: AbortSignal = new AbortController().signal,
): {
  signal: AbortSignal;
  error: Rpc.ErrorFactory<(typeof handoffRpc)["methods"]["begin"]>;
  errorCalls: () => number;
} {
  let errorCalls = 0;
  return {
    signal,
    error: (() => {
      errorCalls += 1;
      throw new Error("context.error must not be called");
    }) as never,
    errorCalls: () => errorCalls,
  };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const installs: HandoffInstall[] = [];

async function install(
  host = new FakeHost(),
  coordinator = new FakeCoordinator(),
  resolver: HandoffCallerResolver = new CallerResolver().resolve,
): Promise<{ install: HandoffInstall; host: FakeHost; coordinator: FakeCoordinator }> {
  const installed = await installHandoff(host.context(), coordinator, resolver);
  installs.push(installed);
  return { install: installed, host, coordinator };
}

async function rejection(promise: Promise<unknown>): Promise<HandoffInstallError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HandoffInstallError);
    return error as HandoffInstallError;
  }
  throw new Error("expected installHandoff to reject");
}

afterEach(async () => {
  for (const installed of installs.splice(0)) await installed.dispose();
});

// --- Definition --------------------------------------------------------------

describe("handoffRpc definition", () => {
  const inputs = handoffActions.map(
    (action) => [action, handoffRpc.methods[action].input as z.ZodType] as const,
  );

  test("pins the id, exactly the six actions and no events", () => {
    expect(handoffRpcID).toBe("trophilot-handoff.v1");
    expect(handoffRpc.id).toBe(handoffRpcID);
    expect(Object.keys(handoffRpc.methods)).toEqual([
      "begin",
      "status",
      "verify",
      "commit",
      "confirm",
      "abandon",
    ]);
    expect([...handoffActions]).toEqual(Object.keys(handoffRpc.methods) as HandoffAction[]);
    expect(handoffRpc.events).toEqual({});
    for (const action of handoffActions) {
      const method = handoffRpc.methods[action];
      expect(Object.keys(method)).toEqual(["input", "output"]);
      expect(method.output).toBe(handoffResultSchema);
    }
  });

  test("every method input is the core request without action, strictly", () => {
    for (const [action, input] of inputs) {
      // A caller-supplied action is rejected, even a matching one.
      expect(input.safeParse({ action, operationID: "op_1" }).success).toBe(false);
      expect(input.safeParse({ action: "abandon", operationID: "op_1" }).success).toBe(false);
      // So is any other unknown key.
      expect(input.safeParse({ operationID: "op_1", extra: 1 }).success).toBe(false);
      if (action === "begin") continue;
      // Re-adding the method's own action yields a valid core request.
      const parsed = input.safeParse({ operationID: "op_1" });
      expect(parsed.success).toBe(true);
      expect(
        handoffRequestSchema.safeParse({ action, ...(parsed.data as Record<string, unknown>) }).success,
      ).toBe(true);
    }
    const begin = handoffRpc.methods.begin.input as z.ZodType;
    const beginInput = { operationID: "op_1", childID: "ses_child", model: MODEL };
    const parsed = begin.safeParse(beginInput);
    expect(parsed.success).toBe(true);
    expect(
      handoffRequestSchema.safeParse({ action: "begin", ...(parsed.data as Record<string, unknown>) })
        .success,
    ).toBe(true);
    expect(begin.safeParse({ ...beginInput, pause: true }).success).toBe(true);
    expect(begin.safeParse({ ...beginInput, sessionID: PARENT }).success).toBe(false);
    expect(begin.safeParse({ operationID: "op_1", childID: "ses_child" }).success).toBe(false);
    const status = handoffRpc.methods.status.input as z.ZodType;
    expect(status.safeParse({ operationID: "op_1", childID: "ses_child" }).success).toBe(false);
    expect(status.safeParse({ operationID: " " }).success).toBe(false);
    expect(status.safeParse({}).success).toBe(false);
    expect(status.safeParse(null).success).toBe(false);
  });

  test("round-trips through the portable standard-schema interface", async () => {
    for (const [action] of inputs) {
      const method = handoffRpc.methods[action];
      if (!("~standard" in method.input) || !("~standard" in method.output)) {
        throw new Error("method schemas must be standard schemas");
      }
      const input = await method.input["~standard"].validate({ operationID: "op_1" });
      expect("issues" in input).toBe(action === "begin");
      const output = await method.output["~standard"].validate(UNAUTHORIZED);
      expect("issues" in output).toBe(false);
      const badOutput = await method.output["~standard"].validate({ ok: false, reason: "nope" });
      expect("issues" in badOutput).toBe(true);
    }
  });
});

// --- Install -----------------------------------------------------------------

describe("installHandoff", () => {
  test("installs one explicit tool and the RPC on a minimal context", async () => {
    const { host, install: installed } = await install();
    expect(installed.active).toBe(true);
    expect(host.tool.listCalls).toBe(1);
    expect(host.tool.transformCalls).toBe(1);
    expect(host.tool.addCalls).toBe(1);
    expect(host.tool.hookCalls).toBe(0);
    expect(host.tool.registrations).toHaveLength(1);
    expect(host.rpc.registerCalls).toBe(1);
    expect(host.rpc.registrations[0]?.definition).toBe(handoffRpc);

    const tool = host.toolEntry();
    expect(tool.id).toBe(handoffToolName);
    expect(tool.name).toBe(handoffToolName);
    expect(tool.input).toBe(handoffRequestSchema);
    expect(tool.output).toBe(handoffResultSchema);
    expect(typeof tool.description).toBe("string");
    expect(tool.description.length).toBeGreaterThan(0);
    // Repeating a handoff is not harmless: never marked idempotent, in
    // either the deprecated top-level slot or the codemode options shape.
    const optionsShape = tool.options as
      | { readonly idempotent?: unknown; readonly codemode?: { readonly idempotent?: unknown } }
      | undefined;
    expect(optionsShape?.idempotent).not.toBe(true);
    expect(
      typeof optionsShape?.codemode === "object" && optionsShape.codemode !== null
        ? optionsShape.codemode.idempotent
        : undefined,
    ).not.toBe(true);
    expect(tool.freeform).toBeUndefined();
    expect(Object.keys(host.handlers()).sort()).toEqual([...handoffActions].sort());
  });

  test("rejects unusable arguments before touching the host", async () => {
    const host = new FakeHost();
    const good = host.context();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver().resolve;
    const cases: Array<[string, unknown, unknown, unknown]> = [
      ["ctx", undefined, coordinator, resolver],
      ["ctx", {}, coordinator, resolver],
      ["ctx", { tool: good.tool }, coordinator, resolver],
      ["ctx", { rpc: good.rpc }, coordinator, resolver],
      ["ctx", { tool: {}, rpc: good.rpc }, coordinator, resolver],
      ["ctx", { tool: { transform: good.tool.transform }, rpc: good.rpc }, coordinator, resolver],
      ["ctx", { tool: { list: good.tool.list }, rpc: good.rpc }, coordinator, resolver],
      ["ctx", { tool: good.tool, rpc: {} }, coordinator, resolver],
      ["coordinator", good, undefined, resolver],
      ["coordinator", good, {}, resolver],
      ["coordinator", good, { run: "run" }, resolver],
      ["resolver", good, coordinator, undefined],
      // A static parent is not a per-call binding.
      ["resolver", good, coordinator, PARENT],
    ];
    for (const [label, ctx, c, r] of cases) {
      const error = await rejection(
        installHandoff(
          ctx as HandoffInstallContext,
          c as HandoffCoordinator,
          r as HandoffCallerResolver,
        ),
      );
      expect(error.stage).toBe("arguments");
      expect(error.message).toContain(label);
    }
    expect(host.tool.listCalls).toBe(0);
    expect(host.tool.transformCalls).toBe(0);
    expect(host.rpc.registerCalls).toBe(0);
  });

  test("refuses to overwrite an existing tool of the same name", async () => {
    const host = new FakeHost();
    const existing = existingTool("existing");
    host.tool.entries.set(handoffToolName, existing);
    const error = await rejection(
      installHandoff(host.context(), new FakeCoordinator(), new CallerResolver().resolve),
    );
    expect(error.stage).toBe("tool");
    expect(host.tool.transformCalls).toBe(0);
    expect(host.tool.addCalls).toBe(0);
    expect(host.rpc.registerCalls).toBe(0);
    expect(host.tool.entries.get(handoffToolName)).toBe(existing);
  });

  test("refuses a tool that appears inside the transform editor", async () => {
    const host = new FakeHost();
    host.tool.racingTool = existingTool("racing");
    const error = await rejection(
      installHandoff(host.context(), new FakeCoordinator(), new CallerResolver().resolve),
    );
    expect(error.stage).toBe("tool");
    expect(host.tool.addCalls).toBe(0);
    expect(host.rpc.registerCalls).toBe(0);
    expect(host.tool.registrations).toHaveLength(0);
  });

  test("stops when the tools cannot be listed or the tool cannot be registered", async () => {
    const host = new FakeHost();
    host.tool.failList = new Error("host list failure");
    const listed = await rejection(
      installHandoff(host.context(), new FakeCoordinator(), new CallerResolver().resolve),
    );
    expect(listed.stage).toBe("tool");
    expect(listed.message).not.toContain("host list failure");
    expect(host.tool.transformCalls).toBe(0);
    expect(host.rpc.registerCalls).toBe(0);

    host.tool.failList = null;
    host.tool.failTransform = new Error("host transform failure");
    const transformed = await rejection(
      installHandoff(host.context(), new FakeCoordinator(), new CallerResolver().resolve),
    );
    expect(transformed.stage).toBe("tool");
    expect(host.rpc.registerCalls).toBe(0);
    host.tool.failTransform = null;
    const retry = await install(host);
    expect(retry.install.active).toBe(true);
  });

  test("rolls back the tool when the RPC registration fails", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    host.rpc.failRegister = new Error("rpc register failure");
    const error = await rejection(
      installHandoff(host.context(), coordinator, new CallerResolver().resolve),
    );
    expect(error.stage).toBe("rpc");
    expect(host.tool.transformCalls).toBe(1);
    expect(host.tool.registrations[0]?.disposeCalls).toBe(1);
    expect(host.tool.entries.has(handoffToolName)).toBe(false);
    // A stale callback from the rolled-back registration stays inert.
    const stale = host.tool.lastAdded;
    expect(stale).not.toBeNull();
    expect(await stale!.execute(STATUS, toolContext())).toEqual({ output: UNAVAILABLE });
    expect(coordinator.calls).toHaveLength(0);

    host.rpc.failRegister = null;
    const retry = await install(host);
    expect(retry.install.active).toBe(true);
  });

  test("rejects a second install while one is active, without touching the host", async () => {
    const host = new FakeHost();
    await install(host);
    const error = await rejection(
      installHandoff(host.context(), new FakeCoordinator(), new CallerResolver().resolve),
    );
    expect(error.stage).toBe("install");
    expect(host.tool.transformCalls).toBe(1);
    expect(host.rpc.registerCalls).toBe(1);
    expect(host.tool.registrations).toHaveLength(1);
    expect(host.rpc.registrations).toHaveLength(1);
  });
});

// --- Tool dispatch -----------------------------------------------------------

describe("handoff tool", () => {
  test("derives the owner from the execution context and returns the coordinator result", async () => {
    const controller = new AbortController();
    const { host, coordinator } = await install();
    coordinator.respond = () => READY;
    let reads = 0;
    const context = toolContext({
      signal: controller.signal,
      onReadSignal: () => {
        reads += 1;
      },
    });

    const result = await host.toolEntry().execute(BEGIN, context);

    expect(result).toEqual({ output: READY });
    expect(Object.keys(result)).toEqual(["output"]);
    expect(coordinator.calls).toHaveLength(1);
    const call = coordinator.calls[0]!;
    expect(call.request).toEqual(BEGIN);
    expect(call.ownerID).toBe(PARENT);
    // The coordinator gets a signal of its own that follows the call's.
    expect(call.signal).toBeDefined();
    expect(call.signal).not.toBe(controller.signal);
    expect(call.signal?.aborted).toBe(false);
    expect(reads).toBeGreaterThan(0);
  });

  test.each(handoffActions)("passes %s through with its action", async (action) => {
    const { host, coordinator } = await install();
    coordinator.respond = ({ request }) => ({
      ok: true,
      operationID: request.operationID,
      phase: "abandoned",
    });
    const request = action === "begin" ? BEGIN : { action, operationID: "op_1" };
    const result = await host.toolEntry().execute(request, toolContext());
    expect(result).toEqual({
      output: { ok: true, operationID: "op_1", phase: "abandoned" },
    });
    expect(coordinator.calls[0]?.request).toEqual(request);
    expect(coordinator.calls[0]?.ownerID).toBe(PARENT);
  });

  test("lets no explicit parent, owner or child override the execution context", async () => {
    const { host, coordinator } = await install();
    const execute = host.toolEntry().execute;
    const overrides: unknown[] = [
      { action: "status", operationID: "op_1", sessionID: "ses_other" },
      { action: "status", operationID: "op_1", parentID: "ses_other" },
      { action: "status", operationID: "op_1", ownerID: "ses_other" },
      { ...BEGIN, ownerID: "ses_other" },
      { ...BEGIN, childID: "ses_other", extra: 1 },
      { action: "abandon", operationID: "op_1", childID: "ses_other" },
    ];
    for (const input of overrides) {
      expect(await execute(input, toolContext())).toEqual({ output: INVALID_INPUT });
    }
    expect(coordinator.calls).toHaveLength(0);
  });

  test("rejects malformed requests before the coordinator", async () => {
    const { host, coordinator } = await install();
    const execute = host.toolEntry().execute;
    const malformed: unknown[] = [
      undefined,
      null,
      "begin",
      42,
      [],
      {},
      { action: "pause" },
      { action: "begin", operationID: "op_1", childID: "ses_child" },
      { ...BEGIN, model: { id: "glm-5.4" } },
      { ...BEGIN, pause: "yes" },
      { ...BEGIN, operationID: " " },
      { action: "status" },
      { action: "status", operationID: 1 },
    ];
    for (const input of malformed) {
      expect(await execute(input, toolContext())).toEqual({ output: INVALID_INPUT });
    }
    expect(coordinator.calls).toHaveLength(0);
  });

  test("refuses a call without a usable session or signal", async () => {
    const { host, coordinator } = await install();
    const execute = host.toolEntry().execute;
    expect(await execute(STATUS, toolContext({ omitSessionID: true }))).toEqual({ output: UNAUTHORIZED });
    expect(await execute(STATUS, toolContext({ sessionID: "" }))).toEqual({ output: UNAUTHORIZED });
    expect(await execute(STATUS, toolContext({ sessionID: "  " }))).toEqual({ output: UNAUTHORIZED });
    expect(
      await execute(STATUS, toolContext({ sessionID: 42 as unknown as string })),
    ).toEqual({ output: UNAUTHORIZED });
    expect(await execute(STATUS, toolContext({ omitSignal: true }))).toEqual({ output: UNAVAILABLE });
    expect(
      await execute(STATUS, toolContext({ signal: "stopped" as unknown as AbortSignal })),
    ).toEqual({ output: UNAVAILABLE });
    expect(coordinator.calls).toHaveLength(0);
  });

  test("hides coordinator failures and malformed results", async () => {
    const { host, coordinator } = await install();
    const execute = host.toolEntry().execute;
    coordinator.respond = () => {
      throw new Error("host failure: secret");
    };
    const failed = await execute(STATUS, toolContext());
    expect(failed).toEqual({ output: UNAVAILABLE });
    expect(JSON.stringify(failed)).not.toContain("secret");

    const malformed: unknown[] = [
      undefined,
      "committed",
      { ok: false },
      { ok: "true", operationID: "op_1", phase: "ready" },
      { ok: false, reason: "busy", message: "secret" },
      { ok: true, operationID: "op_1", phase: "ready", log: "secret" },
    ];
    for (const value of malformed) {
      coordinator.respond = () => value as HandoffResult;
      const result = await execute(STATUS, toolContext());
      expect(result).toEqual({ output: UNAVAILABLE });
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    expect(coordinator.calls).toHaveLength(malformed.length + 1);
  });

  test("reads the call signal and never starts an aborted call", async () => {
    const { host, coordinator } = await install();
    const aborted = new AbortController();
    aborted.abort();
    expect(await host.toolEntry().execute(STATUS, toolContext({ signal: aborted.signal }))).toEqual({
      output: ABORTED,
    });
    expect(coordinator.calls).toHaveLength(0);

    coordinator.respond = untilAborted;
    const pending = new AbortController();
    const call = host.toolEntry().execute(STATUS, toolContext({ signal: pending.signal }));
    await tick();
    expect(coordinator.calls[0]?.signal?.aborted).toBe(false);
    pending.abort();
    expect(await call).toEqual({ output: ABORTED });
  });
});

// --- RPC server --------------------------------------------------------------

describe("handoff RPC server", () => {
  const inputs: {
    [A in HandoffAction]: Rpc.Output<(typeof handoffRpc)["methods"][A]["input"]>;
  } = {
    begin: { operationID: "op_1", childID: "ses_child", model: MODEL, pause: true },
    status: { operationID: "op_1" },
    verify: { operationID: "op_1" },
    commit: { operationID: "op_1" },
    confirm: { operationID: "op_1" },
    abandon: { operationID: "op_1" },
  };

  test.each(handoffActions)("%s binds the caller per call from the SDK context only", async (action) => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver();
    await install(host, coordinator, resolver.resolve);
    coordinator.respond = () => READY;
    const context = callContext();

    const output = await host.handlers()[action](inputs[action] as never, context);

    expect(output).toEqual(READY);
    expect(resolver.calls).toHaveLength(1);
    expect(resolver.calls[0]?.keys).toEqual(["signal"]);
    expect(resolver.calls[0]?.signal).toBe(context.signal);
    expect(coordinator.calls).toHaveLength(1);
    expect(coordinator.calls[0]?.request).toEqual({ action, ...inputs[action] } as never);
    expect(coordinator.calls[0]?.ownerID).toBe(PARENT);
    // The coordinator gets a signal of its own that follows the call's.
    expect(coordinator.calls[0]?.signal).not.toBe(context.signal);
    expect(coordinator.calls[0]?.signal?.aborted).toBe(false);
    expect(context.errorCalls()).toBe(0);
  });

  test("resolves the caller again for every call, including asynchronously", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const answers: Array<string | undefined> = ["ses_first", "ses_second", undefined];
    const resolver: HandoffCallerResolver = async () => answers.shift();
    await install(host, coordinator, resolver);

    await host.handlers().status(inputs.status, callContext());
    await host.handlers().verify(inputs.verify, callContext());
    const third = await host.handlers().abandon(inputs.abandon, callContext());

    expect(coordinator.calls.map((call) => call.ownerID)).toEqual(["ses_first", "ses_second"]);
    expect(third).toEqual(UNAUTHORIZED);
  });

  test.each(handoffActions)("%s refuses every action without a trusted caller", async (action) => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver();
    await install(host, coordinator, resolver.resolve);
    const missing: unknown[] = [undefined, null, "", "  ", 42, {}, NaN];
    for (const answer of missing) {
      resolver.answer = answer as string | undefined;
      expect(await host.handlers()[action](inputs[action] as never, callContext())).toEqual(UNAUTHORIZED);
    }
    expect(resolver.calls).toHaveLength(missing.length);
    expect(coordinator.calls).toHaveLength(0);
  });

  test("checks the caller before the input", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver();
    resolver.answer = undefined;
    await install(host, coordinator, resolver.resolve);
    const output = await host.handlers().begin({ action: "begin" } as never, callContext());
    expect(output).toEqual(UNAUTHORIZED);
    expect(resolver.calls).toHaveLength(1);
    expect(coordinator.calls).toHaveLength(0);
  });

  test("reports an unavailable binding when the resolver throws, with no leak", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver();
    resolver.answer = new Error("directory lookup failure: secret");
    await install(host, coordinator, resolver.resolve);
    const output = await host.handlers().status(inputs.status, callContext());
    expect(output).toEqual(UNAVAILABLE);
    expect(JSON.stringify(output)).not.toContain("secret");
    expect(coordinator.calls).toHaveLength(0);
  });

  test.each(handoffActions)("%s rejects an input that is not exactly the method input", async (action) => {
    const { host, coordinator } = await install();
    const malformed: unknown[] = [
      undefined,
      null,
      "op_1",
      42,
      [],
      {},
      { operationID: "op_1", action },
      { operationID: "op_1", action: "abandon" },
      { operationID: "op_1", extra: true },
      { operationID: " " },
      { operationID: 1 },
      { ...inputs[action], sessionID: "ses_other" },
    ];
    for (const input of malformed) {
      expect(await host.handlers()[action](input as never, callContext())).toEqual(INVALID_INPUT);
    }
    expect(coordinator.calls).toHaveLength(0);
  });

  test("refuses a call context without a usable signal", async () => {
    const { host, coordinator } = await install();
    const output = await host.handlers().status(inputs.status, {
      signal: undefined as unknown as AbortSignal,
      error: callContext().error,
    });
    expect(output).toEqual(UNAVAILABLE);
    expect(coordinator.calls).toHaveLength(0);
  });

  test("never uses the context error factory and honours the call signal", async () => {
    const { host, coordinator } = await install();
    const context = callContext();
    const aborted = new AbortController();
    aborted.abort();
    expect(await host.handlers().status(inputs.status, callContext(aborted.signal))).toEqual(ABORTED);
    expect(context.errorCalls()).toBe(0);
    expect(coordinator.calls).toHaveLength(0);

    coordinator.respond = untilAborted;
    const pending = new AbortController();
    const call = host.handlers().commit(inputs.commit, callContext(pending.signal));
    await tick();
    expect(coordinator.calls[0]?.signal?.aborted).toBe(false);
    pending.abort();
    expect(await call).toEqual(ABORTED);
  });

  test("hides coordinator failures and malformed results", async () => {
    const { host, coordinator } = await install();
    coordinator.respond = () => {
      throw new Error("host failure: secret");
    };
    expect(await host.handlers().commit(inputs.commit, callContext())).toEqual(UNAVAILABLE);

    const malformed: unknown[] = [
      undefined,
      "committed",
      { ok: false },
      { ok: false, reason: "busy", message: "secret" },
      { ok: true, operationID: "op_1", phase: "ready", log: "secret" },
    ];
    for (const value of malformed) {
      coordinator.respond = () => value as HandoffResult;
      const output = await host.handlers().commit(inputs.commit, callContext());
      expect(output).toEqual(UNAVAILABLE);
      expect(JSON.stringify(output)).not.toContain("secret");
    }
    expect(coordinator.calls).toHaveLength(malformed.length + 1);
  });
});

// --- Release -----------------------------------------------------------------

describe("release", () => {
  test("disposes both registrations once and is idempotent", async () => {
    const { host, install: installed } = await install();
    expect(installed.active).toBe(true);
    await installed.dispose();
    expect(installed.active).toBe(false);
    expect(host.tool.registrations[0]?.disposeCalls).toBe(1);
    expect(host.rpc.registrations[0]?.disposeCalls).toBe(1);
    expect(host.tool.entries.has(handoffToolName)).toBe(false);
    await installed.dispose();
    expect(host.tool.registrations[0]?.disposeCalls).toBe(1);
    expect(host.rpc.registrations[0]?.disposeCalls).toBe(1);
    const next = await install(host);
    expect(next.install.active).toBe(true);
  });

  test("keeps releasing when a host dispose fails", async () => {
    const host = new FakeHost();
    const { install: installed } = await install(host);
    const rpc = host.rpc.registrations[0]!;
    const tool = host.tool.registrations[0]!;
    rpc.fail = true;
    tool.fail = true;
    await installed.dispose();
    expect(installed.active).toBe(false);
    expect(rpc.disposeCalls).toBe(1);
    expect(tool.disposeCalls).toBe(1);
    rpc.fail = false;
    tool.fail = false;
    const next = await install(host);
    expect(next.install.active).toBe(true);
  });

  test("old callbacks never reach the coordinator or the resolver", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver();
    const { install: installed } = await install(host, coordinator, resolver.resolve);
    const execute = host.toolEntry().execute;
    const handlers = host.handlers();
    await installed.dispose();

    expect(await execute(BEGIN, toolContext())).toEqual({ output: UNAVAILABLE });
    for (const action of handoffActions) {
      expect(await handlers[action]({ operationID: "op_1" } as never, callContext())).toEqual(UNAVAILABLE);
    }
    expect(coordinator.calls).toHaveLength(0);
    expect(resolver.calls).toHaveLength(0);
  });

  test("a caller bound after release is not handed to the coordinator", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    const resolver = new CallerResolver();
    let bound!: (caller: string | undefined) => void;
    resolver.answer = new Promise<string | undefined>((resolve) => {
      bound = resolve;
    });
    const { install: installed } = await install(host, coordinator, resolver.resolve);

    const call = host.handlers().status({ operationID: "op_1" }, callContext());
    await tick();
    expect(resolver.calls).toHaveLength(1);
    await installed.dispose();
    bound(PARENT);

    expect(await call).toEqual(UNAVAILABLE);
    expect(coordinator.calls).toHaveLength(0);
  });

  test.each(["tool", "rpc"] as const)("aborts an in-flight %s call", async (entry) => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    coordinator.respond = untilAborted;
    const { install: installed } = await install(host, coordinator);
    const call =
      entry === "tool"
        ? host.toolEntry().execute(STATUS, toolContext())
        : host.handlers().status({ operationID: "op_1" }, callContext());
    await tick();
    expect(coordinator.calls).toHaveLength(1);
    expect(coordinator.calls[0]?.signal?.aborted).toBe(false);

    await installed.dispose();

    expect(coordinator.calls[0]?.signal?.aborted).toBe(true);
    expect(await call).toEqual(entry === "tool" ? { output: ABORTED } : ABORTED);
  });
});
