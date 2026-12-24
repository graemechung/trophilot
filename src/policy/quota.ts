import type { QuotaRow, ReadQuotaSnapshotResult } from "../quota";
import type { BackendStateQuota } from "../index";
import { quotaProviderIdForModelProvider } from "./provider-map";

/**
 * Quota judgement for one model provider, independent of host APIs.
 *
 * `evaluateQuota` reads only `providers`, `requested` and `exclusions` of a
 * successful `readQuotaSnapshot` result and decides the five-hour balance of
 * the mapped quota provider at one judgement instant. It never refreshes,
 * caches, calls the host or forwards adapter diagnostics; whatever it cannot
 * decide is `unknown` with a closed reason. The caller owns the request
 * scope: the result must be the adapter's unmodified output for the same
 * session and source.
 */

export type QuotaUnknownReason =
  /** The backend state was read without requesting quota. */
  | "not_requested"
  /** The adapter read failed; a diagnostic snapshot is never consumed. */
  | "read_failed"
  /** The model provider ID has no quota provider mapping. */
  | "unknown_provider"
  /** `nowMs` or `minimumPercent` is missing, non-finite or out of range. */
  | "invalid_input"
  /**
   * The receipt's `nowMs` or `maxAgeMs` is missing, non-finite or negative,
   * or the judgement instant precedes the receipt's `nowMs`.
   */
  | "invalid_receipt"
  /** No provider in the result carries the mapped quota provider id. */
  | "missing_target"
  /** More than one provider carries the mapped quota provider id. */
  | "duplicate_target"
  /** The target has any adapter exclusion; other providers' never block. */
  | "target_excluded"
  /** The target has no five-hour row of type `quota`. */
  | "missing_window"
  /** Any five-hour row lacks a finite 0–100 `percentRemaining`. */
  | "invalid_percent"
  /** A row's `opencodeProviderId` does not map to the same quota provider. */
  | "provider_mismatch"
  /**
   * `okAtMs` or `observedAtMs` is older than the receipt's `maxAgeMs`, or a
   * row's `expiresAtMs` or `resetsAt` has been reached at the judgement instant.
   */
  | "stale";

export interface QuotaUnknown {
  readonly status: "unknown";
  readonly reason: QuotaUnknownReason;
}

/** Safe summary of the target's five-hour balance; no account names, labels, row ids or diagnostics. */
export interface QuotaJudgement {
  readonly providerId: NonNullable<ReturnType<typeof quotaProviderIdForModelProvider>>;
  /** Lowest remaining percentage across the target's five-hour `quota` rows. */
  readonly percentRemaining: number;
  readonly minimumPercent: number;
  /** Reset time of the lowest row, or `null` when that row reports none. */
  readonly resetsAt: string | null;
  /** Distinct accounts across those rows; rows without an account count as one. */
  readonly accounts: number;
  /** The target was refreshing; that alone never negates valid evidence. */
  readonly refreshing: boolean;
  /** The target reports a weekly window (`window` or `.weekly` id); its numbers are never read. */
  readonly weekly: boolean;
}

export type QuotaEvaluation =
  | (QuotaJudgement & { readonly status: "sufficient" })
  | (QuotaJudgement & { readonly status: "insufficient" })
  | QuotaUnknown;

/** Finite nonnegative milliseconds; NaN, ±Infinity and negatives fail. */
const isTimeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Finite 0–100; NaN and ±Infinity fail the comparisons. */
const isPercent = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 100;

/** A row's window; the id suffix is consulted only while `window` is absent. */
function windowOf(row: QuotaRow): QuotaRow["window"] {
  if (row.window !== undefined) return row.window;
  if (row.id.endsWith(".five_hour")) return "five_hour";
  if (row.id.endsWith(".weekly")) return "week";
  return undefined;
}

/** Too old by the receipt's max age, expired, or already reset at `nowMs`. */
function isUnusableAt(row: QuotaRow, nowMs: number, maxAgeMs: number): boolean {
  const { observedAtMs, expiresAtMs, resetsAt } = row;
  return (
    (observedAtMs !== undefined &&
      (observedAtMs > nowMs || nowMs - observedAtMs > maxAgeMs)) ||
    (expiresAtMs !== undefined && expiresAtMs <= nowMs) ||
    (resetsAt !== undefined && !(Date.parse(resetsAt) > nowMs))
  );
}

const unknownWith = (reason: QuotaUnknownReason): QuotaEvaluation => ({
  status: "unknown",
  reason,
});

/**
 * Decides whether the model provider's five-hour quota is `sufficient`,
 * `insufficient`, or `unknown` with a reason.
 *
 * - Only a successful read's `providers` are consumed; a target with any
 *   exclusion, no single provider, or no five-hour `quota` row is unknown.
 * - Every five-hour row must carry a finite 0–100 percent, a consistent
 *   `opencodeProviderId` and fresh evidence at `nowMs`, judged again with the
 *   receipt's `maxAgeMs` (the exact age is still valid). The lowest percent
 *   decides: zero is insufficient even at a zero threshold; any positive
 *   balance at or above the threshold is sufficient.
 */
export function evaluateQuota(
  result: ReadQuotaSnapshotResult | BackendStateQuota,
  modelProviderID: string,
  nowMs: number,
  minimumPercent: number,
): QuotaEvaluation {
  if (typeof result !== "object" || result === null) return unknownWith("read_failed");
  if ("requested" in result && result.requested === false) return unknownWith("not_requested");
  if (!("ok" in result) || !result.ok) return unknownWith("read_failed");
  if (!isTimeMs(nowMs) || !isPercent(minimumPercent)) return unknownWith("invalid_input");
  const providerId = quotaProviderIdForModelProvider(modelProviderID);
  if (providerId === null) return unknownWith("unknown_provider");

  const { nowMs: receiptMs, maxAgeMs } = result.requested;
  if (!isTimeMs(receiptMs) || !isTimeMs(maxAgeMs) || nowMs < receiptMs) {
    return unknownWith("invalid_receipt");
  }
  if (result.exclusions.some((exclusion) => exclusion.providerId === providerId)) {
    return unknownWith("target_excluded");
  }
  const targets = result.providers.filter((provider) => provider.providerId === providerId);
  if (targets.length > 1) return unknownWith("duplicate_target");
  const target = targets[0];
  if (target === undefined) return unknownWith("missing_target");
  const { okAtMs } = target;
  if (!isTimeMs(okAtMs) || okAtMs > nowMs || nowMs - okAtMs > maxAgeMs) {
    return unknownWith("stale");
  }

  const fiveHourRows = target.rows.filter(
    (row) => row.type === "quota" && windowOf(row) === "five_hour",
  );
  if (fiveHourRows.length === 0) return unknownWith("missing_window");

  const accounts = new Set<string | undefined>();
  const balances: Array<{ readonly percentRemaining: number; readonly resetsAt: string | null }> = [];
  for (const row of fiveHourRows) {
    const { percentRemaining, opencodeProviderId } = row;
    if (!isPercent(percentRemaining)) return unknownWith("invalid_percent");
    if (
      opencodeProviderId !== undefined &&
      quotaProviderIdForModelProvider(opencodeProviderId) !== providerId
    ) {
      return unknownWith("provider_mismatch");
    }
    if (isUnusableAt(row, nowMs, maxAgeMs)) return unknownWith("stale");
    accounts.add(row.account);
    balances.push({ percentRemaining, resetsAt: row.resetsAt ?? null });
  }

  const lowest = balances.reduce((a, b) => (b.percentRemaining < a.percentRemaining ? b : a));
  const summary = {
    providerId,
    percentRemaining: lowest.percentRemaining,
    minimumPercent,
    resetsAt: lowest.resetsAt,
    accounts: accounts.size,
    refreshing: target.refreshing === true,
    weekly: target.rows.some((row) => windowOf(row) === "week"),
  };
  return lowest.percentRemaining > 0 && lowest.percentRemaining >= minimumPercent
    ? { status: "sufficient" as const, ...summary }
    : { status: "insufficient" as const, ...summary };
}
