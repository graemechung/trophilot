import type { ModelRefInput } from "./host";
import { evaluateQuota, type QuotaUnknownReason } from "./policy/quota";
import { matchesTimeWindow, type TimeWindow } from "./policy/time";

/**
 * Read-only model scheduling: one pure decision per request with no host
 * dependency at runtime. The instant, zone, same-scope quota, current model,
 * catalog and rules are injected; nothing is read, cached or written.
 *
 * Only `primary` requests are scheduled; the other kinds are kept and skipped.
 * Enabled rules are evaluated in order and the first definitely-true condition
 * selects its exact model or holds. An unknown condition never selects and
 * never falls back: a later true rule still wins, otherwise the earliest
 * unknown rule anchors a hold. The fallback applies only when every enabled
 * rule is definitely false, or there is none.
 *
 * Candidates are matched exactly against the catalog. A missing, disabled or
 * ambiguous model, or an explicitly unsupported variant, terminates the
 * decision with a hold; nothing better is substituted. Hidden is not disabled,
 * and a candidate is not authorization to switch.
 *
 * `target` is the persistent suggestion for the session. `requestOverride` is
 * the same-provider single-request override relative to `requestModel`, as
 * `@opencode/plugin` 2.6.6's `dist/promise/session.d.ts` allows
 * (`experimental.model.resolve`; it may name a hidden model and never changes
 * the session by itself), independent of whether the session would change.
 * `default` and an omitted variant are normalized to omitted before
 * comparison, validation and output; with the variant omitted, a later
 * readback cannot prove the variant was reset.
 *
 * No hook is registered and no decision carries raw quota: a result holds a
 * candidate (or none), a closed reason code, the visited rules with their
 * outcomes, and change/override facts (`targetHidden`, `wouldChange`,
 * `requestOverride`). `target` may cross providers; `requestOverride` is
 * never a substitute for it. The scheduler never writes. A caller passes
 * only an explicitly selected, valid, changed persistent target to
 * `switchModelExplicit` through an offline or injected port, issues no write
 * for a skipped, held, unchanged, invalid or override-only decision, and gets
 * no automatic switch, retry, storage, preset write, handoff or online
 * admission check from here.
 */

export type ScheduleKind = "primary" | "title" | "generate" | "compaction";

export type Condition =
  | { readonly kind: "time"; readonly window: TimeWindow }
  | {
      /** True when the mapped provider's five-hour balance is sufficient at `minimumPercent`. */
      readonly kind: "quota";
      readonly providerID: string;
      readonly minimumPercent: number;
    }
  | { readonly kind: "all"; readonly of: readonly Condition[] }
  | { readonly kind: "any"; readonly of: readonly Condition[] }
  | { readonly kind: "not"; readonly of: Condition };

export type ConditionUnknownReason =
  /** Passed through from `evaluateQuota`. */
  | QuotaUnknownReason
  /** `matchesTimeWindow` rejected the instant, zone or window. */
  | "invalid_time"
  /** The condition is not a known shape. */
  | "invalid_condition"
  /** `all` and `any` over no conditions. */
  | "empty_composition";

export type ConditionOutcome =
  | { readonly status: "true" }
  | { readonly status: "false" }
  | { readonly status: "unknown"; readonly reason: ConditionUnknownReason };

export interface ScheduleRule {
  readonly id: string;
  readonly enabled: boolean;
  readonly when: Condition;
  /** The exact model to select, or null to keep the session's model. */
  readonly then: ModelRefInput | null;
}

export interface CatalogEntry {
  readonly providerID: string;
  readonly id: string;
  readonly enabled: boolean;
  /** Hidden from the picker; not the same as disabled. */
  readonly hidden?: boolean;
  /** Supported variants; empty means any variant. */
  readonly variants: readonly string[];
}

export interface ScheduleInput {
  readonly kind: ScheduleKind;
  readonly now: Date;
  readonly timeZone: string;
  /** The adapter's unmodified result for the same session and source. */
  readonly quota: Parameters<typeof evaluateQuota>[0];
  readonly current: ModelRefInput | null;
  /** The model the request resolves to; the baseline for a single-request override. */
  readonly requestModel: ModelRefInput | null;
  /** Null when no catalog is available; then no candidate can be validated. */
  readonly catalog: readonly CatalogEntry[] | null;
  readonly rules: readonly ScheduleRule[];
  /** Applied only when every enabled rule is definitely false. */
  readonly fallback: ModelRefInput | null;
}

export type DecisionSource = "skipped" | "rule" | "unknown" | "fallback";

export type DecisionReason =
  | "not_primary"
  | "rule_matched"
  | "unknown_anchored"
  | "all_false"
  /** A candidate's id, providerID or variant is missing or blank. */
  | "blank_target"
  | "catalog_unavailable"
  | "catalog_ambiguous"
  | "target_missing"
  | "target_disabled"
  | "target_variant_unsupported";

export interface RuleVisit {
  readonly id: string;
  readonly outcome: ConditionOutcome;
}

export interface ScheduleDecision {
  /** The request kind that was decided for. */
  readonly kind: ScheduleKind;
  /** Where the candidate came from. */
  readonly source: DecisionSource;
  /** Why the target, or the hold, was chosen. */
  readonly reason: DecisionReason;
  /** The rule that supplied the candidate or anchored the hold; null for skip and fallback. */
  readonly ruleID: string | null;
  /**
   * Enabled rules in order, up to and including the first definite hit.
   * Each outcome is this decision's own copy; it shares nothing with another decision.
   */
  readonly visited: readonly RuleVisit[];
  /** Persistent suggestion: a validated exact model, or null to keep the session's model. */
  readonly target: ModelRefInput | null;
  /** The target is hidden from the picker; its real-machine switchability is unproven. */
  readonly targetHidden: boolean;
  /** Whether the target differs from `current`; a null current never counts as unchanged. */
  readonly wouldChange: boolean;
  /**
   * The target when it shares `requestModel`'s provider and differs from it; else null.
   * Equal to `target` in value, but never the same object.
   */
  readonly requestOverride: ModelRefInput | null;
}

const TRUE: ConditionOutcome = { status: "true" };
const FALSE: ConditionOutcome = { status: "false" };
const unknown = (reason: ConditionUnknownReason): ConditionOutcome => ({ status: "unknown", reason });
/** Named so the variant normalization reads as a rule, not a string comparison. */
const DEFAULT_VARIANT = "default";

interface Context {
  readonly now: Date;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly quota: ScheduleInput["quota"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isNonBlank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** A rule-shaped object with a string id; the condition itself judges malformed shapes unknown. */
const isRule = (value: unknown): value is ScheduleRule => isRecord(value) && typeof value.id === "string";

function evaluateCondition(condition: unknown, ctx: Context): ConditionOutcome {
  if (!isRecord(condition)) return unknown("invalid_condition");
  switch (condition.kind) {
    case "time":
      try {
        return matchesTimeWindow(ctx.now, ctx.timeZone, condition.window as TimeWindow) ? TRUE : FALSE;
      } catch {
        return unknown("invalid_time");
      }
    case "quota": {
      const evaluation = evaluateQuota(
        ctx.quota,
        condition.providerID as string,
        ctx.nowMs,
        condition.minimumPercent as number,
      );
      if (evaluation.status === "unknown") return unknown(evaluation.reason);
      return evaluation.status === "sufficient" ? TRUE : FALSE;
    }
    case "all":
    case "any":
      return combine(condition.kind, condition.of, ctx);
    case "not": {
      const outcome = evaluateCondition(condition.of, ctx);
      if (outcome.status === "unknown") return outcome;
      return outcome.status === "true" ? FALSE : TRUE;
    }
    default:
      return unknown("invalid_condition");
  }
}

/** `all` stops at a false child and `any` at a true one; otherwise the first unknown child decides. */
function combine(kind: "all" | "any", children: unknown, ctx: Context): ConditionOutcome {
  if (!Array.isArray(children) || children.length === 0) return unknown("empty_composition");
  const stopsOn = kind === "all" ? FALSE : TRUE;
  const whenAllDecided = kind === "all" ? TRUE : FALSE;
  let firstUnknown: ConditionOutcome | null = null;
  for (const child of children) {
    const outcome = evaluateCondition(child, ctx);
    if (outcome.status === stopsOn.status) return outcome;
    if (outcome.status === "unknown" && firstUnknown === null) firstUnknown = outcome;
  }
  return firstUnknown ?? whenAllDecided;
}

/** A fresh ref with `default` normalized to omitted, carrying only the known keys. */
function normalize(ref: ModelRefInput): ModelRefInput {
  const { id, providerID, variant } = ref;
  return variant === undefined || variant === DEFAULT_VARIANT
    ? { id, providerID }
    : { id, providerID, variant };
}

function sameModel(a: ModelRefInput, b: ModelRefInput): boolean {
  return a.id === b.id && a.providerID === b.providerID && a.variant === b.variant;
}

type TargetCheck =
  | { readonly ok: true; readonly hidden: boolean }
  | { readonly ok: false; readonly reason: DecisionReason };

/** Exact provider and model match; an invalid candidate is never replaced. */
function checkTarget({ id, providerID, variant }: ModelRefInput, catalog: readonly CatalogEntry[] | null): TargetCheck {
  if (!isNonBlank(id) || !isNonBlank(providerID) || (variant !== undefined && !isNonBlank(variant))) {
    return { ok: false, reason: "blank_target" };
  }
  if (catalog === null) return { ok: false, reason: "catalog_unavailable" };
  const matches = catalog.filter((entry) => entry.providerID === providerID && entry.id === id);
  if (matches.length === 0) return { ok: false, reason: "target_missing" };
  if (matches.length > 1) return { ok: false, reason: "catalog_ambiguous" };
  const [entry] = matches;
  if (entry.enabled !== true) return { ok: false, reason: "target_disabled" };
  const supported = entry.variants;
  if (variant !== undefined && supported.length > 0 && !supported.includes(variant)) {
    return { ok: false, reason: "target_variant_unsupported" };
  }
  return { ok: true, hidden: entry.hidden === true };
}

/**
 * Decides the model for one request without side effects. See the module
 * comment for the selection, catalog and override rules.
 */
export function decideSchedule(input: ScheduleInput): ScheduleDecision {
  if (input.kind !== "primary") {
    return {
      kind: input.kind,
      source: "skipped",
      reason: "not_primary",
      ruleID: null,
      visited: [],
      target: null,
      targetHidden: false,
      wouldChange: false,
      requestOverride: null,
    };
  }
  if (!Array.isArray(input.rules)) throw new TypeError("scheduling: rules must be an array");
  if (input.catalog !== null && !Array.isArray(input.catalog)) {
    throw new TypeError("scheduling: catalog must be an array or null");
  }

  const ctx: Context = {
    now: input.now,
    nowMs: input.now instanceof Date ? input.now.getTime() : Number.NaN,
    timeZone: input.timeZone,
    quota: input.quota,
  };

  const visited: RuleVisit[] = [];
  let hit: ScheduleRule | null = null;
  let anchor: ScheduleRule | null = null;
  for (const rule of input.rules) {
    if (!isRule(rule)) {
      throw new TypeError("scheduling: each rule must be an object with a string id");
    }
    if (rule.enabled !== true) continue;
    const outcome = evaluateCondition(rule.when, ctx);
    // A fresh copy: `outcome` may be a shared constant, and a JavaScript caller can write through `readonly`.
    visited.push({ id: rule.id, outcome: { ...outcome } });
    if (outcome.status === "true") {
      hit = rule;
      break;
    }
    if (outcome.status === "unknown" && anchor === null) anchor = rule;
  }

  let source: DecisionSource;
  let reason: DecisionReason;
  let ruleID: string | null;
  let action: ModelRefInput | null;
  if (hit) {
    source = "rule";
    reason = "rule_matched";
    ruleID = hit.id;
    action = hit.then;
  } else if (anchor) {
    source = "unknown";
    reason = "unknown_anchored";
    ruleID = anchor.id;
    action = null;
  } else {
    source = "fallback";
    reason = "all_false";
    ruleID = null;
    action = input.fallback;
  }

  let target: ModelRefInput | null = null;
  let targetHidden = false;
  if (action != null) {
    target = normalize(action);
    const check = checkTarget(target, input.catalog);
    if (check.ok) targetHidden = check.hidden;
    else {
      reason = check.reason;
      target = null;
    }
  }

  const current = isRecord(input.current) ? normalize(input.current) : null;
  const request = isRecord(input.requestModel) ? normalize(input.requestModel) : null;
  // A copy of the target, so a caller's writes to either never reach the other.
  const requestOverride =
    target !== null && request !== null && target.providerID === request.providerID && !sameModel(target, request)
      ? { ...target }
      : null;

  return {
    kind: input.kind,
    source,
    reason,
    ruleID,
    visited,
    target,
    targetHidden,
    wouldChange: target !== null && (current === null || !sameModel(target, current)),
    requestOverride,
  };
}
