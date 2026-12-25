import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import {
  statusEvidenceSchema,
  teamProofSchema,
  teamStatusEvidenceSchema,
  type RuntimeContext,
  type RuntimeOptions,
} from "../src/control-contract";
import { setupControls, trophilotRpc } from "../src/controls";
import { localInfo, shanghaiClock } from "../src/policy/time";
import {
  TEAM_PRESETS,
  parsePolicy,
  parsePresetConfig,
  type TeamCondition,
  type TeamConfig,
  type TeamPresetName,
  type Policy,
} from "../src/presets";
import { QUOTA_RPC_ID, readQuotaSnapshot, type ProviderSnapshot, type QuotaRow, type QuotaSnapshotSuccess } from "../src/quota";
import { createRuntime } from "../src/runtime";
import { slimSessionPresetRpcID } from "../src/slim";
import { buildTeamFacts, decideTeam, teamNeedsQuota, teamRecordKey, type TeamProof, type TeamTrigger } from "../src/team";

// Team policy, version 3: one migrated schedule, evaluated offline against
// synthetic quota peers. Nothing here reaches a provider, a setting or Slim.

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;
const MINUTE = 60_000;
const WED_11 = at("2026-12-23T03:00:00Z"); // Wednesday 11:00 in Shanghai
const WED_1230 = at("2026-12-23T04:30:00Z");
const WED_1530 = at("2026-12-23T07:30:00Z");
const SUN_1530 = at("2026-12-27T07:30:00Z");

const role = (model: string, variant: string) => ({ model, variant });
const astra = (variant: string) => role("openai/gpt-6.3-astra", variant);
const glm = role("zhipuai-coding-plan/glm-5.4", "max");
// Slim primary entries only: a second entry a preset may list is never read.
const teams = {
  default: { deep: astra("medium"), designer: astra("medium"), fixer: astra("low") },
  "opencode-go": {
    deep: role("opencode-go/muse-ember-1.1", "max"),
    designer: role("opencode-go/deepseek-v4.1-flash-fast", "max"),
    fixer: role("opencode-go/muse-ember-1.1", "xhigh"),
  },
  zhipu: { deep: glm, designer: glm, fixer: role("zhipuai-coding-plan/glm-5.3-flash", "max") },
};
const weekdays = [1, 2, 3, 4, 5];
const weekday = (id: string): TeamCondition => ({ id, type: "weekday", days: weekdays });
const range = (id: string, start: string, end: string): TeamCondition => ({ id, type: "time-range", start, end });
const zhipuWindow = { provider: "zhipu", period: "five_hour" } as const;

// The migrated schedule: four ordered rules and the alternate fallback.
const schedule: TeamConfig = {
  version: 3,
  auto: false,
  timeZone: "Asia/Shanghai",
  presets: {
    default: { slim: "default", roles: teams.default },
    "opencode-go": { slim: "opencode-go", roles: teams["opencode-go"] },
    zhipu: { slim: "zhipu", roles: teams.zhipu },
  },
  maxAgeMs: 300000,
  rules: [
    {
      id: "r2", enabled: true,
      when: {
        id: "g1", type: "all",
        children: [
          { id: "c3", type: "pacing-surplus", source: { provider: "openai", period: "week" }, op: "gte", value: 15 },
          { id: "c2", type: "pacing-surplus", source: { provider: "openai", period: "five_hour" }, op: "gte", value: 15 },
        ],
      },
      then: { type: "select", preset: "default" },
    },
    {
      id: "r1", enabled: true,
      when: { id: "c1", type: "remaining", source: zhipuWindow, op: "lte", value: 20 },
      then: { type: "select", preset: "opencode-go" },
    },
    {
      id: "midday-no-normal-task", enabled: true,
      when: {
        id: "midday-no-task-all", type: "all",
        children: [
          weekday("midday-no-task-weekday"),
          range("midday-no-task-time", "12:00", "14:00"),
          { id: "midday-no-task-flag", type: "normal-task", value: false },
        ],
      },
      then: { type: "observe" },
    },
    {
      id: "peak-alternate", enabled: true,
      when: {
        id: "peak-alternate-any", type: "any",
        children: [
          {
            id: "peak-inactive-branch", type: "all",
            children: [
              weekday("peak-inactive-branch-weekday"),
              range("peak-inactive-branch-time", "14:00", "18:00"),
              { id: "peak-inactive-branch-state", type: "window-state", source: zhipuWindow, value: "inactive-confirmed" },
            ],
          },
          {
            id: "peak-active-late-branch", type: "all",
            children: [
              weekday("peak-active-late-branch-weekday"),
              range("peak-active-late-branch-time", "14:00", "18:00"),
              { id: "peak-active-late-branch-state", type: "window-state", source: zhipuWindow, value: "active" },
              {
                id: "peak-active-late-branch-not-reset", type: "not",
                child: { id: "peak-active-late-branch-reset", type: "reset-by", source: zhipuWindow, time: "19:00" },
              },
            ],
          },
          {
            id: "peak-full-unknown-branch", type: "all",
            children: [
              weekday("peak-full-unknown-weekday"),
              range("peak-full-unknown-time", "14:00", "18:00"),
              { id: "peak-full-unknown-state", type: "window-state", source: zhipuWindow, value: "unknown" },
              { id: "peak-full-unknown-remaining", type: "remaining", source: zhipuWindow, op: "gte", value: 100 },
            ],
          },
        ],
      },
      then: { type: "select", preset: "opencode-go" },
    },
  ],
  fallback: { type: "select", preset: "zhipu" },
};
const scheduleText = JSON.stringify(schedule, null, 2);

// Synthetic quota peers. A provider is fresh at `now`; rows reset in the future.
const row = (
  providerId: string,
  window: NonNullable<QuotaRow["window"]>,
  percentRemaining: number | undefined,
  extra: Partial<QuotaRow> = {},
): QuotaRow => ({
  id: `${providerId}.${window}`, providerId, label: "private", type: "quota", method: "remote_api",
  authority: "provider_reported", prominence: "primary", window,
  ...(percentRemaining === undefined ? {} : { percentRemaining }), ...extra,
});
const peer = (now: number, providerId: string, rows: QuotaRow[], extra: Partial<ProviderSnapshot> = {}): ProviderSnapshot => ({
  providerId, label: "private", okAtMs: now, refreshing: false, rows, ...extra,
});
const quota = (now: number, providers: ProviderSnapshot[], exclusions: QuotaSnapshotSuccess["exclusions"] = []): QuotaSnapshotSuccess => ({
  ok: true,
  snapshot: { sessionID: "ses_test", version: 6, resetNotices: [], serverId: "private", generatedAtMs: now, revision: 0, providers },
  providers, requested: {}, exclusions,
});
// Both openai windows run behind their pace (r2 false).
const openaiBehind = (now: number) => peer(now, "openai", [
  row("openai", "five_hour", 10, { resetsAt: iso(now + 4 * HOUR) }),
  row("openai", "week", 10, { resetsAt: iso(now + 6 * 24 * HOUR) }),
]);
const zhipuAt = (now: number, percentRemaining: number) =>
  peer(now, "zhipu", [row("zhipu", "five_hour", percentRemaining, { resetsAt: iso(now + HOUR) })]);
const behind = (now: number): ProviderSnapshot[] => [openaiBehind(now), zhipuAt(now, 80)];
// Both openai windows run well ahead of their pace (r2 true).
const ahead = (now: number): ProviderSnapshot[] => [
  peer(now, "openai", [
    row("openai", "five_hour", 100, { resetsAt: iso(now + HOUR) }),
    row("openai", "week", 100, { resetsAt: iso(now + 24 * HOUR) }),
  ]),
  zhipuAt(now, 80),
];
// zhipu's five-hour window is nearly spent (r1 true).
const low = (now: number): ProviderSnapshot[] => [openaiBehind(now), zhipuAt(now, 10)];
// Only zhipu answers: the first rule stays unknown.
const onlyZhipu = (now: number): ProviderSnapshot[] => [zhipuAt(now, 10)];

const none: TeamTrigger = { normalTask: false };
const prompt: TeamTrigger = { normalTask: "unknown" };
const decide = (
  now: number,
  providers: ProviderSnapshot[] | undefined,
  trigger: TeamTrigger = none,
  config: TeamConfig = schedule,
  exclusions: QuotaSnapshotSuccess["exclusions"] = [],
) => decideTeam(config, now, providers ? quota(now, providers, exclusions) : undefined, trigger);
const proof = (
  rule: NonNullable<TeamProof["rule"]> | null,
  unknown: { ruleId: string; nodeIds: string[] }[],
  authorized: boolean,
): TeamProof => ({ rule, unknown, authorized, task: "none" });

type Loose = { [key: string]: unknown };
const kid = (node: unknown, key: string): Loose => {
  const value = (node as Loose)[key];
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw Error(`not an object: ${key}`);
  return value as Loose;
};
const list = (node: unknown, key: string): Loose[] => {
  const value = (node as Loose)[key];
  if (!Array.isArray(value)) throw Error(`not an array: ${key}`);
  return value as Loose[];
};
const item = (node: unknown, key: string, index: number): Loose => {
  const value = list(node, key)[index];
  if (value === undefined) throw Error(`no ${key}[${index}]`);
  return value;
};
const unset = (node: unknown, key: string) => Reflect.deleteProperty(node as object, key);
const copy = (): Loose => JSON.parse(scheduleText) as Loose;
const rule = (c: Loose, index: number): Loose => item(c, "rules", index);
const when = (c: Loose, index: number): Loose => kid(rule(c, index), "when");
const preset = (c: Loose, name: string): Loose => kid(c.presets, name);
const roles = (c: Loose, name: string): Loose => kid(preset(c, name), "roles");
const need = (c: Loose, name: string, role: string): Loose => kid(roles(c, name), role);
const child = (c: Loose, branch: number, index: number): Loose => item(item(when(c, 3), "children", branch), "children", index);
const days = (c: Loose): unknown[] => item(when(c, 2), "children", 0).days as unknown[];

test("the schedule parses to exactly the migrated rules, presets and fallback", () => {
  const parsed = parsePolicy(scheduleText);
  expect(parsed).toEqual(schedule);
  if (parsed?.version !== 3) throw Error("schedule did not parse as version 3");
  expect(parsed.auto).toBe(false);
  expect(parsed.maxAgeMs).toBe(300000);
  expect(parsed.timeZone).toBe("Asia/Shanghai");
  expect(parsed.rules.map((item) => item.id)).toEqual(["r2", "r1", "midday-no-normal-task", "peak-alternate"]);
  expect(parsed.rules.every((item) => item.enabled)).toBe(true);
  expect(parsed.rules.map((item) => item.then)).toEqual([
    { type: "select", preset: "default" },
    { type: "select", preset: "opencode-go" },
    { type: "observe" },
    { type: "select", preset: "opencode-go" },
  ]);
  expect(parsed.fallback).toEqual({ type: "select", preset: "zhipu" });
  for (const name of TEAM_PRESETS) expect(parsed.presets[name].slim).toBe(name);
  // Every proved model is a primary entry; nothing else is named.
  const proved = Object.values(parsed.presets).flatMap((item) => Object.values(item.roles))
    .map((item) => `${item.model}@${item.variant}`).sort();
  expect(proved).toEqual([
    "openai/gpt-6.3-astra@low", "openai/gpt-6.3-astra@medium", "openai/gpt-6.3-astra@medium",
    "opencode-go/deepseek-v4.1-flash-fast@max", "opencode-go/muse-ember-1.1@max", "opencode-go/muse-ember-1.1@xhigh",
    "zhipuai-coding-plan/glm-5.3-flash@max", "zhipuai-coding-plan/glm-5.4@max", "zhipuai-coding-plan/glm-5.4@max",
  ]);
});

test("defaults are opt-in and version 2 keeps its own reader", () => {
  const minimal = {
    version: 3, timeZone: "Asia/Shanghai", presets: schedule.presets,
    rules: [], fallback: { type: "select", preset: "zhipu" },
  };
  const expected: Policy = { ...(minimal as unknown as TeamConfig), auto: false, maxAgeMs: 300000 };
  expect(parsePolicy(JSON.stringify(minimal))).toEqual(expected);
  expect(parsePresetConfig(scheduleText)).toBeUndefined();
  const v2 = JSON.stringify({
    version: 2, auto: false,
    presets: { default: { slim: "base", roles: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } } } },
    rules: [], fallback: "default",
  });
  expect(parsePolicy(v2)).toEqual(parsePresetConfig(v2));
  expect(parsePresetConfig(v2)?.version).toBe(2);
  expect(parsePolicy(JSON.stringify({ ...JSON.parse(v2) as Loose, timeZone: "Asia/Shanghai" }))).toBeUndefined();
});

test("bounds: four condition levels, sixteen rules, a range may end at 24:00", () => {
  const leaf: TeamCondition = { id: "leaf", type: "remaining", source: zhipuWindow, op: "gt", value: 0 };
  const nest = (levels: number): TeamCondition => {
    let node: TeamCondition = leaf;
    for (let index = 0; index < levels; index += 1) node = { id: `not-${index}`, type: "not", child: node };
    return node;
  };
  const text = (rules: unknown[]) => JSON.stringify({
    version: 3, timeZone: "Asia/Shanghai", presets: schedule.presets, rules,
    fallback: { type: "select", preset: "zhipu" },
  });
  const observe = (id: string, when: unknown) => ({ id, enabled: true, when, then: { type: "observe" } });
  expect(parsePolicy(text([observe("deep", nest(3))]))).toBeDefined();
  expect(parsePolicy(text([observe("deeper", nest(4))]))).toBeUndefined();
  const many = (count: number) => Array.from({ length: count }, (_, index) => observe(`rule-${index}`, weekday(`w-${index}`)));
  expect(parsePolicy(text(many(16)))).toBeDefined();
  expect(parsePolicy(text(many(17)))).toBeUndefined();
  expect(parsePolicy(text([observe("late", range("late-time", "23:00", "24:00"))]))).toBeDefined();
});

const rejected: [string, (c: Loose) => void][] = [
  ["a free-text label on a rule", (c) => { rule(c, 0).label = "Low remaining quota switches to the alternate preset"; }],
  ["the legacy runtime block", (c) => {
    c.runtime = { autoExecutionEnabled: true, autoAllowedPresets: ["zhipu", "opencode-go", "default"], autoTickMs: 60000 };
  }],
  ["an unknown top-level field", (c) => { c.comment = "private"; }],
  ["version 4", (c) => { c.version = 4; }],
  ["version as text", (c) => { c.version = "3"; }],
  ["a missing version", (c) => { unset(c, "version"); }],
  ["auto as text", (c) => { c.auto = "false"; }],
  ["auto null", (c) => { c.auto = null; }],
  ["another time zone", (c) => { c.timeZone = "UTC"; }],
  ["a missing time zone", (c) => { unset(c, "timeZone"); }],
  ["a zero maxAgeMs", (c) => { c.maxAgeMs = 0; }],
  ["an oversized maxAgeMs", (c) => { c.maxAgeMs = 86_400_001; }],
  ["a fractional maxAgeMs", (c) => { c.maxAgeMs = 1.5; }],
  ["maxAgeMs as text", (c) => { c.maxAgeMs = "300000"; }],
  ["zhipu mapped to another Slim preset", (c) => { preset(c, "zhipu").slim = "default"; }],
  ["an unmapped Slim name", (c) => { preset(c, "zhipu").slim = "glm"; }],
  ["a missing Slim mapping", (c) => { unset(preset(c, "zhipu"), "slim"); }],
  ["a missing preset", (c) => { unset(c.presets, "zhipu"); }],
  ["a missing role", (c) => { unset(roles(c, "zhipu"), "designer"); }],
  ["an extra role", (c) => { roles(c, "zhipu").planner = { model: "zhipuai-coding-plan/glm-5.4", variant: "max" }; }],
  ["an extra role field", (c) => { need(c, "zhipu", "deep").fallback = { model: "openai/gpt-5.2", variant: "high" }; }],
  ["a model without a provider", (c) => { need(c, "zhipu", "deep").model = "glm-5.4"; }],
  ["a missing variant", (c) => { unset(need(c, "zhipu", "deep"), "variant"); }],
  ["a missing enabled flag", (c) => { unset(rule(c, 0), "enabled"); }],
  ["enabled as text", (c) => { rule(c, 0).enabled = "true"; }],
  ["a missing rule id", (c) => { unset(rule(c, 0), "id"); }],
  ["a missing condition", (c) => { unset(rule(c, 0), "when"); }],
  ["a missing action", (c) => { unset(rule(c, 0), "then"); }],
  ["a duplicate rule id", (c) => { rule(c, 1).id = "r2"; }],
  ["a duplicate node id inside a rule", (c) => { item(when(c, 0), "children", 1).id = "c3"; }],
  ["a preset outside the closed three", (c) => { kid(rule(c, 0), "then").preset = "gpt-led"; }],
  ["a fallback preset outside the closed three", (c) => { kid(c, "fallback").preset = "gpt-led"; }],
  ["an observe fallback", (c) => { c.fallback = { type: "observe" }; }],
  ["a fallback without a type", (c) => { unset(kid(c, "fallback"), "type"); }],
  ["a string fallback", (c) => { c.fallback = "zhipu"; }],
  ["an unknown provider", (c) => { kid(when(c, 1), "source").provider = "anthropic"; }],
  ["an unknown period", (c) => { kid(when(c, 1), "source").period = "day"; }],
  ["a window leaf on a period without a window grammar", (c) => { kid(child(c, 0, 2), "source").period = "week"; }],
  ["an unknown operator", (c) => { when(c, 1).op = "eq"; }],
  ["a threshold as text", (c) => { when(c, 1).value = "20"; }],
  ["a threshold above 100", (c) => { when(c, 1).value = 101; }],
  ["a negative threshold", (c) => { when(c, 1).value = -1; }],
  ["weekday zero", (c) => { days(c)[0] = 0; }],
  ["a repeated weekday", (c) => { days(c)[1] = 1; }],
  ["no weekdays", (c) => { item(when(c, 2), "children", 0).days = []; }],
  ["eight weekdays", (c) => { item(when(c, 2), "children", 0).days = [1, 2, 3, 4, 5, 6, 7, 1]; }],
  ["a range that ends before it starts", (c) => { item(when(c, 2), "children", 1).end = "11:00"; }],
  ["an empty range", (c) => { item(when(c, 2), "children", 1).end = "12:00"; }],
  ["a start that is not a clock time", (c) => { item(when(c, 2), "children", 1).start = "9:00"; }],
  ["a start at 24:30", (c) => { item(when(c, 2), "children", 1).start = "24:30"; }],
  ["a minute past 59", (c) => { kid(child(c, 1, 3), "child").time = "19:60"; }],
  ["a window state outside the three", (c) => { child(c, 0, 2).value = "inactive"; }],
  ["a task flag as text", (c) => { item(when(c, 2), "children", 2).value = "false"; }],
  ["an empty group", (c) => { when(c, 0).children = []; }],
  ["nine children", (c) => {
    when(c, 0).children = Array.from({ length: 9 }, (_, index) => ({ id: `c-${index}`, type: "weekday", days: [1] }));
  }],
  ["an unknown node type", (c) => { when(c, 1).type = "between"; }],
  ["an unknown leaf field", (c) => { when(c, 1).rowId = "zhipu.five_hour"; }],
  ["an observe action with a preset", (c) => { kid(rule(c, 2), "then").preset = "zhipu"; }],
  ["a rule id with a space", (c) => { rule(c, 0).id = "rule 2"; }],
  ["an empty node id", (c) => { when(c, 1).id = ""; }],
];

test("the unmodified copy is the baseline for the refusals below", () => {
  expect(parsePolicy(JSON.stringify(copy()))).toEqual(schedule);
});

for (const [name, mutate] of rejected) {
  test(`version 3 refuses ${name}`, () => {
    const c = copy();
    mutate(c);
    expect(parsePolicy(JSON.stringify(c))).toBeUndefined();
  });
}

const refusedText: [string, string | null][] = [
  ["a fractional threshold", scheduleText.replace('"value": 20', '"value": 20.5')],
  ["a negative threshold", scheduleText.replace('"value": 20', '"value": -20')],
  ["an exponent", scheduleText.replace('"value": 20', '"value": 2e1')],
  ["a trailing decimal point", scheduleText.replace('"value": 20', '"value": 20.')],
  ["a duplicate key", scheduleText.replace('"timeZone": "Asia/Shanghai",', '"timeZone": "Asia/Shanghai", "timeZone": "Asia/Shanghai",')],
  ["an escaped duplicate key", scheduleText.replace('"timeZone": "Asia/Shanghai",', '"timeZone": "Asia/Shanghai", "\\u0074imeZone": "Asia/Shanghai",')],
  ["a prototype key", scheduleText.replace("{\n", '{\n  "__proto__": { "polluted": true },\n')],
  ["a constructor key", scheduleText.replace("{\n", '{\n  "constructor": { "polluted": true },\n')],
  ["a syntax error", scheduleText.slice(0, -1)],
  ["an oversized document", `${scheduleText}${" ".repeat(65_537)}`],
  ["the version 2 fallback shape", JSON.stringify({ ...schedule, fallback: "default" })],
  ["not a document", null],
];

for (const [name, text] of refusedText) {
  test(`the reader refuses ${name}`, () => {
    expect(text === null ? parsePolicy(42 as unknown as string) : parsePolicy(text)).toBeUndefined();
  });
}

test("every rule definitively false reaches the fallback; a clean winner is authorized", () => {
  expect(decide(WED_11, behind(WED_11))).toEqual({
    preset: "zhipu", reason: "fallback", ruleId: null, proof: proof(null, [], true),
  });
  expect(decide(WED_11, ahead(WED_11))).toEqual({
    preset: "default", reason: "rule matched", ruleId: "r2",
    proof: proof({ id: "r2", action: "select", preset: "default" }, [], true),
  });
  expect(decide(WED_11, [openaiBehind(WED_11), zhipuAt(WED_11, 20)])).toEqual({
    preset: "opencode-go", reason: "rule matched", ruleId: "r1",
    proof: proof({ id: "r1", action: "select", preset: "opencode-go" }, [], true),
  });
});

test("a later recommendation after an unknown rule is proved but never authorized", () => {
  const result = decide(WED_11, onlyZhipu(WED_11));
  expect(result).toEqual({
    reason: "earlier unknown", ruleId: "r1",
    proof: proof({ id: "r1", action: "select", preset: "opencode-go" }, [{ ruleId: "r2", nodeIds: ["g1", "c3", "c2"] }], false),
  });
  expect("preset" in result).toBe(false);
  expect(decide(WED_11, undefined)).toEqual({
    reason: "condition unknown", ruleId: "r2",
    proof: proof(null, [{ ruleId: "r2", nodeIds: ["g1", "c3", "c2"] }, { ruleId: "r1", nodeIds: ["c1"] }], false),
  });
});

test("an observe action recommends nothing", () => {
  expect(decide(WED_1230, behind(WED_1230))).toEqual({
    reason: "observed", ruleId: "midday-no-normal-task",
    proof: proof({ id: "midday-no-normal-task", action: "observe", preset: null }, [], false),
  });
  expect(decide(WED_1230, behind(WED_1230), { normalTask: true })).toMatchObject({ preset: "zhipu", reason: "fallback" });
});

test("the task flag is three-valued: a prompt makes it unknown, a timer leaves it false", () => {
  expect(decide(WED_1230, behind(WED_1230), prompt)).toEqual({
    reason: "condition unknown", ruleId: "midday-no-normal-task",
    proof: { rule: null, unknown: [{ ruleId: "midday-no-normal-task", nodeIds: ["midday-no-task-all", "midday-no-task-flag"] }], authorized: false, task: "unknown" },
  });
  expect(decide(WED_11, behind(WED_11), prompt)).toMatchObject({ preset: "zhipu", proof: { task: "unknown" } });
  expect(decide(WED_1230, behind(WED_1230), { normalTask: true }).proof?.task).toBe("normal");
});

test("the peak rule: inactive only by explicit statement, late reset to the minute, full unknown is a fact", () => {
  const zhipu = (percentRemaining: number, resetsAt?: string) =>
    [openaiBehind(WED_1530), peer(WED_1530, "zhipu", [row("zhipu", "five_hour", percentRemaining, resetsAt ? { resetsAt } : {})])];
  const inactive: TeamTrigger = { normalTask: false, windows: { zhipu: { five_hour: { state: "inactive-confirmed" } } } };
  // Production facts never state "inactive-confirmed": an active window that resets before 19:00 stays.
  expect(decide(WED_1530, zhipu(80, iso(WED_1530 + HOUR)))).toMatchObject({ preset: "zhipu", reason: "fallback" });
  expect(decide(WED_1530, zhipu(80, iso(WED_1530 + HOUR)), inactive))
    .toMatchObject({ preset: "opencode-go", ruleId: "peak-alternate", proof: { authorized: true } });
  // 19:30, 19:01 and a reset on the next local date are all late.
  for (const resetsAt of ["2026-12-23T11:30:00Z", "2026-12-23T11:01:00Z", "2026-12-23T16:30:00Z"]) {
    expect(decide(WED_1530, zhipu(80, resetsAt)))
      .toMatchObject({ preset: "opencode-go", reason: "rule matched", ruleId: "peak-alternate", proof: { authorized: true } });
  }
  // 19:00:59 is still within the 19:00 minute: the reset is not late.
  expect(decide(WED_1530, zhipu(80, "2026-12-23T11:00:59Z"))).toMatchObject({ preset: "zhipu", reason: "fallback" });
  // Full quota with an unknown window is a definite fact, unlike missing evidence.
  expect(decide(WED_1530, zhipu(100))).toEqual({
    preset: "opencode-go", reason: "rule matched", ruleId: "peak-alternate",
    proof: proof({ id: "peak-alternate", action: "select", preset: "opencode-go" }, [], true),
  });
  expect(decide(WED_1530, [openaiBehind(WED_1530)])).toEqual({
    reason: "condition unknown", ruleId: "r1",
    proof: proof(null, [
      { ruleId: "r1", nodeIds: ["c1"] },
      {
        ruleId: "peak-alternate",
        nodeIds: [
          "peak-alternate-any", "peak-inactive-branch", "peak-inactive-branch-state", "peak-active-late-branch",
          "peak-active-late-branch-state", "peak-active-late-branch-not-reset", "peak-active-late-branch-reset",
          "peak-full-unknown-branch", "peak-full-unknown-state", "peak-full-unknown-remaining",
        ],
      },
    ], false),
  });
});

test("production facts never state an inactive-confirmed window", () => {
  const now = WED_1530;
  const shapes: ProviderSnapshot[][] = [
    behind(now),
    [peer(now, "zhipu", [row("zhipu", "five_hour", 80)])],
    [{ ...zhipuAt(now, 80), okAtMs: now - 300_001 }],
    [zhipuAt(now, 150)],
    [],
  ];
  for (const providers of shapes) {
    for (const record of buildTeamFacts(schedule, quota(now, providers), now, none).records.values()) {
      expect(["active", "unknown"]).toContain(record.window.state);
    }
  }
});

test("a poisoned matching row makes the rule unknown; other periods never poison", () => {
  const zhipu = (rows: QuotaRow[]) => [openaiBehind(WED_11), peer(WED_11, "zhipu", rows)];
  for (const bad of [150, Number.NaN]) {
    expect(decide(WED_11, zhipu([
      row("zhipu", "five_hour", 10, { resetsAt: iso(WED_11 + HOUR) }),
      row("zhipu", "five_hour", bad, { id: "zhipu.other" }),
    ]))).toMatchObject({ reason: "condition unknown", ruleId: "r1", proof: { unknown: [{ ruleId: "r1", nodeIds: ["c1"] }] } });
  }
  expect(decide(WED_11, zhipu([
    row("zhipu", "five_hour", 80, { resetsAt: iso(WED_11 + HOUR) }),
    row("zhipu", "week", 150),
  ]))).toMatchObject({ preset: "zhipu", reason: "fallback" });
});

const expiringPair = (now: number, survivor: number) => [
  peer(now, "openai", [row("openai", "week", 10, { resetsAt: iso(now + 72 * HOUR) })]),
  peer(now, "zhipu", [
    row("zhipu", "five_hour", 20, { expiresAtMs: now + 1 }),
    row("zhipu", "five_hour", survivor, { id: "zhipu.other", expiresAtMs: now + 30_000 }),
  ]),
];

test("losing a candidate cannot promote a surviving row or authorize fallback", () => {
  const now = at("2026-12-25T02:00:00Z");
  const snapshot = quota(now, expiringPair(now, 60));
  expect(decideTeam(schedule, now, snapshot, none)).toMatchObject({ ruleId: "r1", preset: "opencode-go" });
  expect(decideTeam(schedule, now + 1, snapshot, none)).toMatchObject({
    reason: "condition unknown", ruleId: "r1", proof: { authorized: false },
  });
});

// Observe one leaf through the public decision, distinguishing false from a hold.
function answer(snapshot: QuotaSnapshotSuccess, when: TeamCondition, now = WED_11, trigger = none) {
  const result = decideTeam({
    ...schedule, rules: [{ id: "probe", enabled: true, when, then: { type: "observe" } }],
  }, now, snapshot, trigger);
  if (result.reason === "observed") return true;
  if (result.reason === "fallback") return false;
  expect(result.reason).toBe("condition unknown");
  return "unknown";
}

const numeric = (
  period: "week" | "five_hour", op: "lt" | "lte" | "gt" | "gte", value: number,
  type: "remaining" | "pacing-surplus" = "remaining",
): TeamCondition => ({ id: "check", type, source: { provider: "openai", period }, op, value });
const fiveReport = (account: string, percent: number, hours = 1) =>
  row("openai", "five_hour", percent, { account, resetsAt: iso(WED_11 + hours * HOUR) });
const droppedFive = { id: "openai.five_hour", type: "quota", window: "five_hour" } as const;
const droppedA = { ...droppedFive, account: "private-A" };
const scoped = { providerId: "openai", reasons: ["opaque"], droppedRows: [droppedA] };
const reports = (rows: QuotaRow[], exclusions: QuotaSnapshotSuccess["exclusions"] = []) =>
  quota(WED_11, [peer(WED_11, "openai", rows)], exclusions);

test("staggered OpenAI windows use independent reporting accounts for each leaf", () => {
  const snapshot = reports([
    row("openai", "week", 90, { account: "A", resetsAt: iso(WED_11 + 29.5 * HOUR) }),
    row("openai", "week", 37, { account: "B", resetsAt: iso(WED_11 + 132 * HOUR) }),
    fiveReport("B", 8, 46 / 60),
  ]);
  for (const [period, remaining, surplus] of [["week", 90, 72.4], ["five_hour", 8, -7.3]] as const) {
    expect(answer(snapshot, numeric(period, "gte", remaining))).toBe(true);
    expect(answer(snapshot, numeric(period, "gt", remaining))).toBe(false);
    expect(answer(snapshot, numeric(period, "gte", surplus - 0.05, "pacing-surplus"))).toBe(true);
    expect(answer(snapshot, numeric(period, "gt", surplus + 0.05, "pacing-surplus"))).toBe(false);
  }
  expect(answer(snapshot, { id: "both", type: "all", children: [
    { ...numeric("week", "gte", 90), id: "weekly" }, numeric("five_hour", "gte", 8),
  ] })).toBe(true);
});

test("a dropped report widens only its period, even with an identical surviving id; labels stay private", () => {
  for (const extra of [[], [fiveReport("private-A", 95)]]) {
    const snapshot = reports([
      ...extra, fiveReport("private-B", 60), row("openai", "week", 50, { account: "private-A" }),
    ], [scoped]);
    expect(answer(snapshot, numeric("five_hour", "gte", 60))).toBe(true);
    expect(answer(snapshot, numeric("five_hour", "gt", 60))).toBe("unknown");
    expect(answer(snapshot, numeric("five_hour", "lte", 60))).toBe("unknown");
    expect(answer(snapshot, numeric("five_hour", "gt", 40, "pacing-surplus"))).toBe("unknown");
    expect(answer(snapshot, numeric("week", "lte", 50))).toBe(true);
    const facts = buildTeamFacts(schedule, snapshot, WED_11, none);
    const decision = decideTeam(schedule, WED_11, snapshot, none);
    expect(JSON.stringify([[...facts.records], decision, decision.proof])).not.toContain("private-");
  }
});

test("labelled revalidation preserves a lower bound from the surviving account", () => {
  const snapshot = reports([{ ...fiveReport("A", 20), expiresAtMs: WED_11 + 1 }, fiveReport("B", 60)]);
  expect(answer(snapshot, numeric("five_hour", "lte", 20), WED_11 + 1)).toBe(false);
  expect(answer(snapshot, numeric("five_hour", "lte", 60), WED_11 + 1)).toBe("unknown");
});

test("raw duplicate providers cannot authorize selection or fallback after quota filtering", async () => {
  const openai = (...rows: QuotaRow[]) => peer(WED_11, "openai", rows);
  const a = fiveReport("A", 92);
  const b = fiveReport("B", 12);
  const expired = { ...b, expiresAtMs: WED_11 };
  const fresh = openai(a);
  const dropped = openai(expired);
  for (const duplicates of [
    [fresh, dropped],
    [dropped, fresh],
    [fresh, openai({ ...expired, window: "week", id: "openai.week" })],
    [fresh, openai({ ...expired, type: "usage" })],
    [fresh, openai(b)],
    [openai({ ...a, expiresAtMs: WED_11 }), dropped],
    [openai(a, { ...expired, account: "A" }), dropped],
  ]) {
    // Keep a successful snapshot even when both OpenAI entries disappear.
    const { snapshot } = quota(WED_11, [...duplicates, zhipuAt(WED_11, 80)]);
    const ctx = { rpc: () => ({ snapshot: async () => ({ snapshot }) }) } as unknown as Pick<Plugin.Context, "rpc">;
    const result = await readQuotaSnapshot(ctx, { now: () => WED_11 });
    if (!result.ok) throw Error(result.reason);
    for (const exclusion of result.exclusions) expect(exclusion).not.toHaveProperty("droppedRows");
    for (const op of ["gte", "lt"] as const) {
      const decision = decideTeam({
        ...schedule,
        rules: [{
          id: "probe", enabled: true, when: numeric("five_hour", op, 90),
          then: { type: "select", preset: "default" },
        }],
      }, WED_11, result, none);
      expect(decision).toMatchObject({
        reason: "condition unknown", ruleId: "probe", proof: { authorized: false },
      });
      expect(decision.preset).toBeUndefined();
    }
  }
});

test("ambiguous exclusions, absent providers and mixed account labels fail closed across periods", () => {
  const week = row("openai", "week", 80, { account: "B" });
  const plain = row("openai", "week", 80);
  const opaque = { providerId: "openai", reasons: ["row openai.five_hour: expired"] };
  for (const snapshot of [
    reports([week], [opaque]),
    reports([week], [{ ...opaque, droppedRows: [] }]),
    reports([week], [scoped, scoped]),
    reports([week], [{ ...scoped, reasons: ["one", "two"] }]),
    reports([week], [{ ...scoped, droppedRows: [{ ...droppedA, id: "other.five_hour" }] }]),
    reports([week], [{ ...scoped, droppedRows: [droppedFive] }]),
    reports([plain], [scoped]),
    reports([plain, fiveReport("A", 40)]),
    quota(WED_11, [], [scoped]),
  ]) {
    expect(answer(snapshot, numeric("week", "gte", 50))).toBe("unknown");
    expect(answer(snapshot, numeric("five_hour", "gte", 0))).toBe("unknown");
  }
});

test("noncandidate drops do not count, even with period-like ids and no account", () => {
  const snapshot = reports([fiveReport("B", 60)], [{
    ...scoped, reasons: ["one", "two"], droppedRows: [
      { ...droppedFive, type: "usage" }, { id: droppedFive.id, type: "quota" },
    ],
  }]);
  expect(answer(snapshot, numeric("five_hour", "lte", 60))).toBe(true);
});

test("window and reset leaves require unanimity; multi-account overrides are ignored", () => {
  const source = { provider: "openai", period: "five_hour" } as const;
  const state = { id: "state", type: "window-state", source, value: "unknown" } as const;
  const reset = { id: "reset", type: "reset-by", source, time: "13:00" } as const;
  const early = fiveReport("A", 50);
  const late = fiveReport("B", 70, 3);
  const noReset = row("openai", "five_hour", 50, { account: "A" });
  expect(answer(reports([early, late]), reset)).toBe("unknown");
  expect(answer(reports([early, fiveReport("B", 70)]), reset)).toBe(true);
  expect(answer(reports([fiveReport("A", 50, 4), late]), reset)).toBe(false);
  expect(answer(reports([early, late]), state, WED_11, {
    normalTask: false, windows: { openai: { five_hour: { state: "unknown" } } },
  })).toBe(false);
  expect(answer(reports([noReset, late]), state)).toBe("unknown");
  expect(answer(reports([noReset, { ...noReset, account: "B" }]), state)).toBe(true);
  for (const leaf of [state, reset]) expect(answer(reports([late], [scoped]), leaf)).toBe("unknown");
});

test("best surplus uses its own span; conflicting dates only widen that account's pacing", () => {
  const rows = [fiveReport("A", 90, 4), fiveReport("B", 60, 1)];
  const exact = reports(rows);
  expect(answer(exact, numeric("five_hour", "gte", 40, "pacing-surplus"))).toBe(true);
  expect(answer(exact, numeric("five_hour", "gt", 40, "pacing-surplus"))).toBe(false);
  const conflict = reports([...rows, fiveReport("A", 70, 2)]);
  expect(answer(conflict, numeric("five_hour", "gt", 40, "pacing-surplus"))).toBe("unknown");
  expect(answer(conflict, numeric("five_hour", "lte", 70))).toBe(true);
});

test("losing either reporter never flips a comparison; definite bounds survive both completions", () => {
  for (const type of ["remaining", "pacing-surplus"] as const) {
    for (const op of ["lt", "lte", "gt", "gte"] as const) {
      for (const threshold of [0, 20, 40, 60, 80, 100]) {
        const leaf = numeric("five_hour", op, threshold, type);
        for (const [fixed, lost] of [[20, 60], [60, 20]] as const) {
          const known = fiveReport("B", fixed);
          const partial = answer(reports([known], [scoped]), leaf);
          const testValue = (value: number) => answer(reports([known, fiveReport("private-A", value)]), leaf);
          if (partial !== "unknown") {
            expect(testValue(lost)).toBe(partial);
            expect(testValue(0)).toBe(partial);
            expect(testValue(100)).toBe(partial);
          }
        }
      }
    }
  }
});

test("the whole row with the least remaining wins; an exact tie goes to the smaller id", () => {
  const zhipu = (rows: QuotaRow[]) => [openaiBehind(WED_11), peer(WED_11, "zhipu", rows)];
  expect(decide(WED_11, zhipu([
    row("zhipu", "five_hour", 20, { id: "zhipu.b", resetsAt: iso(WED_11 + HOUR) }),
    row("zhipu", "five_hour", 21, { id: "zhipu.a", resetsAt: iso(WED_11 + 2 * HOUR) }),
  ]))).toMatchObject({ preset: "opencode-go", ruleId: "r1" });
  // The smaller id has no reset date: its window is unknown, so the peak rule cannot decide.
  expect(decide(WED_1530, [
    openaiBehind(WED_1530),
    peer(WED_1530, "zhipu", [
      row("zhipu", "five_hour", 50, { id: "zhipu.a" }),
      row("zhipu", "five_hour", 50, { id: "zhipu.b", resetsAt: iso(WED_1530 + HOUR) }),
    ]),
  ])).toMatchObject({ reason: "condition unknown", ruleId: "peak-alternate" });
});

test("a row counts only when it is a candidate for exactly that provider and period", () => {
  const five = (extra: Partial<QuotaRow>) => row("zhipu", "five_hour", 15, extra);
  const zhipu = (rows: QuotaRow[]) => [openaiBehind(WED_11), peer(WED_11, "zhipu", rows)];
  const unknown = { reason: "condition unknown", ruleId: "r1" };
  // Unlimited, usage, balance and status rows and a budget without a percent are not candidates.
  expect(decide(WED_11, zhipu([
    five({ text: "Unlimited" }), five({ type: "usage" }), five({ type: "balance" }), five({ type: "status" }),
    row("zhipu", "five_hour", undefined, { type: "budget" }),
  ]))).toMatchObject(unknown);
  expect(decide(WED_11, zhipu([five({ type: "budget" })]))).toMatchObject({ preset: "opencode-go", ruleId: "r1" });
  // A quota row without a percent poisons the period it matches.
  expect(decide(WED_11, zhipu([row("zhipu", "five_hour", undefined)]))).toMatchObject(unknown);
  // Another provider's row, or another period, is not this source.
  expect(decide(WED_11, zhipu([row("openai", "five_hour", 5, { id: "zhipu.foreign" })]))).toMatchObject(unknown);
  expect(decide(WED_11, zhipu([row("zhipu", "day", 5)]))).toMatchObject(unknown);
});

test("only a fresh, unique, unexcluded provider snapshot is evidence", () => {
  const now = WED_11;
  const openai = (freshness: { okAtMs?: number | undefined; error?: ProviderSnapshot["error"] }) =>
    ({ ...openaiBehind(now), ...freshness });
  const run = (providers: ProviderSnapshot[], exclusions: QuotaSnapshotSuccess["exclusions"] = []) =>
    decide(now, providers, none, schedule, exclusions);
  const matched = { preset: "opencode-go", reason: "rule matched" };
  const earlier = { reason: "earlier unknown", ruleId: "r1" };
  expect(run([openai({ okAtMs: now - 300_000 }), zhipuAt(now, 10)])).toMatchObject(matched);
  for (const freshness of [{ okAtMs: now - 300_001 }, { okAtMs: undefined }, { okAtMs: now + 1 }, { okAtMs: now, error: { code: "network" as const } }]) {
    expect(run([openai(freshness), zhipuAt(now, 10)])).toMatchObject(earlier);
  }
  expect(run([openaiBehind(now), zhipuAt(now, 10), zhipuAt(now, 10)])).toMatchObject({ reason: "condition unknown", ruleId: "r1" });
  expect(run([openaiBehind(now), zhipuAt(now, 10)], [{ providerId: "zhipu", reasons: ["private"] }]))
    .toMatchObject({ reason: "condition unknown", ruleId: "r1" });
  const dated = (generatedAtMs: number) => {
    const evidence = quota(now, behind(now));
    return decideTeam(schedule, now, { ...evidence, snapshot: { ...evidence.snapshot, generatedAtMs } }, none);
  };
  expect(dated(now - 300_001)).toMatchObject({ reason: "condition unknown", ruleId: "r2" });
  expect(dated(now + 1)).toMatchObject({ reason: "condition unknown", ruleId: "r2" });
});

test("pacing needs one unanimous window and prefers the provider's start", () => {
  const now = WED_11;
  const week = row("openai", "week", 100, { resetsAt: iso(now + 24 * HOUR) });
  const openai = (rows: QuotaRow[]) => [peer(now, "openai", [week, ...rows]), zhipuAt(now, 10)];
  // A start that is not yet, or not a date, drops the row: r2 stays unknown.
  const unknown = { reason: "earlier unknown", ruleId: "r1", proof: { unknown: [{ ruleId: "r2", nodeIds: ["g1", "c2"] }] } };
  // Two candidate rows disagree on their window: no pace can be derived.
  expect(decide(now, openai([
    row("openai", "five_hour", 100, { resetsAt: iso(now + 4 * HOUR) }),
    row("openai", "five_hour", 100, { id: "openai.later", resetsAt: iso(now + 5 * HOUR) }),
  ]))).toMatchObject({ reason: "earlier unknown", proof: { unknown: [{ ruleId: "r2", nodeIds: ["g1", "c2"] }] } });
  // Unanimous: the least row (50 against an expected 80) is behind its pace.
  // Had the larger row been taken, r2 would have held and selected default.
  expect(decide(now, openai([
    row("openai", "five_hour", 100, { id: "openai.a", resetsAt: iso(now + 4 * HOUR) }),
    row("openai", "five_hour", 50, { id: "openai.b", resetsAt: iso(now + 4 * HOUR) }),
  ]))).toMatchObject({ preset: "opencode-go", reason: "rule matched", ruleId: "r1" });
  // A provider start ten minutes ago makes 100% only 14.3 points ahead: below
  // 15, so r2 is false and r1 holds. The derived start would give 80: default.
  const started = (windowStartedAt: string) =>
    openai([row("openai", "five_hour", 100, { resetsAt: iso(now + HOUR), windowStartedAt })]);
  expect(decide(now, started(iso(now - 10 * MINUTE)))).toMatchObject({ preset: "opencode-go", reason: "rule matched", ruleId: "r1" });
  expect(decide(now, started(iso(now - 4 * HOUR)))).toMatchObject({ preset: "default", ruleId: "r2" });
  // A start that is not yet, or not a date, drops the row.
  for (const windowStartedAt of [iso(now + MINUTE), "not-a-date"]) expect(decide(now, started(windowStartedAt))).toMatchObject(unknown);
});

test("paces use exactly five hours and seven days", () => {
  const now = WED_11;
  const openai = (five: QuotaRow, seven: QuotaRow) => [peer(now, "openai", [seven, five]), zhipuAt(now, 10)];
  const pending = (nodeId: string) => ({ reason: "earlier unknown", ruleId: "r1", proof: { unknown: [{ ruleId: "r2", nodeIds: ["g1", nodeId] }] } });
  // A reset further than one window away leaves no start inside the past.
  expect(decide(now, openai(
    row("openai", "five_hour", 100, { resetsAt: iso(now + 12 * HOUR) }),
    row("openai", "week", 100, { resetsAt: iso(now + 24 * HOUR) }),
  ))).toMatchObject(pending("c2"));
  expect(decide(now, openai(
    row("openai", "five_hour", 100, { resetsAt: iso(now + HOUR) }),
    row("openai", "week", 100, { resetsAt: iso(now + 8 * 24 * HOUR) }),
  ))).toMatchObject(pending("c3"));
  // Six days into a seven-day window: 100% is only 14.3 points ahead, so r2 is
  // false and r1 holds. A seven-day window read as shorter would select default.
  expect(decide(now, openai(
    row("openai", "five_hour", 100, { resetsAt: iso(now + HOUR) }),
    row("openai", "week", 100, { resetsAt: iso(now + 6 * 24 * HOUR) }),
  ))).toMatchObject({ preset: "opencode-go", reason: "rule matched", ruleId: "r1" });
});

test("all and any settle as soon as a child decides", () => {
  const now = WED_11;
  // The week row is poisoned and the five-hour row is behind: r2 is definitely false.
  expect(decide(now, [
    peer(now, "openai", [
      row("openai", "week", 150, { resetsAt: iso(now + 24 * HOUR) }),
      row("openai", "five_hour", 10, { resetsAt: iso(now + 4 * HOUR) }),
    ]),
    zhipuAt(now, 10),
  ])).toMatchObject({ preset: "opencode-go", reason: "rule matched", proof: { authorized: true } });
  // On a weekend the time rules are definitely false, whatever the quota says.
  expect(decide(SUN_1530, [openaiBehind(SUN_1530)])).toMatchObject({
    reason: "condition unknown", ruleId: "r1", proof: { unknown: [{ ruleId: "r1", nodeIds: ["c1"] }] },
  });
});

test("time ranges are half-open on the minute", () => {
  const late = at("2026-12-23T05:59:59.999Z");
  expect(decide(late, behind(late))).toMatchObject({ reason: "observed" });
  const peak = at("2026-12-23T06:00:00.000Z");
  expect(decide(peak, behind(peak))).toMatchObject({ preset: "zhipu", reason: "fallback" });
});

test("a disabled rule is skipped, and only enabled source leaves need quota", () => {
  const disabled: TeamConfig = {
    ...schedule,
    rules: schedule.rules.map((item) => item.id === "r1" ? { ...item, enabled: false } : item),
  };
  expect(decide(WED_11, low(WED_11), none, disabled)).toMatchObject({ preset: "zhipu", reason: "fallback" });
  expect(teamNeedsQuota(schedule)).toBe(true);
  const timed: TeamConfig = {
    ...schedule,
    rules: [
      { id: "before", enabled: true, when: range("before-time", "12:00", "13:00"), then: { type: "select", preset: "zhipu" } },
      { id: "after", enabled: true, when: range("after-time", "13:00", "14:00"), then: { type: "select", preset: "zhipu" } },
    ],
    fallback: { type: "select", preset: "default" },
  };
  expect(teamNeedsQuota(timed)).toBe(false);
  expect(teamNeedsQuota({ ...schedule, rules: schedule.rules.map((item) => ({ ...item, enabled: false })) })).toBe(false);
});

test("the proof is bounded and closed", () => {
  const leaves = (index: number) => Array.from({ length: 8 }, (_, inner) => ({
    id: `cap-${index}-${inner}`, type: "remaining" as const, source: zhipuWindow, op: "gt" as const, value: 0,
  }));
  const capped: TeamConfig = {
    ...schedule,
    rules: [{
      id: "cap-rule", enabled: true,
      when: {
        id: "cap-all", type: "all",
        children: Array.from({ length: 8 }, (_, index) => ({ id: `cap-any-${index}`, type: "any" as const, children: leaves(index) })),
      },
      then: { type: "select", preset: "zhipu" },
    }],
  };
  const { proof: found } = decideTeam(capped, WED_11, undefined, none);
  if (!found) throw Error("missing proof");
  expect(found.unknown).toEqual([{
    ruleId: "cap-rule",
    nodeIds: [
      "cap-all", "cap-any-0", ...Array.from({ length: 8 }, (_, index) => `cap-0-${index}`),
      "cap-any-1", ...Array.from({ length: 5 }, (_, index) => `cap-1-${index}`),
    ],
  }]);
  expect(found.unknown[0]?.nodeIds).toHaveLength(16);
  expect(teamProofSchema.safeParse(found).success).toBe(true);
});

test("an unusable instant is an invalid time, never a decision", () => {
  for (const now of [Number.NaN, 1.5, -1, 8_640_000_000_000_000]) {
    expect(decideTeam(schedule, now, undefined, none)).toEqual({ reason: "invalid time" });
  }
});

test("records expose freshness, the window and the pace they derived", () => {
  const now = WED_11;
  const reset = iso(now + HOUR);
  const start = iso(now - 4 * HOUR);
  const records = buildTeamFacts(schedule, quota(now, behind(now)), now, none).records;
  expect(records.get(teamRecordKey({ provider: "zhipu", period: "five_hour" }))).toEqual({
    provider: "zhipu", period: "five_hour", freshness: "fresh", present: true, remainingPercent: 80,
    window: { state: "active", resetsAt: reset, windowStartedAt: start }, pacing: { startedAt: start, resetsAt: reset },
  });
  expect(buildTeamFacts(schedule, undefined, now, none).records.get(teamRecordKey({ provider: "openai", period: "week" }))).toEqual({
    provider: "openai", period: "week", freshness: "unknown", present: false, remainingPercent: null,
    window: { state: "unknown", resetsAt: null, windowStartedAt: null }, pacing: null,
  });
});

test("the policy clock is the shared Shanghai clock", () => {
  const midday = schedule.rules[2]?.when;
  const peak = schedule.rules[3]?.when;
  if (!midday || midday.type !== "all" || !peak || peak.type !== "any") throw Error("schedule shape");
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const within = (node: TeamCondition, clock: ReturnType<typeof localInfo>) => {
    if (node.type !== "all") return false;
    const [days, window] = node.children;
    if (!days || days.type !== "weekday" || !window || window.type !== "time-range") return false;
    return days.days.includes(clock.isoWeekday) && clock.minutesOfDay >= minutes(window.start) && clock.minutesOfDay < minutes(window.end);
  };
  for (let hour = 0; hour < 7 * 24; hour += 1) {
    const now = WED_11 + hour * HOUR;
    const clock = localInfo(new Date(now), "Asia/Shanghai");
    const shared = shanghaiClock(new Date(now));
    expect(clock.minutesOfDay).toBe(shared.minutesOfDay);
    expect(clock.isoWeekday).toBe(shared.weekdayIndex || 7);
    expect(within(midday, clock)).toBe(shared.isWeekday && shared.prePeak);
    const first = peak.children[0];
    expect(first ? within(first, clock) : false).toBe(shared.isWeekday && shared.peak);
  }
});

// ---- Runtime: the version 2 fences in front of the team decision ----

const id = "ses_test";
const key = `trophilot.v3.auto.${id}`;
const once = { action: "apply-once" } as const;
const preview = { action: "preview" } as const;
const look = { action: "status" } as const;
const inspect = { evidence: true } as const;
const setAuto = (value: boolean) => ({ action: "auto", enabled: value } as const);

type Fake = {
  now: number;
  preset: string;
  bound: boolean;
  team: boolean | "wrong";
  receipt: boolean;
  readback: boolean;
  session: { parentID?: string };
  providers: (now: number) => ProviderSnapshot[];
  read: () => Promise<void>;
  apply: () => Promise<void>;
  save: () => Promise<void>;
  verify: () => Promise<void>;
  load: () => Promise<void>;
  quota: () => Promise<void>;
};

function fixture(policy: TeamConfig, setup: Partial<Fake> = {}, options: RuntimeOptions = {}) {
  const fake: Fake = {
    now: WED_11, preset: "private", bound: true, team: true, receipt: true, readback: true, session: {}, providers: behind,
    read: async () => {}, apply: async () => {}, save: async () => {}, verify: async () => {}, load: async () => {}, quota: async () => {},
    ...setup,
  };
  const timers = new Map<() => void, number>();
  const storage = new Map<string, unknown>();
  const calls: string[] = [];
  const applied: string[] = [];
  // Slim reports the primary team of the preset a session is bound to.
  const state = (sessionID: string, presetName: string, team: boolean | "wrong") => {
    const base = {
      sessionID, affects: "future-children-only" as const,
      status: fake.bound ? ("bound" as const) : ("unbound" as const),
      presetName: fake.bound ? presetName : null,
    };
    const roles = (TEAM_PRESETS as readonly string[]).includes(presetName) ? policy.presets[presetName as TeamPresetName].roles : undefined;
    if (team === false || roles === undefined) return base;
    return {
      ...base,
      team: {
        agentModels: Object.fromEntries(Object.entries(roles).map(([name, need]) => [name, team === "wrong" ? `${need.model}-other` : need.model])),
        agentVariants: Object.fromEntries(Object.entries(roles).map(([name, need]) => [name, need.variant])),
        inheritance: {},
      },
    };
  };
  const ctx = {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        await fake.verify();
        return { id: sessionID, ...fake.session };
      },
    },
    storage: {
      async get(name: string) {
        await fake.load();
        return storage.get(name);
      },
      async set(name: string, value: boolean) {
        calls.push("save");
        await fake.save();
        storage.set(name, value);
      },
    },
    rpc(def: { id: string }) {
      if (def.id === QUOTA_RPC_ID) {
        return {
          async snapshot({ sessionID }: { sessionID: string }) {
            calls.push("quota");
            await fake.quota();
            return {
              snapshot: {
                sessionID, version: 6, resetNotices: [], serverId: "private", generatedAtMs: fake.now, revision: 0,
                providers: fake.providers(fake.now),
              },
            };
          },
        };
      }
      if (def.id !== slimSessionPresetRpcID) throw new Error("unexpected RPC");
      return {
        async read({ sessionID }: { sessionID: string }) {
          calls.push("read");
          await fake.read();
          return state(sessionID, fake.preset, applied.length > 0 ? fake.readback : fake.team);
        },
        async apply({ sessionID, presetName }: { sessionID: string; presetName: string }) {
          calls.push("apply");
          applied.push(sessionID);
          await fake.apply();
          fake.preset = presetName;
          fake.bound = true;
          return state(sessionID, presetName, fake.receipt);
        },
      };
    },
  } as unknown as RuntimeContext;
  const runtime = createRuntime(ctx, policy, {
    now: () => fake.now, timeoutMs: 500,
    schedule(callback, delay) {
      timers.set(callback, delay);
      return () => { timers.delete(callback); };
    },
    ...options,
  });
  const tick = async () => {
    const [[callback, delay]] = [...timers];
    timers.delete(callback);
    fake.now += delay;
    callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { fake, timers, storage, calls, applied, runtime, tick, ctx };
}

test("v3 neither inherits nor changes the v2 session grant, including on rollback", async () => {
  const oldKey = `trophilot.v1.auto.${id}`;
  const v2 = parsePresetConfig(JSON.stringify({
    version: 2, auto: false,
    presets: { default: { slim: "base", roles: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } } } },
    rules: [], fallback: "default",
  }));
  if (!v2) throw Error("invalid v2 fixture");
  for (const prior of [true, false]) {
    const { ctx, runtime, storage, calls, timers } = fixture(schedule, { providers: low });
    storage.set(oldKey, prior);
    await runtime.activity(id);
    expect(calls).toEqual([]);
    expect(timers.size).toBe(0);
    expect((await runtime.control(id, look)).enabled).toBe(false);
    await runtime.control(id, setAuto(!prior));
    expect(storage.get(key)).toBe(!prior);
    expect(storage.get(oldKey)).toBe(prior);
    expect((await createRuntime(ctx, v2).control(id, look)).enabled).toBe(prior);
  }
});

test("auto stays off until the session enables it, and enabling writes only that session's setting", async () => {
  const { runtime, calls, storage, timers } = fixture(schedule);
  await runtime.activity(id);
  expect(calls).toEqual([]);
  expect(storage.size).toBe(0);
  expect(timers.size).toBe(0);
  expect(await runtime.control(id, look)).toMatchObject({ enabled: false, decision: { result: "hold", reason: "auto disabled" } });
  expect(await runtime.control(id, setAuto(true))).toMatchObject({ enabled: true, decision: { result: "unchanged", reason: "auto enabled" } });
  expect([...storage]).toEqual([[key, true]]);
  expect(calls).toEqual(["save"]);
});

test("a manual apply writes the authorized recommendation exactly once, then reports it unchanged", async () => {
  const { runtime, calls, applied, fake } = fixture(schedule, { providers: low });
  const first = await runtime.control(id, once);
  expect(first).toMatchObject({ enabled: false, decision: { result: "applied", reason: "rule matched", preset: "opencode-go" } });
  expect(Object.keys(first.decision).sort()).toEqual(["at", "preset", "reason", "result"]);
  expect(calls).toEqual(["quota", "read", "apply", "read"]);
  expect(applied).toEqual([id]);
  expect(fake.preset).toBe("opencode-go");
  const second = await runtime.control(id, once);
  expect(second.decision).toMatchObject({ result: "unchanged", reason: "rule matched", preset: "opencode-go" });
  expect(calls).toEqual(["quota", "read", "apply", "read", "quota", "read"]);
  expect(applied).toEqual([id]);
});

test("an unconfirmed apply or a failed readback is reported as failed", async () => {
  const mismatch = fixture(schedule, { providers: low, readback: false });
  expect(await mismatch.runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "readback mismatch" } });
  expect(mismatch.calls).toEqual(["quota", "read", "apply", "read"]);
  const missing = fixture(schedule, { providers: low, receipt: false });
  expect(await missing.runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "apply unconfirmed" } });
  // Even an ambiguous apply is observed independently; the receipt is not repaired.
  expect(missing.calls).toEqual(["quota", "read", "apply", "read"]);
  const glance = fixture(schedule, { providers: low });
  expect(await glance.runtime.control(id, preview)).toMatchObject({ decision: { result: "selected", reason: "rule matched", preset: "opencode-go" } });
  expect(glance.calls).toEqual(["quota", "read"]);
  expect(glance.applied).toEqual([]);
});

test("a later recommendation never authorizes a write while an earlier rule is unknown", async () => {
  const { runtime, calls, applied, fake, storage, tick } = fixture(schedule, { providers: onlyZhipu });
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "earlier unknown" } });
  expect(await runtime.control(id, preview)).toMatchObject({ decision: { result: "hold", reason: "earlier unknown" } });
  expect(calls).toEqual(["quota", "quota"]);
  expect(applied).toEqual([]);
  // Neither a prompt wake nor the timer changes that, even with auto on.
  await runtime.control(id, setAuto(true));
  await runtime.activity(id);
  await runtime.activity(id);
  await tick();
  expect(applied).toEqual([]);
  expect(fake.preset).toBe("private");
  expect(calls).toEqual(["quota", "quota", "save", "quota", "quota", "quota"]);
  expect([...storage]).toEqual([[key, true]]);
});

test("an observe decision never writes", async () => {
  const { runtime, calls, applied } = fixture(schedule, { now: WED_1230, providers: behind });
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "observed" } });
  expect(calls).toEqual(["quota"]);
  expect(applied).toEqual([]);
});

test("status shows the winner, the unknown rules and whether the decision authorizes", async () => {
  const unknown = fixture(schedule, { providers: onlyZhipu });
  const result = await unknown.runtime.control(id, look, undefined, inspect);
  const evidence = result.evidence;
  if (!evidence) throw Error("missing evidence");
  expect(evidence).toMatchObject({
    target: null, hold: "earlier unknown", apply: { eligible: false, reason: "no target" },
    team: {
      rule: { id: "r1", action: "select", preset: "opencode-go" },
      unknown: [{ ruleId: "r2", nodeIds: ["g1", "c3", "c2"] }], authorized: false, task: "none",
    },
  });
  expect(teamStatusEvidenceSchema.safeParse(evidence).success).toBe(true);
  // The version 2 evidence contract stays closed to every team field.
  expect(statusEvidenceSchema.safeParse(evidence).success).toBe(false);
  const bare = { ...evidence };
  Reflect.deleteProperty(bare, "team");
  expect(teamStatusEvidenceSchema.safeParse(bare).success).toBe(false);

  const chosen = fixture(schedule, { providers: low });
  const proved = await chosen.runtime.control(id, look, undefined, inspect);
  expect(proved.evidence).toMatchObject({
    target: { preset: "opencode-go", reason: "rule matched", slim: "opencode-go" }, hold: null, apply: { eligible: true },
    team: { rule: { id: "r1", action: "select", preset: "opencode-go" }, unknown: [], authorized: true, task: "none" },
  });
  if (!proved.evidence) throw Error("missing evidence");
  expect(teamStatusEvidenceSchema.safeParse(proved.evidence).success).toBe(true);
  expect(statusEvidenceSchema.safeParse(proved.evidence).success).toBe(false);
});

test("a prompt makes the task unknown; a timer or a manual control leaves it false", async () => {
  const woken = fixture(schedule, { now: WED_1230, providers: behind });
  await woken.runtime.control(id, setAuto(true));
  await woken.runtime.activity(id);
  expect((await woken.runtime.control(id, look)).recent[0]).toMatchObject({ result: "hold", reason: "condition unknown" });
  await woken.tick();
  expect((await woken.runtime.control(id, look)).recent[0]).toMatchObject({ result: "hold", reason: "observed" });
  expect(woken.applied).toEqual([]);
  const manual = fixture(schedule, { now: WED_1230, providers: behind });
  expect((await manual.runtime.control(id, look, undefined, inspect)).evidence)
    .toMatchObject({ hold: "observed", team: { task: "none", authorized: false } });
});

test("the decision is checked again next to the write: the same preset from another rule does not apply", async () => {
  const timed: TeamConfig = {
    ...schedule,
    rules: [
      { id: "before", enabled: true, when: range("before-time", "12:00", "13:00"), then: { type: "select", preset: "zhipu" } },
      { id: "after", enabled: true, when: range("after-time", "13:00", "14:00"), then: { type: "select", preset: "zhipu" } },
    ],
    fallback: { type: "select", preset: "default" },
  };
  const edge = at("2026-12-23T04:59:59.999Z");
  const still = fixture(timed, { now: edge });
  expect(await still.runtime.control(id, once)).toMatchObject({ decision: { result: "applied", reason: "rule matched", preset: "zhipu" } });
  expect(still.calls).toEqual(["read", "apply", "read"]);
  const moved = fixture(timed, { now: edge });
  let loads = 0;
  moved.fake.load = async () => {
    loads += 1;
    if (loads === 2) moved.fake.now += 1;
  };
  expect(await moved.runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "decision expired" } });
  expect(moved.calls).toEqual(["read"]);
  expect(moved.applied).toEqual([]);
  const raced = fixture(timed, { now: edge });
  raced.fake.read = async () => { raced.fake.now += 1; };
  expect((await raced.runtime.control(id, look, undefined, inspect)).evidence?.apply)
    .toEqual({ eligible: false, reason: "stale" });
  const landed = fixture(timed, { now: edge });
  landed.fake.apply = async () => { landed.fake.now += 1; };
  expect((await landed.runtime.control(id, once)).decision).toMatchObject({ result: "failed", reason: "decision expired" });
  expect(landed.calls).toEqual(["read", "apply", "read"]);
});

test("an expired nonwinning candidate blocks status and apply even if r1 would still select opencode-go", async () => {
  for (const action of [look, once]) {
    const { fake, runtime, calls, applied } = fixture(schedule, { providers: now => expiringPair(now, 10) });
    fake.read = async () => { fake.now += 1; };
    const result = await runtime.control(id, action, undefined, inspect);
    if (action === look) expect(result.evidence?.apply).toEqual({ eligible: false, reason: "stale" });
    else expect(result.decision).toMatchObject({ result: "hold", reason: "decision expired" });
    expect(calls).toEqual(["quota", "read"]);
    expect(applied).toEqual([]);
  }
});

test("the authorization is checked again next to the write", async () => {
  // Openai is 299 s old when read: fresh. Two seconds later it is stale, and r2 becomes unknown.
  const aging = (now: number) => [
    zhipuAt(now, 10),
    peer(now - 299_000, "openai", [
      row("openai", "five_hour", 10, { resetsAt: iso(now + 4 * HOUR) }),
      row("openai", "week", 10, { resetsAt: iso(now + 6 * 24 * HOUR) }),
    ]),
  ];
  const still = fixture(schedule, { providers: aging });
  expect(await still.runtime.control(id, once)).toMatchObject({ decision: { result: "applied", preset: "opencode-go" } });
  const aged = fixture(schedule, { providers: aging });
  let loads = 0;
  aged.fake.load = async () => {
    loads += 1;
    if (loads === 2) aged.fake.now += 2000;
  };
  expect(await aged.runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "decision expired" } });
  expect(aged.calls).toEqual(["quota", "read"]);
  expect(aged.applied).toEqual([]);
  const raced = fixture(schedule, { providers: aging });
  raced.fake.read = async () => { raced.fake.now += 2000; };
  expect((await raced.runtime.control(id, look, undefined, inspect)).evidence?.apply)
    .toEqual({ eligible: false, reason: "stale" });
});

test("missing quota leaves the schedule undecided in status and apply", async () => {
  const { runtime, applied } = fixture(schedule, { providers: () => [] });
  expect((await runtime.control(id, look, undefined, inspect)).evidence).toMatchObject({
    hold: "condition unknown", target: null, team: { authorized: false }, apply: { eligible: false },
  });
  expect((await runtime.control(id, once)).decision.reason).toBe("condition unknown");
  expect(applied).toEqual([]);
});

test("caller cancellation during the last Slim read prevents a team write", async () => {
  const caller = new AbortController();
  const { runtime, applied } = fixture(schedule, { providers: low, read: async () => caller.abort() });
  expect((await runtime.control(id, once, caller.signal)).decision.reason).toBe("cancelled");
  expect(applied).toEqual([]);
});

test("child sessions keep every fence", async () => {
  const base = { providers: low, session: { parentID: "ses_parent" } };
  const unbound = fixture(schedule, { ...base, bound: false });
  expect(await unbound.runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "child unbound" } });
  expect(unbound.calls).toEqual(["read"]);
  const foreign = fixture(schedule, base);
  expect(await foreign.runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "child bound" } });
  expect(foreign.calls).toEqual(["read"]);
  for (const team of [false, "wrong"] as const) {
    const wrong = fixture(schedule, { ...base, preset: "opencode-go", team });
    expect(await wrong.runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
    expect(wrong.applied).toEqual([]);
  }
  const exact = fixture(schedule, { ...base, preset: "opencode-go" });
  expect(await exact.runtime.control(id, once)).toMatchObject({ decision: { result: "unchanged", reason: "rule matched", preset: "opencode-go" } });
  expect(exact.applied).toEqual([]);
});

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.freeze(value);
    for (const item of Object.values(value as object)) deepFreeze(item);
  }
  return value;
}

test("no control rewrites the policy, and storage only ever receives the session's own setting", async () => {
  const frozen = deepFreeze(JSON.parse(scheduleText) as TeamConfig);
  const { runtime, storage, applied } = fixture(frozen, { providers: low });
  await runtime.control(id, look, undefined, inspect);
  await runtime.control(id, preview);
  await runtime.control(id, once);
  await runtime.control(id, setAuto(true));
  await runtime.activity(id);
  await runtime.control(id, setAuto(false));
  expect(JSON.stringify(frozen)).toBe(JSON.stringify(schedule));
  expect([...storage.keys()]).toEqual([key]);
  expect([...storage.values()]).toEqual([false]);
  expect(applied).toEqual([id]);
});

async function controls(policy: TeamConfig, providers: (now: number) => ProviderSnapshot[]) {
  const call = { signal: new AbortController().signal };
  const storage = new Map<string, boolean>();
  const applied: { sessionID: string; presetName: string }[] = [];
  const timers = new Set<() => void>();
  const now = WED_11;
  let loads = 0;
  let preset = "private";
  type Methods = typeof trophilotRpc.methods;
  type Handlers = {
    [K in keyof Methods]: (input: unknown, context: typeof call) => Promise<ReturnType<Methods[K]["output"]["parse"]>>;
  };
  type Tool = { execute(input: unknown, context: typeof call & { sessionID: string }): Promise<{ output: unknown }> };
  const host: {
    handlers: Partial<Handlers>;
    tool: Tool | undefined;
    prompt: ((input: { sessionID: string }) => unknown) | undefined;
    before: ((input: { tool: string; sessionID: string }) => unknown) | undefined;
  } = { handlers: {}, tool: undefined, prompt: undefined, before: undefined };
  const registration = (name: string) => ({ async dispose() { void name; } });
  // Slim reports the primary team of the preset a session is bound to.
  const state = (sessionID: string) => {
    const roles: Record<string, { model: string; variant: string }> =
      (TEAM_PRESETS as readonly string[]).includes(preset) ? policy.presets[preset as TeamPresetName].roles : {};
    return {
      sessionID, affects: "future-children-only", status: "bound", presetName: preset,
      team: {
        agentModels: Object.fromEntries(Object.entries(roles).map(([name, need]) => [name, need.model])),
        agentVariants: Object.fromEntries(Object.entries(roles).map(([name, need]) => [name, need.variant])),
        inheritance: {},
      },
    };
  };
  const ctx = {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        return { id: sessionID };
      },
      async hook(name: string, callback: (input: { sessionID: string }) => unknown) {
        if (name === "prompt") host.prompt = callback;
        return registration(name);
      },
    },
    rpc: Object.assign(() => ({
      async snapshot({ sessionID }: { sessionID: string }) {
        return {
          snapshot: {
            sessionID, version: 6, resetNotices: [], serverId: "private", generatedAtMs: now, revision: 0,
            providers: providers(now),
          },
        };
      },
      async read({ sessionID }: { sessionID: string }) {
        return state(sessionID);
      },
      async apply(input: { sessionID: string; presetName: string }) {
        applied.push(input);
        preset = input.presetName;
        return state(input.sessionID);
      },
    }), {
      async register(definition: unknown, handlers: unknown) {
        expect(definition).toBe(trophilotRpc);
        host.handlers = handlers as Partial<Handlers>;
        return registration("rpc");
      },
    }),
    storage: {
      async get(name: string) {
        return storage.get(name);
      },
      async set(name: string, value: boolean) {
        storage.set(name, value);
      },
    },
    command: { async transform() { return registration("command"); } },
    tool: {
      async transform(edit: (editor: { get(): undefined; add(tool: Tool): void }) => void) {
        edit({ get: () => undefined, add: (tool) => { host.tool = tool; } });
        return registration("tool");
      },
      async hook(name: string, callback: (input: { tool: string; sessionID: string }) => unknown) {
        if (name === "execute.before") host.before = callback;
        return registration(name);
      },
    },
  } as unknown as Plugin.Context;
  const dispose = await setupControls(ctx, () => { loads += 1; return policy; }, {
    now: () => now,
    schedule(callback) {
      timers.add(callback);
      return () => timers.delete(callback);
    },
  });
  return { call, storage, applied, host, dispose, loads: () => loads };
}

test("correlated status carries the version 3 policy and its proof; nothing else does", async () => {
  const { call, storage, applied, host, dispose, loads } = await controls(schedule, low);
  const target = { sessionID: "ses_team" };
  const input = { ...target, requestID: "status-1" };
  const status = await host.handlers.status?.(input, call);
  if (!status) throw Error("no status handler");
  expect(status).toEqual(trophilotRpc.methods.status.output.parse(status));
  if (!("policy" in status) || !("evidence" in status) || status.policy === null) throw Error("missing policy");
  expect(status.policy.version).toBe(3);
  if (status.policy.version !== 3) throw Error("not a team policy");
  expect(status.policy).toEqual(schedule);
  if (!("team" in status.evidence)) throw Error("missing proof");
  expect(status.evidence.team).toMatchObject({ rule: { id: "r1", action: "select", preset: "opencode-go" }, authorized: true });
  // The reply is detached from the loaded policy.
  status.policy.rules.length = 0;
  const again = await host.handlers.status?.(input, call);
  if (!again || !("policy" in again)) throw Error("missing policy");
  expect(again.policy).toEqual(schedule);
  expect(schedule.rules).toHaveLength(4);
  const plain = await host.handlers.status?.(target, call);
  expect(plain).not.toHaveProperty("policy");
  expect(plain).not.toHaveProperty("evidence");
  const tool = await host.tool?.execute({ action: "status" }, { ...call, ...target });
  expect(tool?.output).not.toHaveProperty("policy");
  expect(tool?.output).not.toHaveProperty("evidence");
  // No control can carry a policy or a preset in.
  expect(trophilotRpc.methods.status.input.safeParse({ ...input, policy: {} }).success).toBe(false);
  expect(trophilotRpc.methods.applyOnce.input.safeParse({ ...target, requestID: "apply-1", preset: "zhipu" }).success).toBe(false);
  expect(trophilotRpc.methods.auto.input.safeParse({ ...target, enabled: true, policy: {} }).success).toBe(false);
  await host.handlers.applyOnce?.({ ...target, requestID: "apply-1" }, call);
  expect(applied).toEqual([{ sessionID: target.sessionID, presetName: "opencode-go" }]);
  expect(storage.size).toBe(0);
  await host.handlers.auto?.({ ...target, enabled: true }, call);
  expect([...storage]).toEqual([[`trophilot.v3.auto.${target.sessionID}`, true]]);
  expect(loads()).toBe(1);
  await dispose();
});

test("the hooks need only a session id", async () => {
  const { host, applied, storage } = await controls(schedule, low);
  await host.prompt?.({ sessionID: "ses_team" });
  await host.before?.({ tool: "task", sessionID: "ses_team" });
  await host.before?.({ tool: "subagent", sessionID: "ses_team" });
  expect(applied).toEqual([]);
  expect(storage.size).toBe(0);
});
