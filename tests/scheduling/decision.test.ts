import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import type { ModelRefInput } from "../../src/host";
import type { BackendStateQuota } from "../../src/index";
import {
  decideSchedule,
  type CatalogEntry,
  type Condition,
  type ConditionOutcome,
  type ConditionUnknownReason,
  type ScheduleDecision,
  type ScheduleInput,
  type ScheduleRule,
} from "../../src/scheduling";
import {
  readQuotaSnapshot,
  type ProviderSnapshot,
  type QuotaSnapshot,
  type QuotaSnapshotSuccess,
} from "../../src/quota";
import type { TimeWindow } from "../../src/policy/time";

/**
 * Synthetic inputs only: no plugin, host, credentials, config or network, and
 * no model switch. Every expectation below is written out by hand from the
 * contracts documented in `src/scheduling.ts` and `src/policy/`; nothing is
 * derived by running a second implementation.
 * Quota fixtures are real typed results (the adapter's success shape, its
 * failures and `BackendStateQuota`), including a few produced by the real
 * `readQuotaSnapshot` adapter in front of a fake RPC.
 */

const SHANGHAI = "Asia/Shanghai";
/** Monday 12:30 in Shanghai, 04:30 UTC. */
const NOW_MS = Date.parse("2026-12-21T04:30:00Z");
const NOW = new Date(NOW_MS);
const MAX_AGE_MS = 300_000;
const PROVIDER = "zhipuai-coding-plan";
const OTHER_PROVIDER = "openai";
const workdays = [1, 2, 3, 4, 5];
/** Weekdays 12:00–14:00: true at NOW. */
const NOON: TimeWindow = { days: workdays, start: 12 * 60, end: 14 * 60 };
/** Weekdays 18:00–24:00: false at NOW. */
const EVENING: TimeWindow = { days: workdays, start: 18 * 60, end: 1440 };

const YES: Condition = { kind: "time", window: NOON };
const NO: Condition = { kind: "time", window: EVENING };
/** A provider without a quota mapping is unknown under every balance. */
const MAYBE: Condition = { kind: "quota", providerID: "unmapped-provider", minimumPercent: 0 };
const quotaAt = (minimumPercent: number): Condition => ({ kind: "quota", providerID: PROVIDER, minimumPercent });

const GLM_54: ModelRefInput = { providerID: PROVIDER, id: "glm-5.4" };
const GLM_54_HIGH: ModelRefInput = { providerID: PROVIDER, id: "glm-5.4", variant: "high" };
/** Enabled but hidden from the picker; no variant list. */
const GLM_55: ModelRefInput = { providerID: PROVIDER, id: "glm-5.5" };
/** Disabled. */
const GLM_47: ModelRefInput = { providerID: PROVIDER, id: "glm-4.7" };
const GPT_5: ModelRefInput = { providerID: OTHER_PROVIDER, id: "gpt-5" };

const CATALOG: readonly CatalogEntry[] = [
  { providerID: PROVIDER, id: "glm-5.4", enabled: true, variants: ["high", "default"] },
  { providerID: PROVIDER, id: "glm-5.5", enabled: true, hidden: true, variants: [] },
  { providerID: PROVIDER, id: "glm-4.7", enabled: false, variants: [] },
  { providerID: OTHER_PROVIDER, id: "gpt-5", enabled: true, variants: [] },
];

function zhipuProvider(percentRemaining = 40): ProviderSnapshot {
  return {
    providerId: "zhipu",
    label: "Zhipu Coding Plan",
    rows: [
      {
        id: "zhipu.five_hour",
        providerId: "zhipu",
        account: "account-synthetic",
        label: "5h limit",
        type: "quota",
        method: "remote_api",
        authority: "provider_reported",
        window: "five_hour",
        prominence: "primary",
        percentRemaining,
        observedAtMs: NOW_MS - 1000,
        resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
      },
    ],
    okAtMs: NOW_MS - 1000,
    refreshing: false,
  };
}

function snapshot(providers: ProviderSnapshot[]): QuotaSnapshot {
  return {
    version: 6,
    providers,
    resetNotices: [],
    generatedAtMs: NOW_MS - 500,
    serverId: "server-synthetic",
    revision: 1,
  };
}

/** The adapter's success shape, hand-built and fully typed, judged at NOW. */
function quotaOK(percentRemaining = 40, overrides: Partial<QuotaSnapshotSuccess> = {}): QuotaSnapshotSuccess {
  const provider = zhipuProvider(percentRemaining);
  return {
    ok: true,
    snapshot: snapshot([provider]),
    providers: [provider],
    requested: { maxAgeMs: MAX_AGE_MS, nowMs: NOW_MS },
    exclusions: [],
    ...overrides,
  };
}

const QUOTA = quotaOK();

const rule = (id: string, when: Condition, then: ModelRefInput | null, enabled = true): ScheduleRule => ({
  id,
  enabled,
  when,
  then,
});

function decide(overrides: Partial<ScheduleInput> = {}): ScheduleDecision {
  return decideSchedule({
    kind: "primary",
    now: NOW,
    timeZone: SHANGHAI,
    quota: QUOTA,
    current: GLM_54,
    requestModel: GLM_54,
    catalog: CATALOG,
    rules: [],
    fallback: null,
    ...overrides,
  });
}

type Expectation = Pick<ScheduleDecision, "source" | "reason" | "ruleID" | "target" | "wouldChange"> &
  Partial<ScheduleDecision>;

/** A hand-written expectation for a primary request; only what differs from a plain hold is named. */
function expected(e: Expectation): ScheduleDecision {
  return { kind: "primary", visited: [], targetHidden: false, requestOverride: null, ...e };
}

const T: ConditionOutcome = { status: "true" };
const F: ConditionOutcome = { status: "false" };
const U = (reason: ConditionUnknownReason): ConditionOutcome => ({ status: "unknown", reason });
const visit = (id: string, outcome: ConditionOutcome) => ({ id, outcome });
/** The visited trace when the first rule is false and the second supplies the candidate. */
const UP_TO_R2 = [visit("r1", F), visit("r2", T)];

describe("request kinds", () => {
  test("only primary is scheduled; title, generate and compaction keep their kind and skip", () => {
    const rules = [rule("r1", YES, GPT_5)];
    for (const kind of ["title", "generate", "compaction"] as const) {
      expect(decide({ kind, rules, fallback: GPT_5 }), kind).toEqual({
        kind,
        source: "skipped",
        reason: "not_primary",
        ruleID: null,
        visited: [],
        target: null,
        targetHidden: false,
        wouldChange: false,
        requestOverride: null,
      });
    }
    expect(decide({ rules })).toEqual(
      expected({
        source: "rule",
        reason: "rule_matched",
        ruleID: "r1",
        visited: [visit("r1", T)],
        target: GPT_5,
        wouldChange: true,
      }),
    );
  });

  test("a skipped request consults nothing, even when every input would fail", () => {
    const decision = decide({
      kind: "title",
      now: new Date("not a date"),
      timeZone: "Mars/Olympus_Mons",
      quota: { requested: false },
      rules: [rule("r1", YES, GPT_5)],
    });
    expect(decision.visited).toEqual([]);
    expect(decision.source).toBe("skipped");
  });
});

describe("conditions", () => {
  const outcomeOf = (when: Condition, overrides: Partial<ScheduleInput> = {}): ConditionOutcome => {
    const decision = decide({ ...overrides, rules: [rule("r", when, null)] });
    expect(decision.visited).toHaveLength(1);
    return decision.visited[0].outcome;
  };

  test("time windows reuse matchesTimeWindow at the injected instant and zone: closed at start, open at end", () => {
    expect(outcomeOf(YES)).toEqual(T);
    expect(outcomeOf(NO)).toEqual(F);
    const shanghai = (wall: string) => new Date(`${wall}+08:00`);
    const table = [
      ["2026-12-21T11:59:59", F],
      ["2026-12-21T12:00:00", T],
      ["2026-12-21T13:59:59", T],
      ["2026-12-21T14:00:00", F],
      ["2026-12-20T12:30:00", F], // Sunday
    ] as const;
    for (const [wall, outcome] of table) {
      expect(outcomeOf(YES, { now: shanghai(wall) }), wall).toEqual(outcome);
    }
    // The same instant is 04:30 in UTC, before noon.
    expect(outcomeOf(YES, { timeZone: "UTC" })).toEqual(F);
    // A window over midnight follows the wall clock: 12:30 Shanghai is 04:30 UTC, inside 04:00–05:00.
    expect(outcomeOf({ kind: "time", window: { start: 4 * 60, end: 5 * 60 } }, { timeZone: "UTC" })).toEqual(T);
  });

  test("quota thresholds reuse evaluateQuota: sufficient is true, insufficient is false, the boundary is sufficient", () => {
    expect(outcomeOf(quotaAt(20))).toEqual(T);
    expect(outcomeOf(quotaAt(50))).toEqual(F);
    expect(outcomeOf(quotaAt(40))).toEqual(T);
    expect(outcomeOf(quotaAt(40.0001))).toEqual(F);
    expect(outcomeOf(quotaAt(0), { quota: quotaOK(0) })).toEqual(F); // zero balance is insufficient
  });

  test("quota unknowns keep evaluateQuota's exact reasons, judged at the injected instant", () => {
    expect(outcomeOf({ kind: "quota", providerID: "openai", minimumPercent: 20 })).toEqual(U("unknown_provider"));
    expect(outcomeOf(quotaAt(20), { quota: { requested: false } })).toEqual(U("not_requested"));
    expect(outcomeOf(quotaAt(20), { quota: { ok: false, reason: "stale" } })).toEqual(U("read_failed"));
    expect(outcomeOf(quotaAt(Number.NaN))).toEqual(U("invalid_input"));
    expect(
      outcomeOf(quotaAt(20), {
        quota: quotaOK(40, { exclusions: [{ providerId: "zhipu", reasons: ["row zhipu.five_hour: stale"] }] }),
      }),
    ).toEqual(U("target_excluded"));
    // The same evidence is sufficient up to the receipt's max age and stale one millisecond later.
    expect(outcomeOf(quotaAt(20), { now: new Date(NOW_MS + MAX_AGE_MS - 1000) })).toEqual(T);
    expect(outcomeOf(quotaAt(20), { now: new Date(NOW_MS + MAX_AGE_MS - 999) })).toEqual(U("stale"));
    // A judgement instant before the receipt is not accepted either.
    expect(outcomeOf(quotaAt(20), { now: new Date(NOW_MS - 1) })).toEqual(U("invalid_receipt"));
  });

  test("typed results from the real adapter are consumed as-is, in every BackendStateQuota shape", async () => {
    const when = quotaAt(20);
    const context = (handler: () => unknown): Pick<Plugin.Context, "rpc"> =>
      ({ rpc: () => ({ snapshot: async () => handler() }) }) as unknown as Pick<Plugin.Context, "rpc">;
    const read = (providers: ProviderSnapshot[]): Promise<BackendStateQuota> =>
      readQuotaSnapshot(context(() => ({ snapshot: snapshot(providers) })), { nowMs: NOW_MS });

    expect(outcomeOf(when, { quota: await read([zhipuProvider(40)]) })).toEqual(T);
    expect(outcomeOf(when, { quota: await read([zhipuProvider(10)]) })).toEqual(F);
    expect(outcomeOf(when, { quota: { ok: false, reason: "stale" } })).toEqual(U("read_failed"));
    expect(outcomeOf(when, { quota: { requested: false } })).toEqual(U("not_requested"));
  });

  test("all is false on any false, else unknown on any unknown, else true", () => {
    expect(outcomeOf({ kind: "all", of: [YES, YES] })).toEqual(T);
    expect(outcomeOf({ kind: "all", of: [YES, NO] })).toEqual(F);
    expect(outcomeOf({ kind: "all", of: [MAYBE, NO] })).toEqual(F); // a false anywhere decides
    expect(outcomeOf({ kind: "all", of: [YES, MAYBE] })).toEqual(U("unknown_provider"));
    // The earliest unknown child lends its reason.
    expect(outcomeOf({ kind: "all", of: [MAYBE, { kind: "all", of: [] }] })).toEqual(U("unknown_provider"));
    expect(outcomeOf({ kind: "all", of: [{ kind: "all", of: [] }, MAYBE] })).toEqual(U("empty_composition"));
  });

  test("any is true on any true, else unknown on any unknown, else false", () => {
    expect(outcomeOf({ kind: "any", of: [NO, NO] })).toEqual(F);
    expect(outcomeOf({ kind: "any", of: [NO, YES] })).toEqual(T);
    expect(outcomeOf({ kind: "any", of: [MAYBE, YES] })).toEqual(T); // a true anywhere decides
    expect(outcomeOf({ kind: "any", of: [YES, MAYBE] })).toEqual(T);
    expect(outcomeOf({ kind: "any", of: [NO, MAYBE] })).toEqual(U("unknown_provider"));
  });

  test("not flips true and false but keeps unknown with its reason", () => {
    expect(outcomeOf({ kind: "not", of: YES })).toEqual(F);
    expect(outcomeOf({ kind: "not", of: NO })).toEqual(T);
    expect(outcomeOf({ kind: "not", of: MAYBE })).toEqual(U("unknown_provider"));
    expect(outcomeOf({ kind: "not", of: { kind: "not", of: YES } })).toEqual(T);
  });

  test("nested compositions combine three-valued results", () => {
    // any[F, U] is U and not U is U, so all[U, U] is U.
    expect(
      outcomeOf({
        kind: "all",
        of: [{ kind: "any", of: [NO, MAYBE] }, { kind: "not", of: MAYBE }],
      }),
    ).toEqual(U("unknown_provider"));
    // all[F, T] is F and any[F, F] is F, so all[F, F] is F.
    expect(
      outcomeOf({ kind: "all", of: [{ kind: "all", of: [NO, YES] }, { kind: "any", of: [NO, NO] }] }),
    ).toEqual(F);
    // not(any[F, F]) is T, which decides any[T, U].
    expect(outcomeOf({ kind: "any", of: [{ kind: "not", of: { kind: "any", of: [NO, NO] } }, MAYBE] })).toEqual(T);
    // Quota and time mix: not(quota 50%) is T and NO is F, so all is F.
    expect(outcomeOf({ kind: "all", of: [{ kind: "not", of: quotaAt(50) }, NO] })).toEqual(F);
  });

  test("empty compositions and unknown shapes are unknown", () => {
    const empties: readonly Condition[] = [{ kind: "all", of: [] }, { kind: "any", of: [] }];
    for (const when of empties) {
      expect(outcomeOf(when)).toEqual(U("empty_composition"));
    }
    const malformed: unknown[] = [null, undefined, "time", { kind: "weekday", days: [1] }, { kind: "not" }];
    for (const when of malformed as Condition[]) {
      expect(outcomeOf(when), JSON.stringify(when) ?? String(when)).toEqual(U("invalid_condition"));
    }
  });

  test("invalid time conditions are unknown, never false: bad windows, zones and instants", () => {
    const bad: unknown[] = [
      { ...NOON, start: 840 }, // start equals end
      { ...NOON, days: [] },
      { ...NOON, days: [0] },
      { start: 1440, end: 100 },
      { ...NOON, end: 1441 },
      null,
      undefined,
      "12:00-14:00",
    ];
    for (const window of bad) {
      expect(outcomeOf({ kind: "time", window: window as TimeWindow }), String(window)).toEqual(U("invalid_time"));
    }
    expect(outcomeOf(YES, { timeZone: "Mars/Olympus_Mons" })).toEqual(U("invalid_time"));
    expect(outcomeOf(YES, { timeZone: undefined as unknown as string })).toEqual(U("invalid_time"));
    expect(outcomeOf(YES, { now: new Date("not a date") })).toEqual(U("invalid_time"));
    // An invalid instant also makes quota unknown instead of throwing.
    expect(outcomeOf(quotaAt(20), { now: new Date("not a date") })).toEqual(U("invalid_input"));
  });
});

describe("rule selection", () => {
  test("table: skip disabled, first true selects, unknown is overridden or anchors, only all-false falls back", () => {
    type Row = {
      readonly name: string;
      readonly rules: readonly ScheduleRule[];
      readonly fallback: ModelRefInput | null;
      readonly want: ScheduleDecision;
    };
    const table: Row[] = [
      {
        name: "no rules and no fallback holds",
        rules: [],
        fallback: null,
        want: expected({ source: "fallback", reason: "all_false", ruleID: null, target: null, wouldChange: false }),
      },
      {
        name: "no rules fall back",
        rules: [],
        fallback: GPT_5,
        want: expected({ source: "fallback", reason: "all_false", ruleID: null, target: GPT_5, wouldChange: true }),
      },
      {
        name: "the first true rule wins and stops",
        rules: [rule("r1", YES, GLM_55), rule("r2", YES, GPT_5)],
        fallback: null,
        want: expected({
          source: "rule",
          reason: "rule_matched",
          ruleID: "r1",
          visited: [visit("r1", T)],
          target: GLM_55,
          targetHidden: true,
          wouldChange: true,
          requestOverride: GLM_55,
        }),
      },
      {
        name: "a true rule with a null action holds explicitly",
        rules: [rule("r1", NO, GPT_5), rule("r2", YES, null), rule("r3", YES, GLM_55)],
        fallback: GPT_5,
        want: expected({
          source: "rule",
          reason: "rule_matched",
          ruleID: "r2",
          visited: [visit("r1", F), visit("r2", T)],
          target: null,
          wouldChange: false,
        }),
      },
      {
        name: "a later true rule overrides an earlier unknown",
        rules: [rule("r1", MAYBE, GPT_5), rule("r2", YES, GLM_55)],
        fallback: null,
        want: expected({
          source: "rule",
          reason: "rule_matched",
          ruleID: "r2",
          visited: [visit("r1", U("unknown_provider")), visit("r2", T)],
          target: GLM_55,
          targetHidden: true,
          wouldChange: true,
          requestOverride: GLM_55,
        }),
      },
      {
        name: "without a later hit the earliest unknown anchors a hold instead of the fallback",
        rules: [rule("r1", NO, GPT_5), rule("r2", MAYBE, GPT_5), rule("r3", MAYBE, GLM_55), rule("r4", NO, GPT_5)],
        fallback: GPT_5,
        want: expected({
          source: "unknown",
          reason: "unknown_anchored",
          ruleID: "r2",
          visited: [visit("r1", F), visit("r2", U("unknown_provider")), visit("r3", U("unknown_provider")), visit("r4", F)],
          target: null,
          wouldChange: false,
        }),
      },
      {
        name: "all false falls back",
        rules: [rule("r1", NO, GPT_5), rule("r2", quotaAt(50), GPT_5)],
        fallback: GPT_5,
        want: expected({
          source: "fallback",
          reason: "all_false",
          ruleID: null,
          visited: [visit("r1", F), visit("r2", F)],
          target: GPT_5,
          wouldChange: true,
        }),
      },
      {
        name: "disabled rules are not visited",
        rules: [rule("r1", YES, GPT_5, false), rule("r2", YES, GLM_55)],
        fallback: null,
        want: expected({
          source: "rule",
          reason: "rule_matched",
          ruleID: "r2",
          visited: [visit("r2", T)],
          target: GLM_55,
          targetHidden: true,
          wouldChange: true,
          requestOverride: GLM_55,
        }),
      },
      {
        name: "only disabled rules count as no rules",
        rules: [rule("r1", YES, GPT_5, false), rule("r2", MAYBE, GPT_5, false)],
        fallback: GPT_5,
        want: expected({
          source: "fallback",
          reason: "all_false",
          ruleID: null,
          visited: [],
          target: GPT_5,
          wouldChange: true,
        }),
      },
      {
        name: "an unknown rule never falls back on its own",
        rules: [rule("r1", MAYBE, GLM_55)],
        fallback: GPT_5,
        want: expected({
          source: "unknown",
          reason: "unknown_anchored",
          ruleID: "r1",
          visited: [visit("r1", U("unknown_provider"))],
          target: null,
          wouldChange: false,
        }),
      },
      {
        name: "an empty composition anchors a hold rather than falling back",
        rules: [rule("r1", { kind: "all", of: [] }, GPT_5)],
        fallback: GPT_5,
        want: expected({
          source: "unknown",
          reason: "unknown_anchored",
          ruleID: "r1",
          visited: [visit("r1", U("empty_composition"))],
          target: null,
          wouldChange: false,
        }),
      },
      {
        name: "an invalid time window anchors a hold rather than falling back",
        rules: [rule("r1", { kind: "time", window: { ...NOON, days: [] } }, GPT_5)],
        fallback: GPT_5,
        want: expected({
          source: "unknown",
          reason: "unknown_anchored",
          ruleID: "r1",
          visited: [visit("r1", U("invalid_time"))],
          target: null,
          wouldChange: false,
        }),
      },
      {
        name: "a rule selecting the current model is no change and no override",
        rules: [rule("r1", YES, GLM_54)],
        fallback: null,
        want: expected({
          source: "rule",
          reason: "rule_matched",
          ruleID: "r1",
          visited: [visit("r1", T)],
          target: GLM_54,
          wouldChange: false,
        }),
      },
      {
        name: "a rule without an action field is a hold",
        rules: [{ id: "r1", enabled: true, when: YES } as unknown as ScheduleRule],
        fallback: GPT_5,
        want: expected({
          source: "rule",
          reason: "rule_matched",
          ruleID: "r1",
          visited: [visit("r1", T)],
          target: null,
          wouldChange: false,
        }),
      },
    ];
    for (const { name, rules, fallback, want } of table) {
      expect(decide({ rules, fallback }), name).toEqual(want);
    }
  });

  test("a malformed envelope is rejected loudly instead of falling back", () => {
    expect(() => decide({ rules: "none" as unknown as ScheduleRule[] })).toThrow(TypeError);
    expect(() => decide({ catalog: "all" as unknown as CatalogEntry[] })).toThrow(TypeError);
    expect(() => decide({ rules: [null as unknown as ScheduleRule] })).toThrow(TypeError);
    expect(() => decide({ rules: [{ enabled: true, when: YES, then: GPT_5 } as unknown as ScheduleRule] })).toThrow(
      TypeError,
    );
  });
});

describe("catalog", () => {
  /** r1 is false, so r2 supplies the candidate under test; the fallback would otherwise take GPT_5. */
  const decideTarget = (action: ModelRefInput | null, catalog: readonly CatalogEntry[] | null = CATALOG) =>
    decide({ rules: [rule("r1", NO, null), rule("r2", YES, action)], fallback: GPT_5, catalog });
  const holds = (reason: ScheduleDecision["reason"]): ScheduleDecision =>
    expected({ source: "rule", reason, ruleID: "r2", visited: UP_TO_R2, target: null, wouldChange: false });

  test("a candidate is matched exactly by provider and model; nothing is substituted", () => {
    for (const action of [
      { providerID: PROVIDER, id: "glm-5.4 " },
      { providerID: PROVIDER, id: "glm-5.4.0" },
      { providerID: PROVIDER, id: "GLM-5.4" },
      { providerID: OTHER_PROVIDER, id: "glm-5.4" },
      { providerID: "zhipu", id: "glm-5.4" },
    ]) {
      expect(decideTarget(action), JSON.stringify(action)).toEqual(holds("target_missing"));
    }
  });

  test("an invalid target terminates the decision with a hold: no later rule, no fallback, no override", () => {
    const rules = [rule("r1", YES, GLM_47), rule("r2", YES, GPT_5)];
    expect(decide({ rules, fallback: GPT_5 })).toEqual(
      expected({
        source: "rule",
        reason: "target_disabled",
        ruleID: "r1",
        visited: [visit("r1", T)],
        target: null,
        wouldChange: false,
      }),
    );
  });

  test("disabled is not hidden: a disabled target holds, a hidden enabled one is selected and flagged", () => {
    expect(decideTarget(GLM_47)).toEqual(holds("target_disabled"));
    expect(decideTarget(GLM_55)).toEqual(
      expected({
        source: "rule",
        reason: "rule_matched",
        ruleID: "r2",
        visited: UP_TO_R2,
        target: GLM_55,
        targetHidden: true,
        wouldChange: true,
        requestOverride: GLM_55,
      }),
    );
    expect(decideTarget(GLM_55, [{ providerID: PROVIDER, id: "glm-5.5", enabled: false, hidden: true, variants: [] }])).toEqual(
      holds("target_disabled"),
    );
    expect(decideTarget(GLM_54).targetHidden).toBe(false);
  });

  test("variants: an empty list is unrestricted, a listed variant is kept, default equals omitted", () => {
    expect(decideTarget(GLM_54_HIGH).target).toEqual(GLM_54_HIGH);
    expect(decideTarget({ ...GLM_54, variant: "default" })).toEqual(
      expected({
        source: "rule",
        reason: "rule_matched",
        ruleID: "r2",
        visited: UP_TO_R2,
        target: GLM_54,
        wouldChange: false,
      }),
    );
    expect(decideTarget(GLM_54).target).toEqual(GLM_54);
    expect(decideTarget({ ...GLM_55, variant: "low" }).target).toEqual({ ...GLM_55, variant: "low" });
    expect(decideTarget({ ...GLM_55, variant: "default" }).target).toEqual(GLM_55);
    // Omitted is always allowed; default is the same choice even when the list does not name it.
    const unnamed = [{ providerID: PROVIDER, id: "glm-5.5", enabled: true, variants: ["high"] }];
    expect(decideTarget(GLM_55, unnamed).target).toEqual(GLM_55);
    expect(decideTarget({ ...GLM_55, variant: "default" }, unnamed).target).toEqual(GLM_55);
  });

  test("an explicitly unsupported variant holds rather than selecting another variant or model", () => {
    expect(decideTarget({ ...GLM_54, variant: "low" })).toEqual(holds("target_variant_unsupported"));
    expect(decideTarget({ ...GLM_54, variant: "HIGH" })).toEqual(holds("target_variant_unsupported"));
  });

  test("an ambiguous catalog cannot pick: duplicate provider and model entries hold", () => {
    const duplicated = [...CATALOG, { ...CATALOG[0]!, hidden: true }];
    expect(decideTarget(GLM_54, duplicated)).toEqual(holds("catalog_ambiguous"));
    // Another model's duplicate does not affect this target.
    expect(decideTarget(GLM_55, duplicated).target).toEqual(GLM_55);
  });

  test("a null catalog authorizes nothing, for rules and fallback alike", () => {
    expect(decideTarget(GLM_54, null)).toEqual(holds("catalog_unavailable"));
    expect(decide({ rules: [], fallback: GPT_5, catalog: null })).toEqual(
      expected({ source: "fallback", reason: "catalog_unavailable", ruleID: null, target: null, wouldChange: false }),
    );
    // Holding still holds.
    expect(decide({ rules: [rule("r1", YES, null)], fallback: null, catalog: null }).target).toBeNull();
  });

  test("blank targets hold", () => {
    const blank = [
      { providerID: PROVIDER, id: "  " },
      { providerID: "", id: "glm-5.4" },
      { providerID: PROVIDER, id: "glm-5.4", variant: "" },
      { providerID: PROVIDER, id: "glm-5.4", variant: " " },
      { providerID: "\t", id: "glm-5.4", variant: "default" },
    ];
    for (const action of blank) {
      expect(decideTarget(action), JSON.stringify(action)).toEqual(holds("blank_target"));
    }
  });

  test("the fallback is validated the same way", () => {
    expect(decide({ rules: [rule("r1", NO, GPT_5)], fallback: GLM_47 })).toEqual(
      expected({
        source: "fallback",
        reason: "target_disabled",
        ruleID: null,
        visited: [visit("r1", F)],
        target: null,
        wouldChange: false,
      }),
    );
    expect(decide({ fallback: { providerID: "  ", id: "x" } })).toEqual(
      expected({ source: "fallback", reason: "blank_target", ruleID: null, target: null, wouldChange: false }),
    );
    expect(decide({ fallback: { ...GLM_54, variant: "low" } })).toEqual(
      expected({ source: "fallback", reason: "target_variant_unsupported", ruleID: null, target: null, wouldChange: false }),
    );
  });
});

describe("requestOverride", () => {
  const decideOverride = (overrides: Partial<ScheduleInput>) => {
    const decision = decide({ rules: [rule("r1", YES, GLM_55)], ...overrides });
    return {
      target: decision.target,
      targetHidden: decision.targetHidden,
      wouldChange: decision.wouldChange,
      requestOverride: decision.requestOverride,
    };
  };

  test("set only when the target shares the request model's provider and differs from it", () => {
    expect(decideOverride({})).toEqual({ target: GLM_55, targetHidden: true, wouldChange: true, requestOverride: GLM_55 });
    // Same provider and model: nothing to override.
    expect(decideOverride({ rules: [rule("r1", YES, GLM_54)] })).toEqual({
      target: GLM_54,
      targetHidden: false,
      wouldChange: false,
      requestOverride: null,
    });
    // Another provider: the target stays a persistent suggestion, but a request is never overridden across providers.
    expect(decideOverride({ rules: [rule("r1", YES, GPT_5)] })).toEqual({
      target: GPT_5,
      targetHidden: false,
      wouldChange: true,
      requestOverride: null,
    });
    // No request model to compare against.
    expect(decideOverride({ requestModel: null })).toEqual({
      target: GLM_55,
      targetHidden: true,
      wouldChange: true,
      requestOverride: null,
    });
  });

  test("the baseline is the request model, independent of whether the session would change", () => {
    // The session is already on the target, but this request would resolve elsewhere.
    expect(decideOverride({ current: GLM_54, requestModel: GLM_55, rules: [rule("r1", YES, GLM_54)] })).toEqual({
      target: GLM_54,
      targetHidden: false,
      wouldChange: false,
      requestOverride: GLM_54,
    });
    // The session changes, but the request already resolves to the target.
    expect(decideOverride({ current: GPT_5, requestModel: GLM_55 })).toEqual({
      target: GLM_55,
      targetHidden: true,
      wouldChange: true,
      requestOverride: null,
    });
    // Both: the session changes and the request is overridden.
    expect(decideOverride({ current: GPT_5 })).toEqual({
      target: GLM_55,
      targetHidden: true,
      wouldChange: true,
      requestOverride: GLM_55,
    });
  });

  test("a hidden model may serve a same-provider request and stays flagged on the target", () => {
    expect(decideOverride({ current: GLM_54_HIGH })).toEqual({
      target: GLM_55,
      targetHidden: true,
      wouldChange: true,
      requestOverride: GLM_55,
    });
  });

  test("default and omitted variants compare equal on the request model and on the current model", () => {
    expect(decideOverride({ requestModel: { ...GLM_54, variant: "default" }, rules: [rule("r1", YES, GLM_54)] })).toEqual({
      target: GLM_54,
      targetHidden: false,
      wouldChange: false,
      requestOverride: null,
    });
    expect(decideOverride({ current: { ...GLM_54, variant: "default" }, rules: [rule("r1", YES, GLM_54)] })).toEqual({
      target: GLM_54,
      targetHidden: false,
      wouldChange: false,
      requestOverride: null,
    });
    // Dropping a variant is a change for both...
    expect(decideOverride({ current: GLM_54_HIGH, requestModel: GLM_54_HIGH, rules: [rule("r1", YES, GLM_54)] })).toEqual({
      target: GLM_54,
      targetHidden: false,
      wouldChange: true,
      requestOverride: GLM_54,
    });
    // ...and choosing one is a change too.
    expect(decideOverride({ rules: [rule("r1", YES, GLM_54_HIGH)] })).toEqual({
      target: GLM_54_HIGH,
      targetHidden: false,
      wouldChange: true,
      requestOverride: GLM_54_HIGH,
    });
  });

  test("a null or unusable current model never counts as unchanged", () => {
    expect(decideOverride({ current: null }).wouldChange).toBe(true);
    expect(decideOverride({ current: "glm-5.5" as unknown as ModelRefInput }).wouldChange).toBe(true);
    expect(decideOverride({ requestModel: "glm-5.4" as unknown as ModelRefInput }).requestOverride).toBeNull();
  });

  test("holds never override, whatever the request model", () => {
    const held = [
      decide({ rules: [rule("r1", MAYBE, GLM_55)], fallback: GLM_55 }),
      decide({ rules: [rule("r1", YES, null)] }),
      decide({ rules: [rule("r1", YES, GLM_47)] }),
      decide({ rules: [], fallback: { ...GLM_54, variant: "low" } }),
    ];
    for (const decision of held) {
      expect(decision.target).toBeNull();
      expect(decision.wouldChange).toBe(false);
      expect(decision.requestOverride).toBeNull();
    }
  });
});

describe("read-only guarantees", () => {
  const RAW = [
    "account-synthetic",
    "Zhipu Coding Plan",
    "5h limit",
    "zhipu.five_hour",
    "server-synthetic",
    "percentRemaining",
    "minimumPercent",
    "snapshot",
    "exclusions",
    "okAtMs",
    "observedAtMs",
    "resetsAt",
    '"requested":',
  ];

  test("the output never carries raw quota, in any outcome", () => {
    const decisions = [
      decide({ rules: [rule("r1", quotaAt(20), GLM_55)] }),
      decide({ rules: [rule("r1", quotaAt(50), null)] }),
      decide({ rules: [rule("r1", quotaAt(20), null)], quota: quotaOK(40, { providers: [zhipuProvider(), zhipuProvider()] }) }),
      decide({ rules: [rule("r1", quotaAt(20), null)], quota: { requested: false } }),
      decide({ rules: [rule("r1", { kind: "all", of: [quotaAt(20), { kind: "not", of: quotaAt(60) }] }, GLM_54_HIGH)] }),
    ];
    for (const decision of decisions) {
      const json = JSON.stringify(decision);
      for (const raw of RAW) {
        expect(json).not.toContain(raw);
      }
      expect(Object.keys(decision).sort()).toEqual(
        [
          "kind",
          "reason",
          "requestOverride",
          "ruleID",
          "source",
          "target",
          "targetHidden",
          "visited",
          "wouldChange",
        ].sort(),
      );
    }
  });

  test("inputs are not mutated and the output shares no references with them", () => {
    const candidate = {
      providerID: PROVIDER,
      id: "glm-5.4",
      variant: "default",
      extra: "dropped",
    } as unknown as ModelRefInput;
    const input: ScheduleInput = {
      kind: "primary",
      now: NOW,
      timeZone: SHANGHAI,
      quota: QUOTA,
      current: GLM_54,
      requestModel: GLM_54_HIGH,
      catalog: CATALOG,
      rules: [rule("r1", { kind: "all", of: [YES, quotaAt(20)] }, candidate)],
      fallback: null,
    };
    const before = structuredClone(input);
    const decision = decideSchedule(input);

    expect(input).toEqual(before);
    expect(decision.target).not.toBe(candidate);
    // Only the known keys, with default normalized to omitted.
    expect(Object.keys(decision.target ?? {}).sort()).toEqual(["id", "providerID"]);
    expect(decision.target).toEqual(GLM_54);
    // Equal in value, but never the same mutable object.
    expect(decision.requestOverride).toEqual(decision.target);
    expect(decision.requestOverride).not.toBe(decision.target);
    expect(decision.visited[0]).not.toBe(input.rules[0]);

    // Repeated decisions are equal and independent.
    const again = decideSchedule(input);
    expect(again).toEqual(decision);
    expect(again).not.toBe(decision);
    expect(again.target).not.toBe(decision.target);
  });

  test("visited outcomes are each decision's own: a caller's writes never reach another decision", () => {
    /** What a JavaScript caller sees: `readonly` is not enforced at runtime. */
    type Writable = { visited: { id: string; outcome: { status: string; reason?: string } }[] };
    const rules = [rule("r1", NO, null), rule("r2", YES, GLM_54_HIGH)];
    const first = decide({ rules }) as unknown as Writable;
    first.visited[0]!.outcome.status = "unknown";
    first.visited[0]!.outcome.reason = "invalid_time";
    first.visited[1]!.outcome.status = "false";

    const second = decide({ rules });
    expect(second.visited).toEqual([visit("r1", F), visit("r2", T)]);
    expect(second.requestOverride).toEqual(GLM_54_HIGH);
    expect(second.visited[0]!.outcome).not.toBe(first.visited[0]!.outcome);
    expect(second.visited[1]!.outcome).not.toBe(first.visited[1]!.outcome);
  });

  test("requestOverride equals the target in value but is never the same mutable object", () => {
    /** What a JavaScript caller sees: `readonly` is not enforced at runtime. */
    type Writable = { target: { id: string }; requestOverride: { id: string } };
    const rules = [rule("r1", YES, GLM_54_HIGH)];

    const viaOverride = decide({ rules }) as unknown as Writable;
    viaOverride.requestOverride.id = "tampered";
    expect(viaOverride.target).toEqual(GLM_54_HIGH);

    const viaTarget = decide({ rules }) as unknown as Writable;
    viaTarget.target.id = "tampered";
    expect(viaTarget.requestOverride).toEqual(GLM_54_HIGH);
  });
});
