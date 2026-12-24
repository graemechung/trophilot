import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import { z } from "zod";

/**
 * Host-facing operations: session reading, explicit model switching with
 * readback, and a cleanable, non-stacking prompt observer.
 *
 * Scheduling policy lives elsewhere. Nothing here writes except an explicit
 * `switchModelExplicit` call, and a switch only counts as successful after a
 * `session.get` readback matches the requested session, provider, model and
 * any specified variant. A per-request override never counts as a switch.
 * The surface (`session.get`, `session.switchModel`, `session.hook`) was
 * verified against `@opencode/plugin` 2.6.6 `dist/promise/session.d.ts`.
 */

export type HostContext = Plugin.Context;
export type SessionDomain = Plugin.Context["session"];
export type SessionReader = Pick<SessionDomain, "get">;
export type SessionModelSwitcher = Pick<SessionDomain, "switchModel">;
export type SessionPromptRegistrar = Pick<SessionDomain, "hook">;
export type SessionInfo = Awaited<ReturnType<SessionDomain["get"]>>;
export type { Registration, SessionPrompt };

const nonBlank = (message: string) =>
  z.string().refine((value) => value.trim().length > 0, message);

export const sessionIDSchema = nonBlank("sessionID must be a non-empty string");

export const modelRefSchema = z.strictObject({
  id: nonBlank("model.id must be a non-empty string"),
  providerID: nonBlank("model.providerID must be a non-empty string"),
  variant: nonBlank("model.variant must be a non-empty string").optional(),
});

export type ModelRefInput = z.infer<typeof modelRefSchema>;

export type HostFailureReason =
  | "invalid_input"
  | "aborted"
  | "unavailable"
  | "switch_failed"
  | "readback_failed"
  | "mismatch";

export interface HostFailure {
  readonly ok: false;
  readonly reason: HostFailureReason;
  readonly message: string;
  readonly cause?: unknown;
  readonly stage?: "switch" | "readback";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function invalidInput(message: string, cause?: unknown): HostFailure {
  return cause === undefined
    ? { ok: false, reason: "invalid_input", message }
    : { ok: false, reason: "invalid_input", message, cause };
}

function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid input";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

export type ReadSessionResult =
  | { readonly ok: true; readonly session: SessionInfo }
  | (HostFailure & { readonly session?: SessionInfo });

/** Reads one session. Never writes. Rejects a receipt for a different session. */
export async function readSession(
  reader: SessionReader,
  sessionID: string,
  options?: { readonly signal?: AbortSignal },
): Promise<ReadSessionResult> {
  const parsed = sessionIDSchema.safeParse(sessionID);
  if (!parsed.success) {
    return invalidInput(describeIssues(parsed.error), parsed.error);
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    return { ok: false, reason: "aborted", message: "session read aborted before it started" };
  }
  let session: SessionInfo;
  try {
    session = await reader.get({ sessionID: parsed.data }, { signal });
  } catch (error) {
    if (isAbortFailure(error, signal)) {
      return { ok: false, reason: "aborted", message: errorMessage(error), cause: error };
    }
    return { ok: false, reason: "unavailable", message: errorMessage(error), cause: error };
  }
  // The host may ignore the signal and return normally after cancellation;
  // such a late receipt must not count as a successful read.
  if (signal?.aborted) {
    return {
      ok: false,
      reason: "aborted",
      message: "session read aborted before it returned",
    };
  }
  if (!session || session.id !== parsed.data) {
    return {
      ok: false,
      reason: "mismatch",
      message: `session read returned a different session than requested (${parsed.data})`,
      ...(session ? { session } : {}),
    };
  }
  return { ok: true, session };
}

export interface SwitchModelExplicitRequest {
  readonly sessionID: string;
  readonly model: ModelRefInput;
  readonly signal?: AbortSignal;
}

export interface SwitchRequestEcho {
  readonly sessionID: string;
  readonly model: ModelRefInput;
}

export type SwitchModelResult =
  | {
      readonly ok: true;
      readonly session: SessionInfo;
      readonly requested: SwitchRequestEcho;
    }
  | (HostFailure & {
      readonly requested: SwitchRequestEcho;
      readonly session?: SessionInfo;
    });

/**
 * Explicitly switches a session's model, then reads the session back.
 * `switchModel` returns void, so success requires the readback to match the
 * session, provider and model, plus the variant when one was specified.
 * When no variant is specified, a variant reported by the host for that
 * model does not by itself count as a mismatch.
 */
export async function switchModelExplicit(
  host: SessionReader & SessionModelSwitcher,
  request: SwitchModelExplicitRequest,
): Promise<SwitchModelResult> {
  const requested: SwitchRequestEcho = {
    sessionID: request.sessionID,
    model: request.model,
  };

  const parsedSession = sessionIDSchema.safeParse(request.sessionID);
  if (!parsedSession.success) {
    return { ...invalidInput(describeIssues(parsedSession.error), parsedSession.error), requested };
  }
  const parsedModel = modelRefSchema.safeParse(request.model);
  if (!parsedModel.success) {
    return { ...invalidInput(describeIssues(parsedModel.error), parsedModel.error), requested };
  }

  const { signal } = request;
  if (signal?.aborted) {
    return {
      ok: false,
      reason: "aborted",
      stage: "switch",
      message: "model switch aborted before it started",
      requested,
    };
  }

  const model: ModelRefInput =
    parsedModel.data.variant === undefined
      ? { id: parsedModel.data.id, providerID: parsedModel.data.providerID }
      : {
          id: parsedModel.data.id,
          providerID: parsedModel.data.providerID,
          variant: parsedModel.data.variant,
        };

  try {
    await host.switchModel({ sessionID: parsedSession.data, model }, { signal });
  } catch (error) {
    if (isAbortFailure(error, signal)) {
      return {
        ok: false,
        reason: "aborted",
        stage: "switch",
        message: errorMessage(error),
        cause: error,
        requested,
      };
    }
    return {
      ok: false,
      reason: "switch_failed",
      stage: "switch",
      message: errorMessage(error),
      cause: error,
      requested,
    };
  }

  // The host may ignore the signal and return normally after cancellation.
  // The write may already have taken effect: report aborted without
  // claiming it was undone, and do not read back or retry the switch.
  if (signal?.aborted) {
    return {
      ok: false,
      reason: "aborted",
      stage: "switch",
      message: "model switch aborted before it returned",
      requested,
    };
  }

  const readback = await readSession(host, parsedSession.data, { signal });
  if (!readback.ok) {
    return {
      ...readback,
      reason:
        readback.reason === "unavailable" ? "readback_failed" : readback.reason,
      stage: "readback",
      requested,
    };
  }

  const actual = readback.session.model;
  const mismatches: Array<string> = [];
  if (!actual) {
    mismatches.push("readback session has no model");
  } else {
    if (actual.providerID !== model.providerID) {
      mismatches.push(
        `providerID ${actual.providerID} does not match requested ${model.providerID}`,
      );
    }
    if (actual.id !== model.id) {
      mismatches.push(`model id ${actual.id} does not match requested ${model.id}`);
    }
    if (model.variant !== undefined && actual.variant !== model.variant) {
      mismatches.push(
        `variant ${actual.variant ?? "(none)"} does not match requested ${model.variant}`,
      );
    }
  }
  if (mismatches.length > 0) {
    return {
      ok: false,
      reason: "mismatch",
      stage: "readback",
      message: mismatches.join("; "),
      session: readback.session,
      requested,
    };
  }

  return { ok: true, session: readback.session, requested };
}

export type PromptObserver = (
  input: SessionPrompt,
) => Promise<void> | void;

export interface PromptLifecycle {
  /** Whether a prompt registration is currently active. */
  readonly active: boolean;
  /** Number of prompt invocations observed since this lifecycle was created. */
  readonly invocations: number;
  /**
   * Registers the observer once. Concurrent and repeated calls while active
   * do not stack registrations. Resolves false when registration fails; the
   * original prompt is unaffected and a later call may retry.
   */
  attach(): Promise<boolean>;
  /** Releases the registration. Idempotent, including while attaching. */
  dispose(): Promise<void>;
}

/**
 * Observational prompt lifecycle with no business side effects: the callback
 * never mutates the prompt, observer errors are contained, registration
 * failure is reported as `false` instead of thrown, and disposal allows a
 * later re-attach (reload) with exactly one active registration.
 */
export function createPromptLifecycle(
  registrar: SessionPromptRegistrar,
  observer?: PromptObserver,
): PromptLifecycle {
  let registration: Registration | null = null;
  let attaching: Promise<boolean> | null = null;
  let generation = 0;
  let invocations = 0;

  const callback = async (input: SessionPrompt): Promise<void> => {
    invocations += 1;
    if (!observer) return;
    try {
      await observer(input);
    } catch {
      // Observation only: a failing observer must not stop the original prompt.
    }
  };

  return {
    get active() {
      return registration !== null;
    },
    get invocations() {
      return invocations;
    },
    attach() {
      if (registration) return Promise.resolve(true);
      if (attaching) return attaching;

      const attemptGeneration = generation;
      let hookPromise: Promise<Registration>;
      try {
        hookPromise = registrar.hook("prompt", callback);
      } catch {
        return Promise.resolve(false);
      }

      const attempt: Promise<boolean> = hookPromise
        .then(async (registered): Promise<boolean> => {
          if (attemptGeneration !== generation) {
            try {
              await registered.dispose();
            } catch {
              // Cleanup is best-effort; disposal already won the race.
            }
            return false;
          }
          registration = registered;
          return true;
        })
        .catch(() => false)
        .finally(() => {
          if (attaching === attempt) attaching = null;
        });
      attaching = attempt;
      return attempt;
    },
    async dispose() {
      generation += 1;
      attaching = null;
      const registered = registration;
      registration = null;
      if (!registered) return;
      try {
        await registered.dispose();
      } catch {
        // Cleanup must stay idempotent and never break the host prompt flow.
      }
    },
  };
}
