import type { Plugin, Rpc } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import type {
  Info as ToolInfo,
  ToolContext,
} from "@opencode/plugin/promise/tool";
import type { z } from "zod";
import {
  handoffRequestSchema,
  handoffResultSchema,
  type HandoffCoordinator,
  type HandoffFailure,
  type HandoffRequest,
  type HandoffResult,
} from "./core";

/**
 * Binding layer for explicit session handoff: one tool and one RPC endpoint
 * (`trophilot-handoff.v1`) in front of a shared coordinator. Nothing is
 * registered until `installHandoff` is called explicitly, and releasing the
 * returned handle aborts in-flight calls and makes the old callbacks inert.
 *
 * Caller identity never comes from a request payload. The tool derives the
 * owner from its execution context (`sessionID`); RPC calls are bound per
 * call by a trusted resolver that receives only the SDK call context's
 * `signal`. That resolver must bind each call to its own caller: naming one
 * shared parent session statically is forbidden. The `signal` itself proves
 * no identity: a real host still needs a trusted caller source and an
 * independent observation port. A missing or unusable identity rejects every
 * action, including read-only `status`. Tool hooks (`codemode`, optional
 * `info`) are never registered here and would only be observations, never
 * execution proof.
 *
 * Every rejection is a concise core result (`invalid_input`, `unauthorized`,
 * `aborted` or `unavailable`); raw host errors, messages and logs are never
 * returned to callers. Installation neither discovers local services nor
 * reads credentials. The RPC has no events, registering its namespace does
 * not override other plugins, and no compatibility with older clients is
 * promised.
 */

export const handoffRpcID = "trophilot-handoff.v1";
export const handoffToolName = "trophilot_handoff";
export const handoffActions = [
  "begin",
  "status",
  "verify",
  "commit",
  "confirm",
  "abandon",
] as const;
export type HandoffAction = (typeof handoffActions)[number];

/** The only context a caller resolver may see: the SDK signal, nothing else. */
export interface HandoffCallerContext {
  readonly signal: AbortSignal;
}

/**
 * Trusted per-call caller binding for RPC. It is invoked on every call with
 * only the SDK context; the method input is never passed to it. Returning
 * `undefined` (or any non-string/blank value at runtime) rejects the call as
 * `unauthorized`.
 */
export type HandoffCallerResolver = (
  context: HandoffCallerContext,
) => string | undefined | Promise<string | undefined>;

/** Minimal plugin context needed to install: tool registry plus RPC register. */
export interface HandoffInstallContext {
  readonly tool: Pick<Plugin.Context["tool"], "transform" | "list">;
  readonly rpc: Pick<Plugin.Context["rpc"], "register">;
}

export interface HandoffInstall {
  /** True from successful installation until `dispose()` is called. */
  readonly active: boolean;
  /**
   * Idempotent release: aborts in-flight calls first, then disposes both
   * host registrations. Host dispose failures are tolerated. Releasing only
   * requests cancellation: a request already delivered cannot be revoked,
   * and old callbacks can no longer write.
   */
  dispose(): Promise<void>;
}

export type HandoffInstallStage = "arguments" | "install" | "tool" | "rpc";

/** Installation failures. The message never contains raw host error text. */
export class HandoffInstallError extends Error {
  readonly stage: HandoffInstallStage;

  constructor(stage: HandoffInstallStage, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HandoffInstallError";
    this.stage = stage;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// --- RPC definition ----------------------------------------------------------
// Each method input is the corresponding core request member without
// `action`, derived from the core schema so the two cannot drift. The
// derived `strictObject` omits stay strict: a caller-supplied `action` or
// any other unknown key is rejected.

function discriminatorAccepts(member: unknown, action: string): boolean {
  try {
    if (!isRecordLike(member)) return false;
    const shape = (member as { readonly shape?: unknown }).shape;
    if (!isRecordLike(shape)) return false;
    const schema = (shape as Record<string, unknown>).action;
    if (!isRecordLike(schema)) return false;
    const safeParse = (schema as { readonly safeParse?: unknown }).safeParse;
    if (typeof safeParse !== "function") return false;
    const parsed = (safeParse as (value: unknown) => { readonly success?: unknown }).call(
      schema,
      action,
    );
    return parsed?.success === true;
  } catch {
    return false;
  }
}

const [beginRequestSchema, otherRequestSchema] = handoffRequestSchema.options;
if (
  handoffRequestSchema.options.length !== 2 ||
  !discriminatorAccepts(beginRequestSchema, "begin") ||
  discriminatorAccepts(beginRequestSchema, "status") ||
  !discriminatorAccepts(otherRequestSchema, "status") ||
  discriminatorAccepts(otherRequestSchema, "begin")
) {
  throw new Error("handoff request schema must have exactly a begin member and a non-begin member");
}

const beginInputSchema = beginRequestSchema.omit({ action: true });
const otherInputSchema = otherRequestSchema.omit({ action: true });

const rpcInputSchemas: Record<HandoffAction, z.ZodType> = {
  begin: beginInputSchema,
  status: otherInputSchema,
  verify: otherInputSchema,
  commit: otherInputSchema,
  confirm: otherInputSchema,
  abandon: otherInputSchema,
};

export const handoffRpc = {
  id: handoffRpcID,
  methods: {
    begin: { input: beginInputSchema, output: handoffResultSchema },
    status: { input: otherInputSchema, output: handoffResultSchema },
    verify: { input: otherInputSchema, output: handoffResultSchema },
    commit: { input: otherInputSchema, output: handoffResultSchema },
    confirm: { input: otherInputSchema, output: handoffResultSchema },
    abandon: { input: otherInputSchema, output: handoffResultSchema },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition;

// --- Small runtime guards ----------------------------------------------------

function isRecordLike(value: unknown): boolean {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function readProperty(value: unknown, key: string): unknown {
  return (value as Record<string, unknown>)[key];
}

function isUsableSignal(value: unknown): value is AbortSignal {
  try {
    if (!isRecordLike(value)) return false;
    const signal = value as {
      readonly aborted?: unknown;
      readonly addEventListener?: unknown;
      readonly removeEventListener?: unknown;
    };
    return (
      typeof signal.aborted === "boolean" &&
      typeof signal.addEventListener === "function" &&
      typeof signal.removeEventListener === "function"
    );
  } catch {
    return false;
  }
}

/** Returns the value unchanged when it is a non-blank string, else undefined. */
function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function failure(reason: HandoffFailure): HandoffResult {
  return { ok: false, reason };
}

async function disposeBestEffort(registration: Registration | undefined): Promise<void> {
  if (!registration) return;
  try {
    await registration.dispose();
  } catch {
    // Release continues regardless of a failing host dispose.
  }
}

function hasDispose(value: unknown): value is Registration {
  try {
    return isRecordLike(value) && typeof readProperty(value, "dispose") === "function";
  } catch {
    return false;
  }
}

// --- Install -----------------------------------------------------------------

interface InstallState {
  active: boolean;
  readonly release: AbortController;
  toolRegistration: Registration | undefined;
  rpcRegistration: Registration | undefined;
  disposePromise: Promise<void> | undefined;
}

/** At most one active install per module; set synchronously before any await. */
let activeState: InstallState | null = null;

interface ValidatedArguments {
  readonly ctx: HandoffInstallContext;
  readonly coordinator: HandoffCoordinator;
  readonly resolveCaller: HandoffCallerResolver;
}

function validateArguments(
  ctx: unknown,
  coordinator: unknown,
  resolveCaller: unknown,
): ValidatedArguments {
  let tool: unknown;
  let rpc: unknown;
  try {
    if (!isRecordLike(ctx)) throw new Error("ctx is not an object");
    tool = readProperty(ctx, "tool");
    rpc = readProperty(ctx, "rpc");
    if (
      !isRecordLike(tool) ||
      typeof readProperty(tool, "transform") !== "function" ||
      typeof readProperty(tool, "list") !== "function" ||
      !isRecordLike(rpc) ||
      typeof readProperty(rpc, "register") !== "function"
    ) {
      throw new Error("ctx lacks usable tool/rpc members");
    }
  } catch {
    throw new HandoffInstallError(
      "arguments",
      "installHandoff requires a ctx with tool.transform, tool.list and rpc.register",
    );
  }
  try {
    if (!isRecordLike(coordinator) || typeof readProperty(coordinator, "run") !== "function") {
      throw new Error("coordinator.run is not a function");
    }
  } catch {
    throw new HandoffInstallError(
      "arguments",
      "installHandoff requires a coordinator with a run method",
    );
  }
  if (typeof resolveCaller !== "function") {
    throw new HandoffInstallError(
      "arguments",
      "installHandoff requires a resolver function for per-call caller binding",
    );
  }
  return {
    ctx: ctx as HandoffInstallContext,
    coordinator: coordinator as HandoffCoordinator,
    resolveCaller: resolveCaller as HandoffCallerResolver,
  };
}

/**
 * Explicitly installs the handoff tool and RPC endpoint on a minimal plugin
 * context, sharing one coordinator. Rejects with `HandoffInstallError`
 * (stage `arguments` | `install` | `tool` | `rpc`) without leaving a partial
 * installation behind: an existing same-named tool is never overwritten, and
 * when RPC registration fails the tool registration is disposed again.
 */
export async function installHandoff(
  ctx: HandoffInstallContext,
  coordinator: HandoffCoordinator,
  resolveCaller: HandoffCallerResolver,
): Promise<HandoffInstall> {
  const args = validateArguments(ctx, coordinator, resolveCaller);

  if (activeState !== null) {
    throw new HandoffInstallError(
      "install",
      "installHandoff: a handoff installation is already active in this module",
    );
  }
  const state: InstallState = {
    active: false,
    release: new AbortController(),
    toolRegistration: undefined,
    rpcRegistration: undefined,
    disposePromise: undefined,
  };
  activeState = state;
  const abandonInstall = (): void => {
    state.active = false;
    state.release.abort();
    if (activeState === state) activeState = null;
  };

  // Shared dispatch for the tool and every RPC method. Identity is checked
  // before input, and the coordinator only ever sees a composed signal.
  const dispatch = async (
    parseRequest: () => HandoffRequest | undefined,
    ownerID: string,
    callSignal: AbortSignal,
  ): Promise<HandoffResult> => {
    let request: HandoffRequest | undefined;
    try {
      request = parseRequest();
    } catch {
      request = undefined;
    }
    if (request === undefined) return failure("invalid_input");

    const composed = new AbortController();
    const onAbort = (): void => {
      composed.abort();
    };
    try {
      if (callSignal.aborted || state.release.signal.aborted) {
        return failure("aborted");
      }
      callSignal.addEventListener("abort", onAbort, { once: true });
      state.release.signal.addEventListener("abort", onAbort, { once: true });
      if (callSignal.aborted || state.release.signal.aborted) {
        return failure("aborted");
      }
      const rawResult: unknown = await args.coordinator.run(request, ownerID, composed.signal);
      let parsed: { readonly success: boolean; readonly data?: HandoffResult };
      try {
        parsed = handoffResultSchema.safeParse(rawResult);
      } catch {
        return failure("unavailable");
      }
      return parsed.success && parsed.data !== undefined ? parsed.data : failure("unavailable");
    } catch {
      return failure("unavailable");
    } finally {
      try {
        callSignal.removeEventListener("abort", onAbort);
      } catch {
        // Best-effort listener cleanup only.
      }
      try {
        state.release.signal.removeEventListener("abort", onAbort);
      } catch {
        // Best-effort listener cleanup only.
      }
    }
  };

  const readCallSignal = (context: unknown): AbortSignal | undefined => {
    try {
      if (!isRecordLike(context)) return undefined;
      const signal: unknown = readProperty(context, "signal");
      return isUsableSignal(signal) ? signal : undefined;
    } catch {
      return undefined;
    }
  };

  const runTool = async (rawInput: unknown, context: unknown): Promise<HandoffResult> => {
    try {
      if (!state.active) return failure("unavailable");
      const callSignal = readCallSignal(context);
      if (callSignal === undefined) return failure("unavailable");
      let sessionID: unknown;
      try {
        sessionID = isRecordLike(context) ? readProperty(context, "sessionID") : undefined;
      } catch {
        return failure("unauthorized");
      }
      const ownerID = nonBlankString(sessionID);
      if (ownerID === undefined) return failure("unauthorized");
      return await dispatch(
        () => {
          const parsed = handoffRequestSchema.safeParse(rawInput);
          return parsed.success ? parsed.data : undefined;
        },
        ownerID,
        callSignal,
      );
    } catch {
      return failure("unavailable");
    }
  };

  const runRpc = async (
    action: HandoffAction,
    rawInput: unknown,
    context: unknown,
  ): Promise<HandoffResult> => {
    try {
      if (!state.active) return failure("unavailable");
      const callSignal = readCallSignal(context);
      if (callSignal === undefined) return failure("unavailable");
      let resolved: unknown;
      try {
        resolved = await args.resolveCaller({ signal: callSignal });
      } catch {
        return failure("unavailable");
      }
      if (!state.active) return failure("unavailable");
      const ownerID = nonBlankString(resolved);
      if (ownerID === undefined) return failure("unauthorized");
      return await dispatch(
        () => {
          const parsed = rpcInputSchemas[action].safeParse(rawInput);
          if (!parsed.success || !isRecordLike(parsed.data)) return undefined;
          const request = handoffRequestSchema.safeParse({
            action,
            ...(parsed.data as Record<string, unknown>),
          });
          return request.success ? request.data : undefined;
        },
        ownerID,
        callSignal,
      );
    } catch {
      return failure("unavailable");
    }
  };

  const tool: ToolInfo<typeof handoffRequestSchema, typeof handoffResultSchema> = {
    name: handoffToolName,
    description:
      "Explicit session handoff: begin, inspect, verify, commit, confirm or abandon a model switch for a child session.",
    input: handoffRequestSchema,
    output: handoffResultSchema,
    execute: async (input: unknown, context: ToolContext) => ({
      output: await runTool(input, context),
    }),
  };

  const bind = (action: HandoffAction) => {
    return async (input: unknown, context: HandoffCallerContext): Promise<HandoffResult> =>
      runRpc(action, input, context);
  };

  const handlers: RpcHandlers<typeof handoffRpc> = {
    begin: bind("begin"),
    status: bind("status"),
    verify: bind("verify"),
    commit: bind("commit"),
    confirm: bind("confirm"),
    abandon: bind("abandon"),
  };

  // Never overwrite an existing tool: check the live registry first, then
  // re-check inside the transform editor (a concurrent registrant may have
  // appeared in between).
  let listed: unknown;
  try {
    listed = await args.ctx.tool.list();
  } catch (cause) {
    abandonInstall();
    throw new HandoffInstallError("tool", "installHandoff could not list existing tools", {
      cause,
    });
  }
  if (!Array.isArray(listed)) {
    abandonInstall();
    throw new HandoffInstallError("tool", "installHandoff could not list existing tools");
  }
  for (const entry of listed as readonly unknown[]) {
    let taken = false;
    try {
      taken =
        isRecordLike(entry) &&
        (readProperty(entry, "name") === handoffToolName ||
          readProperty(entry, "id") === handoffToolName);
    } catch (cause) {
      abandonInstall();
      throw new HandoffInstallError("tool", "installHandoff could not list existing tools", {
        cause,
      });
    }
    if (taken) {
      abandonInstall();
      throw new HandoffInstallError(
        "tool",
        `installHandoff: tool ${handoffToolName} is already registered`,
      );
    }
  }

  let toolRegistration: Registration;
  try {
    toolRegistration = await args.ctx.tool.transform((editor) => {
      let existing: unknown;
      try {
        existing = editor.get(handoffToolName);
      } catch (cause) {
        throw new HandoffInstallError("tool", "installHandoff could not register the handoff tool", {
          cause,
        });
      }
      if (existing !== undefined) {
        throw new HandoffInstallError(
          "tool",
          `installHandoff: tool ${handoffToolName} is already registered`,
        );
      }
      editor.add(tool);
    });
  } catch (error) {
    abandonInstall();
    if (error instanceof HandoffInstallError) throw error;
    throw new HandoffInstallError("tool", "installHandoff could not register the handoff tool", {
      cause: error,
    });
  }
  if (!hasDispose(toolRegistration)) {
    abandonInstall();
    throw new HandoffInstallError("tool", "installHandoff could not register the handoff tool");
  }
  state.toolRegistration = toolRegistration;

  let rpcRegistration: Registration;
  try {
    rpcRegistration = await args.ctx.rpc.register(handoffRpc, handlers);
    if (!hasDispose(rpcRegistration)) {
      throw new Error("rpc registration has no dispose");
    }
  } catch (cause) {
    // Roll back: the tool registration must not outlive a failed RPC install.
    abandonInstall();
    await disposeBestEffort(toolRegistration);
    state.toolRegistration = undefined;
    throw new HandoffInstallError("rpc", "installHandoff could not register the handoff RPC", {
      cause,
    });
  }
  state.rpcRegistration = rpcRegistration;
  state.active = true;

  const handle: HandoffInstall = {
    get active(): boolean {
      return state.active;
    },
    dispose(): Promise<void> {
      if (state.disposePromise === undefined) {
        state.disposePromise = (async (): Promise<void> => {
          state.active = false;
          if (activeState === state) activeState = null;
          // Abort first: in-flight calls stop even if a host dispose hangs.
          state.release.abort();
          await Promise.allSettled([
            disposeBestEffort(state.rpcRegistration),
            disposeBestEffort(state.toolRegistration),
          ]);
        })();
      }
      return state.disposePromise;
    },
  };
  return handle;
}
