import type { Plugin, Rpc } from "@opencode/plugin";
import { z } from "zod";

/**
 * Quota snapshot adapter for `@slkiser/opencode-quota`.
 *
 * Contract sources (`@slkiser/opencode-quota` 6.6.0, a third-party peer that
 * is not a dependency of this package; verify against its stable release
 * declarations, never an installed CLI):
 * - Quota `dist/rpc.d.ts`: RPC id `slkiser.opencode-quota`, only the
 *   `snapshot` method is called here. Its input is `{ sessionID?: string }`
 *   and its output is `{ snapshot: QuotaSnapshot }`. This adapter never
 *   calls `refresh`, never parses diagnostic text to guess capability, and
 *   keeps no cache: results are not reused across requests, sessions or
 *   credential sources.
 * - Quota `dist/core/types.d.ts`: snapshot `version: 6`, per-provider
 *   `providerId` and `okAtMs`, and per-row ids, observation and expiry
 *   times. Those fields are validated with zod below.
 * - Answering `snapshot` may start the peer's own provider background
 *   polling; this adapter neither requests nor cancels it.
 *
 * Freshness rules, judged at the judgement instant: a fixed `nowMs`
 * is used as-is; with only a dynamic `now` clock (probed before the RPC
 * for validation) or the default `Date.now()`, the clock is read again
 * after the RPC returns and that return instant judges freshness, so a
 * snapshot generated while waiting is not rejected as future-dated and
 * a row expiring while waiting is not let through.
 * - A provider is usable only with a successful `okAtMs` that is neither
 *   in the future nor older than `maxAgeMs` (default 5 minutes; the
 *   boundary age itself is usable). `checkedAtMs` is the last *attempt*
 *   time and is never used as a substitute success time, so a provider
 *   with only `checkedAtMs` is rejected for missing `okAtMs`.
 * - A provider reporting `error` is rejected (its last-good rows are not
 *   used), as is a provider with no rows.
 * - On top of the provider gate, each row is rejected when `observedAtMs`
 *   is in the future or older than `maxAgeMs`, when `expiresAtMs` or
 *   `resetsAt` has passed, when `windowStartedAt` is in the future, or
 *   when `expiresAtMs` precedes `observedAtMs`. Rows without row-level
 *   times rely on the provider `okAtMs` gate.
 * - If the caller names a `sessionID` or a source scope, the returned
 *   snapshot must echo exactly that session/source; a missing or other
 *   value rejects the whole snapshot. That echo is the only check: the
 *   actual credential source is not independently verified. A future
 *   `generatedAtMs` also rejects the whole snapshot.
 * - On success `snapshot.providers` (and `providers`) contain only the
 *   usable providers with only their usable rows. Excluded providers and
 *   partially excluded rows are reported in `exclusions`. When nothing
 *   is usable the result is a failure whose reason is chosen by the
 *   precedence `stale` > `future` > `provider_error` > `no_data`, with
 *   per-provider reasons in the message and `exclusions`.
 */

export const QUOTA_RPC_ID = "slkiser.opencode-quota";
export const DEFAULT_QUOTA_MAX_AGE_MS = 5 * 60 * 1000;

export type QuotaRpcContext = Pick<Plugin.Context, "rpc">;

const nonBlank = (message: string) =>
  z.string().refine((value) => value.trim().length > 0, message);

const timestampMsSchema = z.number().nonnegative();

const isoDateTimeSchema = z
  .string()
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    "must be an ISO date-time string",
  );

export const quotaRowTypeSchema = z.enum([
  "quota",
  "budget",
  "usage",
  "balance",
  "status",
]);
export type QuotaRowType = z.infer<typeof quotaRowTypeSchema>;

export const quotaRowMethodSchema = z.enum([
  "remote_api",
  "dashboard_scrape",
  "local_cli",
  "local_estimation",
]);
export type QuotaRowMethod = z.infer<typeof quotaRowMethodSchema>;

export const quotaRowAuthoritySchema = z.enum([
  "provider_reported",
  "locally_derived",
]);
export type QuotaRowAuthority = z.infer<typeof quotaRowAuthoritySchema>;

export const quotaWindowSchema = z.enum([
  "rpm",
  "hour",
  "five_hour",
  "session",
  "day",
  "week",
  "month",
  "year",
  "mcp",
  "code_review",
]);
export type QuotaWindowKind = z.infer<typeof quotaWindowSchema>;

export const quotaAmountUnitSchema = z.discriminatedUnion("kind", [
  z.looseObject({
    kind: z.literal("currency"),
    code: nonBlank("amount.unit.code must be a non-empty string"),
  }),
  z.looseObject({
    kind: z.literal("count"),
    unit: nonBlank("amount.unit.unit must be a non-empty string"),
  }),
  z.looseObject({
    kind: z.literal("custom"),
    symbol: nonBlank("amount.unit.symbol must be a non-empty string"),
  }),
]);
export type QuotaAmountUnit = z.infer<typeof quotaAmountUnitSchema>;

export const quotaAmountSchema = z.looseObject({
  decimal: nonBlank("amount.decimal must be a non-empty string").refine(
    (value) => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value),
    "amount.decimal must be a canonical decimal string",
  ),
  unit: quotaAmountUnitSchema,
});
export type QuotaAmount = z.infer<typeof quotaAmountSchema>;

export const quotaRowSchema = z.looseObject({
  id: nonBlank("row.id must be a non-empty string"),
  providerId: nonBlank("row.providerId must be a non-empty string"),
  account: nonBlank("row.account must be a non-empty string").optional(),
  label: z.string(),
  type: quotaRowTypeSchema,
  method: quotaRowMethodSchema,
  authority: quotaRowAuthoritySchema,
  window: quotaWindowSchema.optional(),
  prominence: z.enum(["primary", "supplementary"]),
  percentRemaining: z.number().optional(),
  used: quotaAmountSchema.optional(),
  limit: quotaAmountSchema.optional(),
  remaining: quotaAmountSchema.optional(),
  amount: quotaAmountSchema.optional(),
  flag: z.boolean().optional(),
  text: z.string().optional(),
  observedAtMs: timestampMsSchema.optional(),
  expiresAtMs: timestampMsSchema.optional(),
  opencodeProviderId: nonBlank(
    "row.opencodeProviderId must be a non-empty string",
  ).optional(),
  resetsAt: isoDateTimeSchema.optional(),
  windowStartedAt: isoDateTimeSchema.optional(),
});
export type QuotaRow = z.infer<typeof quotaRowSchema>;

export const quotaErrorCodeSchema = z.enum([
  "not_configured",
  "login_expired",
  "no_plan",
  "rate_limited",
  "timeout",
  "network",
  "provider_error",
  "bad_response",
  "no_data",
  "local_tool",
  "internal",
]);

export const quotaProviderErrorSchema = z.looseObject({
  code: quotaErrorCodeSchema,
  status: z.number().int().nonnegative().optional(),
  retryAtMs: timestampMsSchema.optional(),
  tool: nonBlank("error.tool must be a non-empty string").optional(),
  missing: z.boolean().optional(),
  detail: z.string().optional(),
});
export type QuotaProviderError = z.infer<typeof quotaProviderErrorSchema>;

export const providerSnapshotSchema = z.looseObject({
  providerId: nonBlank("provider.providerId must be a non-empty string"),
  label: nonBlank("provider.label must be a non-empty string"),
  rows: z.array(quotaRowSchema),
  okAtMs: timestampMsSchema.optional(),
  checkedAtMs: timestampMsSchema.optional(),
  error: quotaProviderErrorSchema.optional(),
  refreshing: z.boolean(),
  debug: z
    .array(
      z.looseObject({
        key: z.string(),
        value: z.string(),
      }),
    )
    .optional(),
  exportPart: z.unknown().optional(),
});
export type ProviderSnapshot = z.infer<typeof providerSnapshotSchema>;

export const quotaResetNoticeSchema = z.looseObject({
  id: nonBlank("resetNotice.id must be a non-empty string"),
  rowId: nonBlank("resetNotice.rowId must be a non-empty string"),
  providerId: nonBlank("resetNotice.providerId must be a non-empty string"),
  account: nonBlank("resetNotice.account must be a non-empty string").optional(),
  label: z.string(),
  window: quotaWindowSchema,
  percentRemaining: z.number(),
  atMs: timestampMsSchema,
});
export type QuotaResetNotice = z.infer<typeof quotaResetNoticeSchema>;

export const quotaSessionTokensSchema = z.looseObject({
  input: timestampMsSchema,
  cachedInput: timestampMsSchema,
  output: timestampMsSchema,
  models: z
    .array(
      z.looseObject({
        modelID: nonBlank("sessionTokens.models.modelID must be a non-empty string"),
        input: timestampMsSchema,
        cacheRead: timestampMsSchema,
        cacheWrite: timestampMsSchema,
      }),
    )
    .optional(),
});
export type QuotaSessionTokens = z.infer<typeof quotaSessionTokensSchema>;

export const quotaSnapshotSchema = z.looseObject({
  version: z.literal(6),
  sourceScope: nonBlank("snapshot.sourceScope must be a non-empty string").optional(),
  sessionID: nonBlank("snapshot.sessionID must be a non-empty string").optional(),
  providers: z.array(providerSnapshotSchema),
  currentModelProviderIds: z.array(nonBlank("currentModelProviderIds entries must be non-empty strings")).optional(),
  currentModelRowPrefixes: z.record(z.string(), z.array(z.string())).optional(),
  sessionTokens: quotaSessionTokensSchema.optional(),
  customRowProviders: z.record(z.string(), z.string()).optional(),
  words: z.unknown().optional(),
  settings: z.unknown().optional(),
  settingsConverted: z.boolean().optional(),
  resetNotices: z.array(quotaResetNoticeSchema),
  generatedAtMs: timestampMsSchema,
  serverId: nonBlank("snapshot.serverId must be a non-empty string"),
  revision: z.number().int().nonnegative(),
});
export type QuotaSnapshot = z.infer<typeof quotaSnapshotSchema>;
export type QuotaSnapshotData = QuotaSnapshot;
export type ProviderSnapshotData = ProviderSnapshot;
export type QuotaRowData = QuotaRow;

export const quotaRpcSnapshotInputSchema = z.looseObject({
  sessionID: nonBlank(
    "snapshot input sessionID must be a non-empty string",
  ).optional(),
});

export const quotaRpcSnapshotOutputSchema = z.looseObject({
  snapshot: quotaSnapshotSchema,
});

export interface QuotaRpcSnapshotInput {
  readonly sessionID?: string;
}

export interface QuotaRpcSnapshotOutput {
  readonly snapshot: QuotaSnapshot;
}

/**
 * Mirrors the schema typing trick in Quota's `dist/rpc.d.ts`: the runtime
 * schemas are zod (Standard Schema), pinned to the RPC input/output types.
 */
type StandardValueSchema = Extract<Rpc.PortableValueSchema, { "~standard": unknown }>;
type Typed<T> = {
  "~standard": {
    types?: {
      input: T;
      output: T;
    };
  };
};
type QuotaRpcSchema<T> = StandardValueSchema & Typed<T>;
type StandardEventSchema = Extract<
  Rpc.PortableEventDefinition["schema"],
  { "~standard": unknown }
>;
type QuotaRpcEventSchema<T> = StandardEventSchema & Typed<T>;

const quotaSnapshotChangedSchema = z.looseObject({
  snapshot: quotaSnapshotSchema,
});

export const quotaRpcDefinition = {
  id: QUOTA_RPC_ID,
  methods: {
    snapshot: {
      input: quotaRpcSnapshotInputSchema as unknown as QuotaRpcSchema<QuotaRpcSnapshotInput>,
      output: quotaRpcSnapshotOutputSchema as unknown as QuotaRpcSchema<QuotaRpcSnapshotOutput>,
    },
  },
  events: {
    changed: {
      schema: quotaSnapshotChangedSchema as unknown as QuotaRpcEventSchema<QuotaRpcSnapshotOutput>,
    },
  },
};

export interface ReadQuotaSnapshotRequest {
  /** Session the snapshot must describe. Omitting it accepts any session. */
  readonly sessionID?: string;
  /**
   * Credential source scope the snapshot must belong to. Either name may
   * be used; when both are given they must agree. Omitting both accepts
   * any source scope (including an absent one).
   */
  readonly sourceScope?: string;
  readonly expectedSourceScope?: string;
  /** Maximum accepted age in ms for `okAtMs` / `observedAtMs`. Default 5 minutes. */
  readonly maxAgeMs?: number;
  /**
   * Injected dynamic clock. Probed once before the RPC to validate it
   * (and its agreement with a fixed `nowMs`); when no fixed `nowMs` is
   * given it is called again after the RPC returns and that instant
   * judges freshness.
   */
  readonly now?: () => number;
  /**
   * Fixed judgement instant, always used as-is. When both are given,
   * the pre-RPC `now()` probe must return exactly this.
   */
  readonly nowMs?: number;
  readonly signal?: AbortSignal;
}

export interface QuotaRequestEcho {
  readonly sessionID?: string;
  readonly sourceScope?: string;
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}

export type QuotaFailureReason =
  | "invalid_input"
  | "aborted"
  | "unavailable"
  | "invalid_output"
  | "session_mismatch"
  | "source_mismatch"
  | "stale"
  | "future"
  | "provider_error"
  | "no_data";

export interface QuotaDroppedRow {
  readonly id: string;
  readonly account?: string;
  readonly type: QuotaRowType;
  readonly window?: QuotaWindowKind;
}

export interface QuotaProviderExclusion {
  readonly providerId: string;
  readonly reasons: readonly string[];
  /** Only for row-level exclusions of a unique provider, one entry per reason in order. */
  readonly droppedRows?: readonly QuotaDroppedRow[];
}

export interface QuotaSnapshotSuccess {
  readonly ok: true;
  /** Validated envelope whose `providers` are only the usable providers/rows. */
  readonly snapshot: QuotaSnapshot;
  readonly providers: readonly ProviderSnapshot[];
  readonly requested: QuotaRequestEcho;
  readonly exclusions: readonly QuotaProviderExclusion[];
}

export interface QuotaFailure {
  readonly ok: false;
  readonly reason: QuotaFailureReason;
  readonly message: string;
  readonly cause?: unknown;
  readonly requested?: QuotaRequestEcho;
  /**
   * Validated envelope, present only when the envelope itself parsed and
   * passed the provider/row cross-checks. It is diagnostic context for
   * session/source/freshness failures, not usable quota data.
   */
  readonly snapshot?: QuotaSnapshot;
  readonly exclusions?: readonly QuotaProviderExclusion[];
}

export type ReadQuotaSnapshotResult = QuotaSnapshotSuccess | QuotaFailure;

const readQuotaSnapshotDataSchema = z.strictObject({
  sessionID: nonBlank("sessionID must be a non-empty string").optional(),
  sourceScope: nonBlank("sourceScope must be a non-empty string").optional(),
  expectedSourceScope: nonBlank(
    "expectedSourceScope must be a non-empty string",
  ).optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  nowMs: timestampMsSchema.optional(),
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Calls an injected clock and validates its reading. Throws on a bad clock. */
function callValidatedClock(nowClock: () => unknown): number {
  const value: unknown = nowClock();
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw new Error(
      "request.now() must return a finite, nonnegative number",
    );
  }
  return value;
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid value";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (!isRecord(value)) return false;
  return (
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function"
  );
}

function makeFailure(
  reason: QuotaFailureReason,
  message: string,
  options?: {
    readonly cause?: unknown;
    readonly requested?: QuotaRequestEcho;
    readonly snapshot?: QuotaSnapshot;
    readonly exclusions?: readonly QuotaProviderExclusion[];
  },
): QuotaFailure {
  return {
    ok: false,
    reason,
    message,
    ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    ...(options?.requested !== undefined ? { requested: options.requested } : {}),
    ...(options?.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
    ...(options?.exclusions !== undefined
      ? { exclusions: options.exclusions }
      : {}),
  };
}

type FreshnessCategory = "stale" | "future" | "provider_error" | "no_data";

interface ProviderEvaluation extends QuotaProviderExclusion {
  readonly usableProvider?: ProviderSnapshot;
  readonly categories: ReadonlySet<FreshnessCategory>;
}

function evaluateProvider(
  provider: ProviderSnapshot,
  nowMs: number,
  maxAgeMs: number,
): ProviderEvaluation {
  const reasons: Array<string> = [];
  const categories = new Set<FreshnessCategory>();

  const reject = (
    reason: string,
    category: FreshnessCategory,
  ): ProviderEvaluation => {
    reasons.push(reason);
    categories.add(category);
    return { providerId: provider.providerId, reasons, categories };
  };

  if (provider.error) {
    // Only the error code is reported; diagnostic detail text is not parsed.
    return reject(
      `provider reported error ${provider.error.code}`,
      "provider_error",
    );
  }

  if (provider.okAtMs === undefined) {
    return reject(
      "missing okAtMs; checkedAtMs is not a substitute for a success time",
      "no_data",
    );
  }
  if (provider.okAtMs > nowMs) {
    return reject(
      `okAtMs ${provider.okAtMs} is in the future relative to nowMs ${nowMs}`,
      "future",
    );
  }
  const okAgeMs = nowMs - provider.okAtMs;
  if (okAgeMs > maxAgeMs) {
    return reject(
      `okAtMs age ${okAgeMs}ms exceeds maxAgeMs ${maxAgeMs}ms`,
      "stale",
    );
  }
  if (provider.rows.length === 0) {
    return reject("provider has no rows", "no_data");
  }

  const keptRows: Array<QuotaRow> = [];
  const droppedRows: QuotaDroppedRow[] = [];
  for (const row of provider.rows) {
    const rowReasons: Array<string> = [];
    const rowCategories: Array<FreshnessCategory> = [];

    if (row.observedAtMs !== undefined) {
      if (row.observedAtMs > nowMs) {
        rowReasons.push(
          `observedAtMs ${row.observedAtMs} is in the future relative to nowMs ${nowMs}`,
        );
        rowCategories.push("future");
      } else if (nowMs - row.observedAtMs > maxAgeMs) {
        rowReasons.push(
          `observedAtMs age ${nowMs - row.observedAtMs}ms exceeds maxAgeMs ${maxAgeMs}ms`,
        );
        rowCategories.push("stale");
      }
    }
    if (row.expiresAtMs !== undefined) {
      if (row.expiresAtMs <= nowMs) {
        rowReasons.push(`expiresAtMs ${row.expiresAtMs} has passed`);
        rowCategories.push("stale");
      }
      if (
        row.observedAtMs !== undefined &&
        row.expiresAtMs < row.observedAtMs
      ) {
        rowReasons.push("expiresAtMs is before observedAtMs");
        rowCategories.push("stale");
      }
    }
    if (row.resetsAt !== undefined && Date.parse(row.resetsAt) <= nowMs) {
      rowReasons.push(`resetsAt ${row.resetsAt} has passed`);
      rowCategories.push("stale");
    }
    if (
      row.windowStartedAt !== undefined &&
      Date.parse(row.windowStartedAt) > nowMs
    ) {
      rowReasons.push(`windowStartedAt ${row.windowStartedAt} is in the future`);
      rowCategories.push("future");
    }

    if (rowReasons.length === 0) {
      keptRows.push(row);
    } else {
      reasons.push(`row ${row.id}: ${rowReasons.join("; ")}`);
      droppedRows.push({
        id: row.id,
        type: row.type,
        ...(row.account !== undefined ? { account: row.account } : {}),
        ...(row.window !== undefined ? { window: row.window } : {}),
      });
      for (const category of rowCategories) categories.add(category);
    }
  }

  if (keptRows.length === 0) {
    return { providerId: provider.providerId, reasons, categories, droppedRows };
  }
  return {
    providerId: provider.providerId,
    usableProvider: { ...provider, rows: keptRows },
    droppedRows,
    reasons,
    categories,
  };
}

function firstProviderRowMismatch(snapshot: QuotaSnapshot): string | undefined {
  for (const provider of snapshot.providers) {
    for (const row of provider.rows) {
      if (row.providerId !== provider.providerId) {
        return `row ${row.id} providerId ${row.providerId} does not match provider ${provider.providerId}`;
      }
      const prefix = `${provider.providerId}.`;
      if (!row.id.startsWith(prefix) || row.id.length <= prefix.length) {
        return `row ${row.id} does not start with provider prefix ${prefix}`;
      }
    }
  }
  return undefined;
}

function failureReasonFor(
  evaluations: readonly ProviderEvaluation[],
  providerCount: number,
): QuotaFailureReason {
  if (providerCount === 0) return "no_data";
  const categories = new Set<FreshnessCategory>();
  for (const evaluation of evaluations) {
    for (const category of evaluation.categories) categories.add(category);
  }
  if (categories.has("stale")) return "stale";
  if (categories.has("future")) return "future";
  if (categories.has("provider_error")) return "provider_error";
  return "no_data";
}

/**
 * Reads the last known quota snapshot (never refreshes it). The result is
 * a discriminated union: `ok: true` carries only fresh, in-scope quota;
 * `ok: false` carries a specific reason and message. No result is cached
 * or reused across calls.
 */
export async function readQuotaSnapshot(
  ctx: Pick<Plugin.Context, "rpc">,
  request: ReadQuotaSnapshotRequest = {},
): Promise<ReadQuotaSnapshotResult> {
  const rawRequest: unknown = request;
  if (!isRecord(rawRequest)) {
    return makeFailure("invalid_input", "request must be an object");
  }

  const rawSignal: unknown = rawRequest.signal;
  if (rawSignal !== undefined && !isAbortSignalLike(rawSignal)) {
    return makeFailure(
      "invalid_input",
      "request.signal must be an AbortSignal",
    );
  }
  const signal: AbortSignal | undefined =
    rawSignal as AbortSignal | undefined;

  const rawNow: unknown = rawRequest.now;
  if (rawNow !== undefined && typeof rawNow !== "function") {
    return makeFailure(
      "invalid_input",
      "request.now must be a () => number clock function",
    );
  }
  const nowClock: (() => unknown) | undefined =
    typeof rawNow === "function"
      ? (rawNow as () => unknown)
      : undefined;

  const dataCandidate: Record<string, unknown> = { ...rawRequest };
  delete dataCandidate.signal;
  delete dataCandidate.now;
  const parsedRequest = readQuotaSnapshotDataSchema.safeParse(dataCandidate);
  if (!parsedRequest.success) {
    return makeFailure(
      "invalid_input",
      describeIssues(parsedRequest.error),
      { cause: parsedRequest.error },
    );
  }
  const data = parsedRequest.data;

  if (
    data.sourceScope !== undefined &&
    data.expectedSourceScope !== undefined &&
    data.sourceScope !== data.expectedSourceScope
  ) {
    return makeFailure(
      "invalid_input",
      "sourceScope and expectedSourceScope disagree",
    );
  }
  const sourceScope = data.expectedSourceScope ?? data.sourceScope;
  const maxAgeMs = data.maxAgeMs ?? DEFAULT_QUOTA_MAX_AGE_MS;

  // Validate a dynamic clock before any RPC (probe), and its agreement
  // with a fixed nowMs. When no fixed nowMs is given, the clock is read
  // again after the RPC returns to fix the judgement instant (below).
  let probeMs: number | undefined;
  if (nowClock !== undefined) {
    try {
      probeMs = callValidatedClock(nowClock);
    } catch (error) {
      return makeFailure("invalid_input", errorMessage(error), {
        cause: error,
      });
    }
    if (data.nowMs !== undefined && data.nowMs !== probeMs) {
      return makeFailure(
        "invalid_input",
        "request.nowMs and request.now() disagree",
      );
    }
  }

  let requested: QuotaRequestEcho = {
    ...(data.sessionID !== undefined ? { sessionID: data.sessionID } : {}),
    ...(sourceScope !== undefined ? { sourceScope } : {}),
    maxAgeMs,
    nowMs: data.nowMs ?? probeMs ?? Date.now(),
  };

  if (signal?.aborted) {
    return makeFailure(
      "aborted",
      "quota snapshot read aborted before it started",
      { requested },
    );
  }

  const ctxRecord: unknown = ctx;
  if (
    !isRecord(ctxRecord) ||
    typeof ctxRecord.rpc !== "function"
  ) {
    return makeFailure(
      "invalid_input",
      "ctx must provide an rpc function (Pick<Plugin.Context, 'rpc'>)",
      { requested },
    );
  }

  let client: unknown;
  try {
    client = ctx.rpc(quotaRpcDefinition);
  } catch (error) {
    if (isAbortFailure(error, signal)) {
      return makeFailure("aborted", errorMessage(error), {
        cause: error,
        requested,
      });
    }
    return makeFailure("unavailable", errorMessage(error), {
      cause: error,
      requested,
    });
  }

  const snapshotMethod: unknown = isRecord(client)
    ? client.snapshot
    : undefined;
  if (typeof snapshotMethod !== "function") {
    return makeFailure(
      "unavailable",
      "quota RPC client does not expose a snapshot method (plugin missing or protocol mismatch)",
      { requested },
    );
  }

  const rpcInput: QuotaRpcSnapshotInput =
    data.sessionID !== undefined ? { sessionID: data.sessionID } : {};

  let rawOutput: unknown;
  try {
    rawOutput = await (
      snapshotMethod as (
        input: QuotaRpcSnapshotInput,
        options: { readonly signal?: AbortSignal },
      ) => Promise<unknown>
    ).call(client, rpcInput, { signal });
  } catch (error) {
    if (isAbortFailure(error, signal)) {
      return makeFailure("aborted", errorMessage(error), {
        cause: error,
        requested,
      });
    }
    return makeFailure("unavailable", errorMessage(error), {
      cause: error,
      requested,
    });
  }
  if (signal?.aborted) {
    return makeFailure(
      "aborted",
      "quota snapshot read aborted before it returned",
      { requested },
    );
  }

  // Judgement instant: a fixed nowMs always wins. Otherwise a dynamic
  // clock (or the default Date.now()) is read now, after the RPC has
  // returned, so snapshots generated while waiting are not judged
  // against the request-start instant and rows expiring while waiting
  // are not let through.
  let nowMs: number;
  if (data.nowMs !== undefined) {
    nowMs = data.nowMs;
  } else if (nowClock !== undefined) {
    try {
      nowMs = callValidatedClock(nowClock);
    } catch (error) {
      return makeFailure("invalid_input", errorMessage(error), {
        cause: error,
        requested,
      });
    }
  } else {
    nowMs = Date.now();
  }
  requested = { ...requested, nowMs };

  const parsedOutput = quotaRpcSnapshotOutputSchema.safeParse(rawOutput);
  if (!parsedOutput.success) {
    return makeFailure(
      "invalid_output",
      describeIssues(parsedOutput.error),
      { cause: parsedOutput.error, requested },
    );
  }
  const snapshot = parsedOutput.data.snapshot;

  const mismatch = firstProviderRowMismatch(snapshot);
  if (mismatch !== undefined) {
    return makeFailure("invalid_output", mismatch, { requested });
  }

  if (data.sessionID !== undefined && snapshot.sessionID !== data.sessionID) {
    return makeFailure(
      "session_mismatch",
      `quota snapshot sessionID ${snapshot.sessionID ?? "(none)"} does not match requested session ${data.sessionID}`,
      { requested, snapshot },
    );
  }
  if (sourceScope !== undefined && snapshot.sourceScope !== sourceScope) {
    return makeFailure(
      "source_mismatch",
      `quota snapshot sourceScope ${snapshot.sourceScope ?? "(none)"} does not match requested sourceScope ${sourceScope}`,
      { requested, snapshot },
    );
  }
  if (snapshot.generatedAtMs > nowMs) {
    return makeFailure(
      "future",
      `quota snapshot generatedAtMs ${snapshot.generatedAtMs} is in the future relative to nowMs ${nowMs}`,
      { requested, snapshot },
    );
  }

  // Count before filtering: an entirely dropped duplicate would otherwise
  // look like a row-level exclusion from the surviving provider.
  const providerCounts = new Map<string, number>();
  for (const { providerId } of snapshot.providers) {
    providerCounts.set(providerId, (providerCounts.get(providerId) ?? 0) + 1);
  }
  const evaluations = snapshot.providers.map((provider) =>
    evaluateProvider(provider, nowMs, maxAgeMs),
  );
  const usableProviders: Array<ProviderSnapshot> = [];
  const exclusions: Array<QuotaProviderExclusion> = [];
  for (const evaluation of evaluations) {
    if (evaluation.usableProvider !== undefined) {
      usableProviders.push(evaluation.usableProvider);
    }
    if (evaluation.reasons.length > 0) {
      exclusions.push({
        providerId: evaluation.providerId,
        reasons: evaluation.reasons,
        ...(evaluation.droppedRows && providerCounts.get(evaluation.providerId) === 1
          ? { droppedRows: evaluation.droppedRows }
          : {}),
      });
    }
  }

  if (usableProviders.length === 0) {
    const reason = failureReasonFor(evaluations, snapshot.providers.length);
    const detail =
      snapshot.providers.length === 0
        ? "quota snapshot contains no providers"
        : exclusions
            .map(
              (exclusion) =>
                `${exclusion.providerId}: ${exclusion.reasons.join("; ")}`,
            )
            .join("; ");
    return makeFailure(
      reason,
      `no usable quota providers within maxAgeMs ${maxAgeMs} at nowMs ${nowMs}: ${detail}`,
      { requested, snapshot, exclusions },
    );
  }

  return {
    ok: true,
    snapshot: { ...snapshot, providers: usableProviders },
    providers: usableProviders,
    requested,
    exclusions,
  };
}
