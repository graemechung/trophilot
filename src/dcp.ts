import type { Plugin, Rpc } from "@opencode/plugin";
import { z } from "zod";

/**
 * Read-only adapter for the public V2 RPC protocol of
 * `@tarquinen/opencode-dcp` 3.2.2 (its `dist/index.js` V2 `setup`,
 * `lib/v2/rpc.ts` section; a third-party peer that is not a dependency of
 * this package, so verify against its stable release declarations, never an
 * installed CLI): RPC id `dcp` with a `status` method (`{}` -> `{ enabled }`)
 * and a `snapshot` method (`{ sessionID }` -> usage/context snapshot). This
 * module defines only its own client-side schemas from that public protocol;
 * it does not copy or bundle DCP's implementation, and it never calls DCP's
 * write-capable `manual` method.
 *
 * Two distinctions are encoded here:
 * - `status.enabled` is only the command/registration switch. Compression
 *   capability is whatever `snapshot.canCompress` reports, so neither
 *   `enabled: false` nor `canCompress: false` is a failed read.
 * - A snapshot response carries no `sessionID`, so results are correlated by
 *   the requested session: the requested `sessionID` is echoed on success
 *   (and on failure when a string was requested) instead of being required
 *   in, or matched against, the response.
 */

export const DCP_RPC_ID = "dcp";

const nonBlank = (message: string) =>
  z.string().refine((value) => value.trim().length > 0, message);

// Duck-typed so signals from another realm still validate; the host remains
// responsible for rejecting a signal it cannot use.
const abortSignalSchema = z.custom<AbortSignal>(
  (value): value is AbortSignal =>
    typeof value === "object" &&
    value !== null &&
    "aborted" in value &&
    typeof (value as { readonly aborted?: unknown }).aborted === "boolean",
  "signal must be an AbortSignal",
);

/** Local request validation is stricter than the wire input: no blank IDs. */
const requestedSessionIDSchema = nonBlank(
  "sessionID must be a non-empty string",
);

/** Wire schemas mirroring the public DCP protocol shapes. */
export const dcpStatusInputSchema = z.object({});

export const dcpStatusOutputSchema = z.object({
  enabled: z.boolean(),
});

export const dcpSnapshotInputSchema = z.object({
  sessionID: z.string(),
});

export const dcpContextSchema = z.object({
  system: z.number(),
  user: z.number(),
  assistant: z.number(),
  tools: z.number(),
  toolCount: z.number(),
  toolsInContextCount: z.number(),
  prunedTokens: z.number(),
  prunedToolCount: z.number(),
  prunedMessageCount: z.number(),
  total: z.number(),
});

export const dcpStatsSchema = z.object({
  sessionTokens: z.number(),
  sessionSummaryTokens: z.number(),
  sessionDurationMs: z.number(),
  sessionTools: z.number(),
  sessionMessages: z.number(),
  allTime: z.object({
    totalTokens: z.number(),
    totalTools: z.number(),
    totalMessages: z.number(),
    sessionCount: z.number(),
  }),
});

export const dcpSnapshotOutputSchema = z.object({
  manualMode: z.boolean(),
  canCompress: z.boolean(),
  blockedReason: z.string().optional(),
  context: dcpContextSchema,
  stats: dcpStatsSchema,
});

export type DcpStatus = z.infer<typeof dcpStatusOutputSchema>;
export type DcpContext = z.infer<typeof dcpContextSchema>;
export type DcpStats = z.infer<typeof dcpStatsSchema>;
export type DcpSnapshot = z.infer<typeof dcpSnapshotOutputSchema>;

/**
 * Client-side definition for `ctx.rpc(...)`. `manual` is deliberately absent:
 * this adapter is read-only and must never toggle DCP's manual mode.
 */
export const dcpRpcDefinition = {
  id: DCP_RPC_ID,
  methods: {
    status: { input: dcpStatusInputSchema, output: dcpStatusOutputSchema },
    snapshot: {
      input: dcpSnapshotInputSchema,
      output: dcpSnapshotOutputSchema,
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition;

export const readDcpStatusRequestSchema = z.strictObject({
  signal: abortSignalSchema.optional(),
});

export const readDcpSnapshotRequestSchema = z.strictObject({
  sessionID: requestedSessionIDSchema,
  signal: abortSignalSchema.optional(),
});

export interface ReadDcpStatusRequest {
  readonly signal?: AbortSignal;
}

export interface ReadDcpSnapshotRequest {
  readonly sessionID: string;
  readonly signal?: AbortSignal;
}

export type DcpFailureReason =
  | "invalid_input"
  | "aborted"
  | "unavailable"
  | "method_not_found"
  | "invalid_output";

export interface DcpFailure {
  readonly ok: false;
  readonly reason: DcpFailureReason;
  readonly message: string;
  readonly cause?: unknown;
  /** Raw host RPC error `type` (e.g. `rpc.method_not_found`) when present. */
  readonly rpcType?: string;
}

export type ReadDcpStatusResult =
  | { readonly ok: true; readonly status: DcpStatus }
  | DcpFailure;

export type ReadDcpSnapshotResult =
  | {
      readonly ok: true;
      /** The requested session this snapshot was correlated with. */
      readonly sessionID: string;
      readonly snapshot: DcpSnapshot;
    }
  | (DcpFailure & { readonly sessionID?: string });

type DcpContextArg = Pick<Plugin.Context, "rpc">;
type DcpMethodName = keyof typeof dcpRpcDefinition.methods;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { readonly message?: unknown }).message === "string"
  ) {
    return (error as { readonly message: string }).message;
  }
  return String(error);
}

function rpcErrorType(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    typeof (error as { readonly type?: unknown }).type === "string"
  ) {
    return (error as { readonly type: string }).type;
  }
  return undefined;
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { readonly name?: unknown }).name === "AbortError";
  }
  return false;
}

function failure(
  reason: DcpFailureReason,
  message: string,
  extra?: { readonly cause?: unknown; readonly rpcType?: string },
): DcpFailure {
  return {
    ok: false,
    reason,
    message,
    ...(extra?.cause !== undefined ? { cause: extra.cause } : {}),
    ...(extra?.rpcType !== undefined ? { rpcType: extra.rpcType } : {}),
  };
}

function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid value";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

function classifyRpcError(
  error: unknown,
  signal: AbortSignal | undefined,
  label: string,
): DcpFailure {
  const rpcType = rpcErrorType(error);
  const detail = errorMessage(error);
  if (isAbortFailure(error, signal)) {
    return failure("aborted", `${label} aborted: ${detail}`, {
      cause: error,
      rpcType,
    });
  }
  if (
    rpcType === "rpc.method_not_found" ||
    rpcType?.includes("method_not_found") ||
    /method[_ ]not[_ ]found/i.test(detail) ||
    /unknown method/i.test(detail)
  ) {
    return failure(
      "method_not_found",
      `${label} method not found${rpcType ? ` (${rpcType})` : ""}: ${detail}`,
      { cause: error, rpcType },
    );
  }
  if (rpcType === "rpc.invalid_output") {
    return failure("invalid_output", `${label} invalid output (${rpcType}): ${detail}`, {
      cause: error,
      rpcType,
    });
  }
  if (rpcType === "rpc.invalid_input") {
    return failure("invalid_input", `${label} invalid input (${rpcType}): ${detail}`, {
      cause: error,
      rpcType,
    });
  }
  return failure(
    "unavailable",
    `${label} unavailable${rpcType ? ` (${rpcType})` : ""}: ${detail}`,
    { cause: error, rpcType },
  );
}

type CallOutcome<T> = { readonly ok: true; readonly data: T } | DcpFailure;

type UnvalidatedMethod = (
  input: unknown,
  options?: { readonly signal?: AbortSignal },
) => Promise<unknown>;

/**
 * One read-only RPC call: validates the context and method presence at
 * runtime (a missing method may surface locally, or remotely as
 * `rpc.method_not_found` when DCP registered only `status`), forwards the
 * caller's signal, and validates the response with Zod. Never retries and
 * never calls any method other than the one requested.
 */
async function callDcpMethod<T>(
  ctx: DcpContextArg,
  methodName: DcpMethodName,
  input: unknown,
  outputSchema: z.ZodType<T>,
  signal: AbortSignal | undefined,
): Promise<CallOutcome<T>> {
  const label = `${DCP_RPC_ID}.${methodName}`;

  if (
    ctx === null ||
    (typeof ctx !== "object" && typeof ctx !== "function")
  ) {
    return failure(
      "unavailable",
      `${label} unavailable: context rpc is missing or not a function`,
    );
  }

  let rpc: unknown;
  try {
    rpc = (ctx as unknown as { readonly rpc?: unknown }).rpc;
  } catch (error) {
    return classifyRpcError(error, signal, label);
  }
  if (typeof rpc !== "function") {
    return failure(
      "unavailable",
      `${label} unavailable: context rpc is missing or not a function`,
    );
  }

  let method: unknown;
  try {
    const client: unknown = (rpc as Plugin.Context["rpc"])(dcpRpcDefinition);
    if (
      client === null ||
      (typeof client !== "object" && typeof client !== "function")
    ) {
      return failure(
        "unavailable",
        `${label} unavailable: context rpc returned no usable client for definition "${DCP_RPC_ID}"`,
      );
    }
    method = (client as Record<string, unknown>)[methodName];
  } catch (error) {
    return classifyRpcError(error, signal, label);
  }

  if (typeof method !== "function") {
    return failure(
      "method_not_found",
      `${label} method not found: the client for definition "${DCP_RPC_ID}" does not provide "${methodName}"`,
    );
  }

  let raw: unknown;
  try {
    raw = await (method as UnvalidatedMethod)(input, { signal });
  } catch (error) {
    return classifyRpcError(error, signal, label);
  }

  // The peer may ignore the signal and return normally after cancellation;
  // such a late receipt must not count as a successful read.
  if (signal?.aborted) {
    return failure("aborted", `${label} aborted before it returned`);
  }

  const parsed = outputSchema.safeParse(raw);
  if (!parsed.success) {
    return failure(
      "invalid_output",
      `${label} invalid output: ${describeIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return { ok: true, data: parsed.data };
}

function requestedSessionID(
  request: ReadDcpSnapshotRequest,
): string | undefined {
  if (
    typeof request === "object" &&
    request !== null &&
    "sessionID" in request &&
    typeof (request as { readonly sessionID?: unknown }).sessionID === "string"
  ) {
    return (request as { readonly sessionID: string }).sessionID;
  }
  return undefined;
}

/**
 * Reads DCP's registration/command switch via `dcp.status`. The result is a
 * plain successful read even when `enabled` is false; it says nothing about
 * compression capability, which only `readDcpSnapshot`'s `canCompress` does.
 */
export async function readDcpStatus(
  ctx: DcpContextArg,
  request?: ReadDcpStatusRequest,
): Promise<ReadDcpStatusResult> {
  const parsed = readDcpStatusRequestSchema.safeParse(
    request === undefined ? {} : request,
  );
  if (!parsed.success) {
    return failure(
      "invalid_input",
      `dcp.status invalid input: ${describeIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  const { signal } = parsed.data;
  if (signal?.aborted) {
    return failure("aborted", "dcp.status aborted before it started");
  }

  const outcome = await callDcpMethod(
    ctx,
    "status",
    dcpStatusInputSchema.parse({}),
    dcpStatusOutputSchema,
    signal,
  );
  if (!outcome.ok) return outcome;
  return { ok: true, status: outcome.data };
}

/**
 * Reads one session's DCP snapshot via `dcp.snapshot`. A successful read
 * returns the snapshot as reported, including `canCompress: false` with any
 * `blockedReason`; only transport, protocol or validation problems fail.
 */
export async function readDcpSnapshot(
  ctx: DcpContextArg,
  request: ReadDcpSnapshotRequest,
): Promise<ReadDcpSnapshotResult> {
  const echo = requestedSessionID(request);
  const parsed = readDcpSnapshotRequestSchema.safeParse(request);
  if (!parsed.success) {
    return {
      ...failure(
        "invalid_input",
        `dcp.snapshot invalid input: ${describeIssues(parsed.error)}`,
        { cause: parsed.error },
      ),
      ...(echo !== undefined ? { sessionID: echo } : {}),
    };
  }
  const { sessionID, signal } = parsed.data;
  if (signal?.aborted) {
    return {
      ...failure("aborted", "dcp.snapshot aborted before it started"),
      sessionID,
    };
  }

  const outcome = await callDcpMethod(
    ctx,
    "snapshot",
    dcpSnapshotInputSchema.parse({ sessionID }),
    dcpSnapshotOutputSchema,
    signal,
  );
  if (!outcome.ok) return { ...outcome, sessionID };
  return { ok: true, sessionID, snapshot: outcome.data };
}
