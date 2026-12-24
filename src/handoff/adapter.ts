import { z } from "zod";
import { modelRefSchema, sessionIDSchema, type ModelRefInput, type SessionDomain } from "../host";
import type {
  HandoffEvidence,
  HandoffExecution,
  HandoffHost,
  HandoffMessage,
  HandoffReceipt,
  HandoffSwitch,
  HandoffSwitchPort,
} from "./core";

/**
 * Narrow SDK host adapter for explicit session handoff.
 *
 * Session reads, ordinary model switches and fixed-ID synthetic notices use the
 * published plugin session domain. Active, inbox, receipt and execution are
 * not part of that domain: a trusted narrow observation port supplies them,
 * and a missing or failing capability reads as unknown (`undefined`), never
 * as a fact. The SDK switch has no attempt ID or receipt. Correlation
 * requires a separate trusted pair; neither method falls back to the SDK.
 *
 * The adapter never reads back after a switch (the coordinator owns that),
 * never retries a write and never interrupts. It throws `HandoffHostError`
 * with fixed text only; raw host errors stay in `cause`. The host gives no
 * atomicity between a boundary check and a later switch or send; the
 * coordinator's journal version check protects its write-ahead record only
 * and does not lock host calls.
 */

export type HandoffSessionPort = Pick<SessionDomain, "get" | "switchModel" | "synthetic">;
export type HandoffSessionRecord = Awaited<ReturnType<HandoffSessionPort["get"]>>;
export type HandoffSyntheticRecord = Awaited<ReturnType<HandoffSessionPort["synthetic"]>>;

/** Trusted readers for what the plugin session domain does not expose. */
export interface HandoffObservationPort {
  /** True while the child is running model work. */
  active?(childID: string, signal?: AbortSignal): Promise<boolean | undefined>;
  /** True while the child has pending input. */
  inbox?(childID: string, signal?: AbortSignal): Promise<boolean | undefined>;
  /** Durable enqueue receipt for one fixed notice ID. */
  receipt?(input: HandoffMessage, signal?: AbortSignal): Promise<HandoffReceipt | undefined>;
  /**
   * Assistant execution strictly after the recorded boundary. It counts as
   * proof only when correlated to this child, this operation and the target
   * model including variant (for a resume, also the resume message ID);
   * history from before the handoff never counts. `undefined` means no proof
   * could be established, never that no execution happened.
   */
  execution?(input: HandoffExecution, signal?: AbortSignal): Promise<HandoffEvidence | undefined>;
}

export type HandoffHostErrorCode =
  | "invalid_input"
  | "aborted"
  | "unavailable"
  | "mismatch"
  | "unsafe"
  | "switch_failed"
  | "send_failed";

export class HandoffHostError extends Error {
  readonly code: HandoffHostErrorCode;
  /** The request may have reached the host. Its outcome is unknown and nothing is undone. */
  readonly dispatched: boolean;

  constructor(
    code: HandoffHostErrorCode,
    message: string,
    options?: { readonly dispatched?: boolean; readonly cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HandoffHostError";
    this.code = code;
    this.dispatched = options?.dispatched === true;
  }
}

/** Fixed notice texts. Callers never supply message content. */
export const handoffNoticeText = {
  pause: {
    text: "Trophilot session handoff: pause requested. Finish the current step and stop at the next safe boundary. Do not start new work or reply with results; wait for the handoff resume notice.",
    description: "Trophilot handoff pause",
  },
  resume: {
    text: "Trophilot session handoff: resume. Continue the task from where you paused, under the session's current model. The pause notice is superseded.",
    description: "Trophilot handoff resume",
  },
} as const;

const messageSchema = z.strictObject({
  childID: sessionIDSchema,
  operationID: sessionIDSchema,
  messageID: sessionIDSchema,
  kind: z.enum(["pause", "resume"]),
});

const switchSchema = z.strictObject({
  attemptID: sessionIDSchema.max(256),
  operationID: sessionIDSchema,
  childID: sessionIDSchema,
  model: modelRefSchema,
});

const present = <T>(value: T | null | undefined): value is T => value !== null && value !== undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  try {
    return isRecord(error) && error.name === "AbortError";
  } catch {
    return false;
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HandoffHostError("invalid_input", message);
  return parsed.data;
}

function parseID(childID: string, message: string): string {
  return parse(sessionIDSchema, childID, message);
}

function parseModel(model: ModelRefInput, message: string): ModelRefInput {
  const parsed = parse(modelRefSchema, model, message);
  return parsed.variant === undefined
    ? { id: parsed.id, providerID: parsed.providerID }
    : { id: parsed.id, providerID: parsed.providerID, variant: parsed.variant };
}

function notice(message: HandoffMessage): Parameters<HandoffSessionPort["synthetic"]>[0] {
  const pause = message.kind === "pause";
  return {
    sessionID: message.childID,
    id: message.messageID,
    text: handoffNoticeText[message.kind].text,
    description: handoffNoticeText[message.kind].description,
    metadata: { trophilot: { handoff: { kind: message.kind, operationID: message.operationID } } },
    // A pause only coordinates: it steers a busy child and never wakes an idle one.
    delivery: pause ? "steer" : "queue",
    resume: !pause,
  };
}

/** Reduces a host session to the narrow record, rejecting anything unsafe. */
function narrowSession(childID: string, record: unknown): Awaited<ReturnType<HandoffHost["get"]>> {
  if (!isRecord(record) || record.id !== childID) {
    throw new HandoffHostError(
      "mismatch",
      "session read returned a different session than requested",
    );
  }
  const unsafe = () => new HandoffHostError("unsafe", "session state is not safe for handoff");
  // Pending revert state means the session is not on the history it reports.
  if (present(record.revert)) throw unsafe();
  // An archived child must not be resumed, even if otherwise idle.
  if (present(record.time) && (!isRecord(record.time) || present(record.time.archived))) throw unsafe();
  const parentID = record.parentID;
  if (present(parentID) && !sessionIDSchema.safeParse(parentID).success) throw unsafe();
  let model: ModelRefInput | undefined;
  if (present(record.model)) {
    if (!isRecord(record.model)) throw unsafe();
    const parsed = modelRefSchema.safeParse({
      id: record.model.id,
      providerID: record.model.providerID,
      ...(present(record.model.variant) ? { variant: record.model.variant } : {}),
    });
    if (!parsed.success) throw unsafe();
    model =
      parsed.data.variant === undefined
        ? { id: parsed.data.id, providerID: parsed.data.providerID }
        : { id: parsed.data.id, providerID: parsed.data.providerID, variant: parsed.data.variant };
  }
  return {
    id: childID,
    ...(typeof parentID === "string" ? { parentID } : {}),
    ...(model ? { model } : {}),
  };
}

/** Observations never reject: anything less than a usable answer is unknown. */
async function observe<T>(
  signal: AbortSignal | undefined,
  invoke: () => Promise<T>,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  try {
    const value = await invoke();
    return signal?.aborted ? undefined : value;
  } catch {
    return undefined;
  }
}

async function dispatchSwitch(signal: AbortSignal | undefined, invoke: () => Promise<void>): Promise<void> {
  if (signal?.aborted) {
    throw new HandoffHostError("aborted", "model switch aborted before it started");
  }
  try {
    await invoke();
  } catch (error) {
    throw isAbortFailure(error, signal)
      ? new HandoffHostError("aborted", "model switch was aborted; the session may have changed", {
          dispatched: true,
          cause: error,
        })
      : new HandoffHostError("switch_failed", "model switch failed; the session may have changed", {
          dispatched: true,
          cause: error,
        });
  }
  if (signal?.aborted) {
    throw new HandoffHostError(
      "aborted",
      "model switch aborted before it returned; the session may have changed",
      { dispatched: true },
    );
  }
}

function switchRequest(input: HandoffSwitch): HandoffSwitch {
  try {
    const request = switchSchema.parse(input);
    if (request.model.variant === undefined) delete request.model.variant;
    return request;
  } catch {
    throw new HandoffHostError("invalid_input", "invalid handoff switch request");
  }
}

function trustedSwitch(port: HandoffSwitchPort): HandoffSwitchPort {
  let dispatch: HandoffSwitchPort["dispatch"];
  let receipt: HandoffSwitchPort["receipt"];
  try {
    ({ dispatch, receipt } = port);
    if (typeof dispatch !== "function" || typeof receipt !== "function") throw new TypeError();
  } catch {
    throw new HandoffHostError("invalid_input", "correlated switch requires dispatch() and receipt()");
  }
  return {
    async dispatch(input, signal) {
      const request = switchRequest(input);
      await dispatchSwitch(signal, () => dispatch.call(port, request, signal));
    },
    async receipt(input, signal) {
      return observe(signal, async () => {
        const expected = switchRequest(input);
        // Keep the comparison independent of both caller and reader mutations.
        const query = { ...expected, model: { ...expected.model } };
        if (signal?.aborted) return undefined;
        const value = await receipt.call(port, query, signal);
        if (!isRecord(value) || value.outcome !== "applied" ||
            value.attemptID !== expected.attemptID || value.operationID !== expected.operationID ||
            value.childID !== expected.childID) return undefined;
        const model = value.model;
        if (!isRecord(model) || model.id !== expected.model.id ||
            model.providerID !== expected.model.providerID || model.variant !== expected.model.variant) {
          return undefined;
        }
        return { ...expected, outcome: "applied" as const };
      });
    },
  };
}

export function createHandoffHost(
  session: HandoffSessionPort,
  observation: HandoffObservationPort = {},
  correlatedSwitch?: HandoffSwitchPort,
): HandoffHost {
  for (const method of ["get", "switchModel", "synthetic"] as const) {
    if (typeof session?.[method] !== "function") {
      throw new HandoffHostError("invalid_input", `session port is missing ${method}()`);
    }
  }

  return {
    ...(correlatedSwitch === undefined ? {} : { correlatedSwitch: trustedSwitch(correlatedSwitch) }),
    async get(childID, signal) {
      const id = parseID(childID, "childID must be a non-empty string");
      if (signal?.aborted) {
        throw new HandoffHostError("aborted", "session read aborted before it started");
      }
      let record: HandoffSessionRecord;
      try {
        record = await session.get({ sessionID: id }, { signal });
      } catch (error) {
        throw isAbortFailure(error, signal)
          ? new HandoffHostError("aborted", "session read was aborted", { cause: error })
          : new HandoffHostError("unavailable", "session read failed", { cause: error });
      }
      // A late read after cancellation must not count as an observation.
      if (signal?.aborted) {
        throw new HandoffHostError("aborted", "session read aborted before it returned");
      }
      return narrowSession(id, record);
    },

    async switchModel(childID, model, signal) {
      const id = parseID(childID, "childID must be a non-empty string");
      const target = parseModel(model, "invalid handoff switch request");
      await dispatchSwitch(signal, () => session.switchModel({ sessionID: id, model: target }, { signal }));
    },

    async synthetic(input, signal) {
      const message = parse(messageSchema, input, "invalid handoff message");
      if (signal?.aborted) {
        throw new HandoffHostError("aborted", "handoff notice aborted before it started");
      }
      let record: HandoffSyntheticRecord;
      try {
        record = await session.synthetic(notice(message), { signal });
      } catch (error) {
        throw isAbortFailure(error, signal)
          ? new HandoffHostError("aborted", "handoff notice was aborted; it may have been enqueued", {
              dispatched: true,
              cause: error,
            })
          : new HandoffHostError(
              "send_failed",
              "handoff notice could not be confirmed as enqueued",
              { dispatched: true, cause: error },
            );
      }
      if (signal?.aborted) {
        throw new HandoffHostError(
          "aborted",
          "handoff notice aborted before it returned; it may have been enqueued",
          { dispatched: true },
        );
      }
      // Only the fixed ID proves this notice was enqueued. The host decides
      // the delivery, so it is not a rejection criterion.
      if (
        !isRecord(record) ||
        record.type !== "synthetic" ||
        record.sessionID !== message.childID ||
        record.id !== message.messageID
      ) {
        throw new HandoffHostError(
          "mismatch",
          "handoff notice receipt does not match the request; the notice may have been enqueued",
          { dispatched: true },
        );
      }
      return { sessionID: message.childID, messageID: message.messageID };
    },

    async active(childID, signal) {
      const port = observation.active;
      if (typeof port !== "function") return undefined;
      const value = await observe(signal, () => port.call(observation, childID, signal));
      return typeof value === "boolean" ? value : undefined;
    },

    async inbox(childID, signal) {
      const port = observation.inbox;
      if (typeof port !== "function") return undefined;
      const value = await observe(signal, () => port.call(observation, childID, signal));
      return typeof value === "boolean" ? value : undefined;
    },

    async receipt(input, signal) {
      const port = observation.receipt;
      if (typeof port !== "function") return undefined;
      const message = messageSchema.safeParse(input);
      if (!message.success) return undefined;
      const value = await observe(signal, () => port.call(observation, message.data, signal));
      if (!isRecord(value) || value.sessionID !== message.data.childID || value.messageID !== message.data.messageID) {
        return undefined;
      }
      return { sessionID: message.data.childID, messageID: message.data.messageID };
    },

    async execution(input, signal) {
      const port = observation.execution;
      if (typeof port !== "function") return undefined;
      // The coordinator validates the evidence against the operation boundary.
      const value = await observe(signal, () => port.call(observation, input, signal));
      return isRecord(value) ? (value as unknown as HandoffEvidence) : undefined;
    },
  };
}
