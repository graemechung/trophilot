import { localInfo, type LocalInfo } from "./policy/time";
import type { ProviderSnapshot, QuotaRow, QuotaSnapshotSuccess } from "./quota";
import {
  TEAM_PERIODS,
  TEAM_PROVIDERS,
  type NumericOperator,
  type TeamCondition,
  type TeamConfig,
  type TeamPeriod,
  type TeamPresetName,
  type TeamProvider,
  type TeamSource,
  type WindowState,
} from "./presets";

/**
 * Team policy, version 3: the facts a decision reads and the three-valued
 * decision itself. Pure. A quota snapshot, an instant and a trigger's task
 * state go in; a recommendation and its proof come out. Nothing here reads
 * the host, a prompt, a tool argument or a credential, and nothing is kept.
 *
 * Three values throughout: a condition that lacks fresh, valid evidence is
 * `unknown`, which is neither true nor false.
 */

type ThreeValued = true | false | "unknown";
type Freshness = "fresh" | "stale" | "error" | "unknown";

/** Fixed window lengths. A provider's own start is preferred over them. */
const WINDOW_LENGTH_MS = {
  five_hour: 5 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
} as const satisfies Record<TeamPeriod, number>;
/** Proof bounds: unknown node ids per rule, and rules, in one proof. */
export const MAX_UNKNOWN_NODES = 16;
export const MAX_UNKNOWN_RULES = 16;

/** A window state supplied by a test in place of what a quota row shows. */
export interface TeamExplicitWindow {
  readonly state: WindowState;
  readonly resetsAt?: string;
}
export type TeamWindows = Partial<
  Record<TeamProvider, Partial<Record<"five_hour", TeamExplicitWindow>>>
>;

/**
 * What the call that asks for a decision carries, beyond the instant.
 * `normalTask` is `true` when the trigger carries an ordinary task, `false`
 * when it carries none, and `"unknown"` when that was not read. The runtime
 * never reads a prompt or a tool argument to learn it.
 */
export interface TeamTrigger {
  readonly normalTask: boolean | "unknown";
  /** Tests only: production reads window state from quota rows. */
  readonly windows?: TeamWindows;
}

/** One rule skipped for an unknown condition, with the nodes that were unknown. */
export interface TeamUnknownRule {
  readonly ruleId: string;
  readonly nodeIds: readonly string[];
}

/** Why a version 3 decision is what it is. */
export interface TeamProof {
  /** The rule that decided, or `null` for a fallback or a hold on unknown conditions. */
  readonly rule: {
    readonly id: string;
    readonly action: "select" | "observe";
    readonly preset: TeamPresetName | null;
  } | null;
  /** Every rule skipped for an unknown condition, in order. */
  readonly unknown: readonly TeamUnknownRule[];
  /** True only where a write may follow: a winner no earlier rule left unknown, or the fallback. */
  readonly authorized: boolean;
  readonly task: "unknown" | "normal" | "none";
}

/** A policy decision of either version. Version 2 carries no `ruleId` or `proof`. */
export interface Decision {
  /** A logical preset, only where the decision is authorized to name one. */
  readonly preset?: string;
  readonly reason: string;
  /** The deciding rule, the earliest rule left unknown, or `null` for the fallback. */
  readonly ruleId?: string | null;
  readonly proof?: TeamProof;
}

interface TeamWindow {
  readonly state: WindowState;
  readonly resetsAt: string | null;
  readonly windowStartedAt: string | null;
}

interface TeamRecord {
  readonly provider: TeamProvider;
  readonly period: TeamPeriod;
  readonly freshness: Freshness;
  /** A row for exactly this provider and period was found and is usable. */
  readonly present: boolean;
  readonly remainingPercent: number | null;
  readonly window: TeamWindow;
  readonly pacing: { readonly startedAt: string; readonly resetsAt: string } | null;
}

/** A record whose every leaf may be read: fresh, present and a valid percent. */
interface UsableRecord extends TeamRecord {
  readonly freshness: "fresh";
  readonly present: true;
  readonly remainingPercent: number;
}

/** Everything one decision reads, built once from one instant. */
export interface TeamFacts {
  readonly nowMs: number;
  readonly clock: LocalInfo;
  readonly hasNormalTask: boolean | "unknown";
  /** Keyed by `teamRecordKey`. One record per provider and period, absent evidence included. */
  readonly records: ReadonlyMap<string, TeamRecord>;
}

export const teamRecordKey = ({ provider, period }: TeamSource) => `${provider}|${period}`;

const unknownWindow = (): TeamWindow => ({ state: "unknown", resetsAt: null, windowStartedAt: null });
const instant = (value: string | undefined): number | null => {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};
const iso = (ms: number): string | null => {
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
};
const validPercent = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0 && value <= 100;
const minutesOfTime = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const compare = (left: number, op: NumericOperator, right: number): boolean =>
  op === "lt" ? left < right : op === "lte" ? left <= right : op === "gt" ? left > right : left >= right;

/** A row that may stand for a period's remaining quota. */
function isCandidateRow(row: QuotaRow): boolean {
  if (row.text === "Unlimited") return false;
  if (row.type === "usage" || row.type === "balance" || row.type === "status") return false;
  if (row.type === "budget") return row.percentRemaining !== undefined;
  return row.type === "quota" || row.percentRemaining !== undefined;
}

/**
 * The whole row that stands for a period: the candidate with the least
 * remaining quota, the smaller id breaking a tie. One candidate with an
 * invalid percent or lost freshness poisons the period. Rechecking a
 * snapshot must never silently shrink its candidate set.
 */
function selectRow(rows: readonly QuotaRow[], source: TeamSource, nowMs: number, recent: (ms?: number) => boolean) {
  const candidates = rows.filter((row) =>
    row.providerId === source.provider && row.window === source.period && isCandidateRow(row));
  if (candidates.length === 0) return { row: undefined, unusable: false, candidates };
  if (candidates.some((row) => !usable(row, nowMs, recent) || !validPercent(row.percentRemaining))) {
    return { row: undefined, unusable: true, candidates };
  }
  const valid = candidates.filter(
    (row): row is QuotaRow & { percentRemaining: number } => validPercent(row.percentRemaining),
  );
  const row = valid.reduce((best, current) =>
    current.percentRemaining < best.percentRemaining ||
      (current.percentRemaining === best.percentRemaining && current.id < best.id)
      ? current : best);
  return { row: row as QuotaRow | undefined, unusable: false, candidates };
}

function providerFreshness(
  provider: ProviderSnapshot | undefined,
  nowMs: number,
  maxAgeMs: number,
): Freshness {
  if (provider === undefined) return "unknown";
  if (provider.error !== undefined) return "error";
  const { okAtMs } = provider;
  if (okAtMs === undefined || !Number.isSafeInteger(okAtMs) || okAtMs < 0 || okAtMs > nowMs) return "unknown";
  if (nowMs - okAtMs > maxAgeMs) return "stale";
  return "fresh";
}

// The same row checks version 2 applies: nothing observed in the future or
// too old, nothing already expired, reset or started ahead of this instant.
function usable(
  row: QuotaRow,
  nowMs: number,
  recent: (ms?: number) => boolean,
): boolean {
  return (row.observedAtMs === undefined || recent(row.observedAtMs)) &&
    (row.expiresAtMs === undefined || row.expiresAtMs > nowMs) &&
    (row.resetsAt === undefined || Date.parse(row.resetsAt) > nowMs) &&
    (row.windowStartedAt === undefined || Date.parse(row.windowStartedAt) <= nowMs);
}

/** A window derived from a row: only a fresh row with a reset still ahead has one. */
function productionWindow(period: TeamPeriod, row: QuotaRow, fresh: boolean, nowMs: number): TeamWindow {
  if (!fresh) return unknownWindow();
  const { resetsAt } = row;
  const resetMs = instant(resetsAt);
  // No reset ahead is a known unknown window, not missing evidence.
  if (resetsAt === undefined || resetMs === null || resetMs <= nowMs) return unknownWindow();
  // The provider's own start is preferred; the fixed length derives one.
  const startMs = instant(row.windowStartedAt) ?? resetMs - WINDOW_LENGTH_MS[period];
  return { state: "active", resetsAt, windowStartedAt: iso(startMs) };
}

function explicitWindow(input: TeamExplicitWindow, nowMs: number): TeamWindow {
  if (input.state === "inactive-confirmed") {
    return { state: "inactive-confirmed", resetsAt: input.resetsAt ?? null, windowStartedAt: null };
  }
  if (input.state === "unknown") return unknownWindow();
  const resetMs = instant(input.resetsAt);
  if (resetMs === null || resetMs <= nowMs) return unknownWindow();
  return { state: "active", resetsAt: input.resetsAt ?? null, windowStartedAt: null };
}

/**
 * The window a pacing comparison may use. Null whenever the dates do not
 * describe one window this instant is inside: a provider start that is
 * invalid, not before the reset, or still ahead never falls back to a
 * derived one.
 */
function pacingWindow(
  period: TeamPeriod,
  resetsAt: string | null,
  windowStartedAt: string | null,
  nowMs: number,
): { startedAt: string; resetsAt: string } | null {
  if (resetsAt === null || resetsAt === "") return null;
  const endMs = instant(resetsAt);
  if (endMs === null || endMs <= nowMs) return null;
  let startMs: number;
  if (windowStartedAt !== null) {
    startMs = instant(windowStartedAt) ?? Number.NaN;
    if (!(startMs < endMs) || startMs > nowMs) return null;
  } else {
    startMs = endMs - WINDOW_LENGTH_MS[period];
    if (startMs > nowMs) return null;
  }
  const startedAt = iso(startMs);
  const endsAt = iso(endMs);
  return startedAt !== null && endsAt !== null ? { startedAt, resetsAt: endsAt } : null;
}

/** One window for the whole period: every candidate must name the same dates. */
function aggregatePacing(
  period: TeamPeriod,
  candidates: readonly QuotaRow[],
  nowMs: number,
): { startedAt: string; resetsAt: string } | null {
  if (candidates.length === 0) return null;
  const spans = new Set(candidates.map((row) => `${row.resetsAt ?? ""}|${row.windowStartedAt ?? ""}`));
  if (spans.size > 1) return null;
  const first = candidates[0];
  return pacingWindow(period, first.resetsAt ?? null, first.windowStartedAt ?? null, nowMs);
}

const healthy = (record: TeamRecord | undefined): record is UsableRecord =>
  record !== undefined && record.freshness === "fresh" && record.present &&
  record.remainingPercent !== null && validPercent(record.remainingPercent);

/**
 * How many points of quota are ahead of the pace: what remains less what
 * an even spend would have left at this instant.
 */
function pacingSurplus(record: TeamRecord | undefined, nowMs: number): number | null {
  if (!healthy(record) || record.pacing === null) return null;
  const startMs = instant(record.pacing.startedAt);
  const endMs = instant(record.pacing.resetsAt);
  if (startMs === null || endMs === null || !(startMs < endMs) || nowMs < startMs || nowMs >= endMs) {
    return null;
  }
  const surplus = record.remainingPercent - 100 * (endMs - nowMs) / (endMs - startMs);
  return Number.isFinite(surplus) ? surplus : null;
}

function buildRecord(
  source: TeamSource,
  provider: ProviderSnapshot | undefined,
  maxAgeMs: number,
  nowMs: number,
  recent: (ms?: number) => boolean,
  explicit: TeamExplicitWindow | undefined,
): TeamRecord {
  const freshness = providerFreshness(provider, nowMs, maxAgeMs);
  const { row, unusable, candidates } = selectRow(provider?.rows ?? [], source, nowMs, recent);
  const base = { ...source, freshness };
  if (explicit) {
    return {
      ...base,
      present: row !== undefined,
      remainingPercent: row?.percentRemaining ?? null,
      window: explicitWindow(explicit, nowMs),
      pacing: null,
    };
  }
  const present = row !== undefined && !unusable;
  return {
    ...base,
    present,
    remainingPercent: unusable ? null : row?.percentRemaining ?? null,
    window: row && present ? productionWindow(source.period, row, freshness === "fresh", nowMs)
      : unknownWindow(),
    pacing: row && present && freshness === "fresh" ? aggregatePacing(source.period, candidates, nowMs)
      : null,
  };
}

/** One record for every provider and period the policy can name, known or not. */
export function buildTeamFacts(
  config: TeamConfig,
  quota: QuotaSnapshotSuccess | undefined,
  nowMs: number,
  trigger: TeamTrigger,
): TeamFacts {
  const { maxAgeMs } = config;
  const recent = (ms: number | undefined): boolean =>
    ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms <= nowMs && nowMs - ms <= maxAgeMs;
  // As for version 2: a stale snapshot is no evidence, and an excluded
  // provider has no structured row identity (a duplicate may already have
  // been dropped), so one surviving match cannot be trusted as the whole set.
  const read = quota?.ok ? quota : undefined;
  const snapshot = read && recent(read.snapshot.generatedAtMs) ? read : undefined;
  const records = new Map<string, TeamRecord>();
  for (const provider of TEAM_PROVIDERS) {
    const excluded = snapshot?.exclusions.some((entry) => entry.providerId === provider) === true;
    const found = snapshot && !excluded
      ? snapshot.providers.filter((item) => item.providerId === provider)
      : [];
    const source = found.length === 1 ? found[0] : undefined;
    for (const period of TEAM_PERIODS) {
      const explicit = period === "five_hour" ? trigger.windows?.[provider]?.five_hour : undefined;
      records.set(
        teamRecordKey({ provider, period }),
        buildRecord({ provider, period }, source, maxAgeMs, nowMs, recent, explicit),
      );
    }
  }
  return {
    nowMs,
    clock: localInfo(new Date(nowMs), config.timeZone),
    hasNormalTask: trigger.normalTask,
    records,
  };
}

/** Whether any enabled rule reads quota: only then is a snapshot needed. */
export function teamNeedsQuota(config: TeamConfig): boolean {
  const needs = (node: TeamCondition): boolean =>
    node.type === "all" || node.type === "any" ? node.children.some(needs)
    : node.type === "not" ? needs(node.child)
    : "source" in node;
  return config.rules.some((rule) => rule.enabled && needs(rule.when));
}

const recordOf = (node: { readonly source: TeamSource }, facts: TeamFacts): TeamRecord | undefined =>
  facts.records.get(teamRecordKey(node.source));

type Results = Map<TeamCondition, ThreeValued>;

function resetBy(
  node: Extract<TeamCondition, { type: "reset-by" }>,
  record: TeamRecord | undefined,
  facts: TeamFacts,
): ThreeValued {
  if (!healthy(record) || record.window.resetsAt === null) return "unknown";
  const resetMs = instant(record.window.resetsAt);
  if (resetMs === null || !(resetMs > facts.nowMs)) return "unknown";
  let local: LocalInfo;
  try {
    local = localInfo(new Date(resetMs), facts.clock.timeZone);
  } catch {
    return "unknown";
  }
  // A reset on another local day is definitely not by this cutoff today.
  if (local.date !== facts.clock.date) return false;
  // The whole cutoff minute counts: 19:00:59 is still within 19:00.
  return local.minutesOfDay <= minutesOfTime(node.time);
}

function evaluate(node: TeamCondition, facts: TeamFacts, results: Results): ThreeValued {
  switch (node.type) {
    case "all":
    case "any": {
      // A definite child settles the group; the rest are not evaluated.
      const settles = node.type === "all" ? false : true;
      let anyUnknown = false;
      for (const child of node.children) {
        const value = walk(child, facts, results);
        if (value === settles) return settles;
        if (value === "unknown") anyUnknown = true;
      }
      return anyUnknown ? "unknown" : !settles;
    }
    case "not": {
      const inner = walk(node.child, facts, results);
      return inner === "unknown" ? "unknown" : !inner;
    }
    case "weekday":
      return node.days.includes(facts.clock.isoWeekday);
    case "time-range": {
      const end = node.end === "24:00" ? 1440 : minutesOfTime(node.end);
      return facts.clock.minutesOfDay >= minutesOfTime(node.start) && facts.clock.minutesOfDay < end;
    }
    case "normal-task":
      return facts.hasNormalTask === "unknown" ? "unknown" : facts.hasNormalTask === node.value;
    case "remaining": {
      const record = recordOf(node, facts);
      return healthy(record) ? compare(record.remainingPercent, node.op, node.value) : "unknown";
    }
    case "pacing-surplus": {
      const surplus = pacingSurplus(recordOf(node, facts), facts.nowMs);
      return surplus === null ? "unknown" : compare(surplus, node.op, node.value);
    }
    case "window-state": {
      const record = recordOf(node, facts);
      if (!healthy(record)) return "unknown";
      const state = record.window.state;
      // A full window whose state is unknown is a definite fact, not a gap.
      if (node.value === "unknown") return state === "unknown";
      return state === "unknown" ? "unknown" : state === node.value;
    }
    case "reset-by":
      return resetBy(node, recordOf(node, facts), facts);
  }
}

function walk(node: TeamCondition, facts: TeamFacts, results: Results): ThreeValued {
  const known = results.get(node);
  if (known !== undefined) return known;
  const value = evaluate(node, facts, results);
  results.set(node, value);
  return value;
}

/** The unknown nodes of one rule, in pre-order, among those evaluated. */
function unknownIds(node: TeamCondition, results: Results, ids: string[] = []): string[] {
  if (ids.length < MAX_UNKNOWN_NODES && results.get(node) === "unknown") ids.push(node.id);
  if (node.type === "all" || node.type === "any") {
    for (const child of node.children) unknownIds(child, results, ids);
  } else if (node.type === "not") {
    unknownIds(node.child, results, ids);
  }
  return ids;
}

function evaluateRule(when: TeamCondition, facts: TeamFacts): { value: ThreeValued; unknown: string[] } {
  const results: Results = new Map();
  const value = walk(when, facts, results);
  return { value, unknown: value === "unknown" ? unknownIds(when, results) : [] };
}

/**
 * The version 3 decision. Rules are read in order: a disabled rule is
 * skipped, a rule whose condition is unknown is skipped and remembered, and
 * the first true rule decides. An observe decides nothing to write. A select
 * that follows an unknown rule is reported with its proof and never
 * authorizes a write (stricter than the legacy grace period). With no true
 * rule, the earliest unknown holds; only when every enabled rule is
 * definitively false does the fallback decide.
 */
export function decideTeam(
  config: TeamConfig,
  nowMs: number,
  quota: QuotaSnapshotSuccess | undefined,
  trigger: TeamTrigger,
): Decision {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return { reason: "invalid time" };
  let facts: TeamFacts;
  try {
    facts = buildTeamFacts(config, quota, nowMs, trigger);
  } catch {
    // A valid JS instant may still fall outside the policy's local CE range.
    return { reason: "invalid time" };
  }
  const task: TeamProof["task"] = facts.hasNormalTask === "unknown" ? "unknown"
    : facts.hasNormalTask ? "normal" : "none";
  const unknown: TeamUnknownRule[] = [];
  for (const rule of config.rules) {
    if (!rule.enabled) continue;
    const { value, unknown: nodeIds } = evaluateRule(rule.when, facts);
    if (value === "unknown") {
      if (unknown.length < MAX_UNKNOWN_RULES) unknown.push({ ruleId: rule.id, nodeIds });
      continue;
    }
    if (value === false) continue;
    if (rule.then.type === "observe") {
      return {
        reason: "observed",
        ruleId: rule.id,
        proof: { rule: { id: rule.id, action: "observe", preset: null }, unknown, authorized: false, task },
      };
    }
    const preset = rule.then.preset;
    if (unknown.length > 0) {
      return {
        reason: "earlier unknown",
        ruleId: rule.id,
        proof: { rule: { id: rule.id, action: "select", preset }, unknown, authorized: false, task },
      };
    }
    return {
      preset,
      reason: "rule matched",
      ruleId: rule.id,
      proof: { rule: { id: rule.id, action: "select", preset }, unknown, authorized: true, task },
    };
  }
  // An unknown rule was never settled by a definite one: hold on the earliest.
  if (unknown.length > 0) {
    return {
      reason: "condition unknown",
      ruleId: unknown[0].ruleId,
      proof: { rule: null, unknown, authorized: false, task },
    };
  }
  return {
    preset: config.fallback.preset,
    reason: "fallback",
    ruleId: null,
    proof: { rule: null, unknown, authorized: true, task },
  };
}
