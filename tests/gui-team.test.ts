import { expect, test } from "bun:test";
import { validate } from "../gui/validate";

// Deliberately hand-built, independent of the backend's parser and evaluator.
const sessionID = "ses_panel";
const requestID = "req-1";
const v2 = {
  version: 2, auto: false,
  presets: { default: { slim: "base", roles: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } } } },
  maxAgeMs: 300000, rules: [], fallback: "default",
};
const v3 = {
  version: 3, auto: false, timeZone: "Asia/Shanghai",
  presets: {
    default: {
      slim: "default",
      roles: {
        deep: { model: "openai/gpt-6.3-astra", variant: "medium" },
        designer: { model: "openai/gpt-6.3-astra", variant: "medium" },
        fixer: { model: "openai/gpt-6.3-astra", variant: "low" },
      },
    },
    "opencode-go": {
      slim: "opencode-go",
      roles: {
        deep: { model: "opencode-go/muse-ember-1.1", variant: "max" },
        designer: { model: "opencode-go/deepseek-v4.1-flash-fast", variant: "max" },
        fixer: { model: "opencode-go/muse-ember-1.1", variant: "xhigh" },
      },
    },
    zhipu: {
      slim: "zhipu",
      roles: {
        deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
        designer: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
        fixer: { model: "zhipuai-coding-plan/glm-5.3-flash", variant: "max" },
      },
    },
  },
  maxAgeMs: 300000, rules: [], fallback: { type: "select", preset: "zhipu" },
};
// A decided version 2 status for an unbound root session: fallback to default.
const decided = {
  session: "root", model: null, slim: { status: "unbound" }, roles: null,
  target: { preset: "default", reason: "fallback", slim: "base" }, hold: null, apply: { eligible: true },
};
const reply = (output: unknown) => ({ ok: true, status: 200, text: "", json: { output } });
const refresh = (policy: unknown, evidence: unknown, recent: unknown[] = []) => reply({
  sessionID, requestID, enabled: false, decision: { at: 0, result: "hold", reason: "auto disabled" },
  recent, policy, evidence,
});
const refused = (response: unknown, action: "refresh" | "preview") =>
  expect(() => validate(response as never, action, sessionID, requestID)).toThrow();

test("a version 2 reply still validates: the panel keeps its version 2 contract", () => {
  expect(validate(refresh(v2, decided) as never, "refresh", sessionID, requestID)).toMatchObject({
    enabled: false, policy: { version: 2 }, evidence: { target: { preset: "default" } },
  });
});

const proof = { rule: null, task: "none", authorized: true, unknown: [] };
const fallback = { ...decided, target: { preset: "zhipu", slim: "zhipu", reason: "fallback" }, team: proof };
const read = (config: unknown, evidence: unknown) => validate(refresh(config, evidence), "refresh", sessionID, requestID);

test("a team policy requires the team shape, even for a fallback", () => {
  expect(read(v3, fallback).evidence).toEqual<unknown>(fallback);
  refused(refresh(v3, decided), "refresh");
  refused(refresh(v3, { ...fallback, team: null }), "refresh");
  refused(refresh(v3, { ...fallback, target: decided.target }), "refresh");
});

test("the team proof is refused inside a version 2 shaped reply", () => {
  refused(refresh(v2, { ...decided, team: { rule: null, unknown: [], authorized: true, task: "none" } }), "refresh");
});

test("team presets and team holds are refused inside a version 2 shaped reply", () => {
  refused(refresh(v2, { ...decided, target: { preset: "zhipu", reason: "rule matched", slim: "zhipu" } }), "refresh");
  refused(refresh(v2, { ...decided, target: { preset: "opencode-go", reason: "rule matched", slim: "opencode-go" } }), "refresh");
  for (const hold of ["earlier unknown", "condition unknown", "observed"]) {
    refused(refresh(v2, {
      session: "root", model: null, slim: { status: "unbound" }, roles: null, target: null, hold,
      apply: { eligible: false, reason: "no target" },
    }), "refresh");
  }
});

test("preview accepts team decisions without proof, never a write or a status", () => {
  const control = (decision: unknown, recent: unknown[] = []) =>
    reply({ sessionID, requestID, enabled: false, decision, recent });
  const selected = { at: 0, result: "selected", reason: "rule matched", preset: "opencode-go" };
  for (const decision of [selected, { at: 0, result: "hold", reason: "earlier unknown" },
    { at: 0, result: "hold", reason: "observed" }]) {
    expect(validate(control(decision), "preview", sessionID, requestID).decision).toEqual<unknown>(decision);
  }
  refused(control({ at: 0, result: "applied", reason: "fallback", preset: "zhipu" }), "preview");
  refused(control({ ...selected, team: proof }), "preview");
  refused(control({ at: 0, result: "hold", reason: "auto disabled" },
    [{ at: 0, result: "unchanged", reason: "rule matched", preset: "opencode-go" }]), "preview");
});

const source = { provider: "zhipu", period: "five_hour" };
const quota = { id: "pct", type: "remaining", op: "lt", source, value: 10 };
const manual = { id: "manual", type: "normal-task", value: false };
const observe = {
  id: "gap", enabled: true, then: { type: "observe" },
  when: { id: "all", type: "all", children: [
    quota, { id: "pace", type: "pacing-surplus", op: "gte", value: 15, source: { provider: "openai", period: "week" } },
    { id: "day", type: "weekday", days: [1, 7] }, { id: "time", type: "time-range", start: "10:00", end: "24:00" },
    { id: "any", type: "any", children: [
      { id: "state", type: "window-state", source, value: "active" },
      { id: "not", type: "not", child: { id: "reset", type: "reset-by", source, time: "19:00" } },
    ] },
  ] },
};
const winner = { id: "winner", enabled: true, when: manual, then: { type: "select", preset: "opencode-go" } };
const policy = { ...v3, rules: [observe, winner] };
const team = { ...proof, rule: { id: winner.id, action: "select", preset: "opencode-go" } };
const selected = { ...decided, target: { preset: "opencode-go", slim: "opencode-go", reason: "rule matched" }, team };
const gap = { ruleId: "gap", nodeIds: ["all", "pct", "any", "state", "not", "reset"] };
const held = {
  ...selected, target: null, hold: "earlier unknown", apply: { eligible: false, reason: "no target" },
  team: { ...team, authorized: false, unknown: [gap] },
};

test("closed team policy: normalized fields, exact presets/roles, bounded condition grammar and unique IDs", () => {
  expect(read(policy, selected).policy).toEqual<unknown>(policy);
  const invalid = [
    { id: "constructor" }, { enabled: undefined }, { then: { type: "observe", preset: "default" } },
    { then: { type: "select", preset: "gpt-led" } }, { raw: "hidden" },
    ...[
      { ...quota, source: { ...source, provider: "other" } }, { ...quota, op: "eq" }, { ...quota, value: 101 },
      { ...quota, value: 1.5 }, { ...quota, extra: 1 }, { ...quota, id: "prototype" },
      { type: "weekday", days: [1, 1] }, { type: "time-range", start: "12:00", end: "10:00" },
      { type: "normal-task", value: "false" }, { type: "window-state", source, value: "inactive" },
      { type: "reset-by", source: { ...source, period: "week" }, time: "19:00" },
      { type: "reset-by", source, time: "24:00" }, { type: "all", children: [quota, quota] },
      { type: "any", children: [] }, { type: "not", child: observe.when },
      { type: "all", children: Array.from({ length: 9 }, (_, i) => ({ ...quota, id: `id${i}` })) },
    ].map(c => ({ when: { id: "node", ...c } })),
  ];
  const base = policy.presets.default;
  for (const change of [
    { timeZone: "UTC" }, { auto: undefined }, { maxAgeMs: 0 }, { fallback: "default" },
    { fallback: { type: "select", preset: "gpt-led" } }, { rules: [observe, observe, winner] },
    { rules: [...Array.from({ length: 16 }, (_, i) => ({ ...observe, id: `rule${i}` })), winner] },
    ...invalid.map(change => ({ rules: [{ ...observe, ...change }, winner] })),
    ...[{ ...base, slim: "other" }, { ...base, roles: { deep: base.roles.deep } },
      { ...base, roles: { ...base.roles, coordinator: base.roles.deep } },
      { ...base, roles: { ...base.roles, fixer: { model: "unsafe/name/extra", variant: "max" } } },
    ].map(group => ({ presets: { ...policy.presets, default: group } })),
  ]) refused(refresh({ ...policy, ...change }, selected), "refresh");
});

test("proof must match enabled rules, recommendation, authorization, task and ordered unknown IDs", () => {
  expect(read(policy, held).evidence).toEqual<unknown>(held);
  for (const invalid of [
    null, undefined, { ...team, task: "normal" }, { ...team, task: "unknown" }, { ...team, extra: 1 },
    { ...team, rule: null }, { ...team, authorized: false }, { ...team, unknown: [gap] },
    ...[{ id: "gap" }, { id: "missing" }, { preset: "default" }, { action: "observe" }, { raw: "private" }]
      .map(change => ({ ...team, rule: { ...team.rule, ...change } })),
  ]) refused(refresh(policy, { ...selected, team: invalid }), "refresh");
  for (const unknown of [
    [], [gap, gap], [{ ...gap, ruleId: "winner" }], [{ ...gap, raw: "private" }],
    ...[[], ["pct"], ["all"], ["all", "day"], ["all", "foreign"], ["all", "pct", "pct"],
      ["all", "pace", "pct"], ["all", "any", "not"], ["all", "pct", "reset"], Array(17).fill("pct")]
      .map(nodeIds => [{ ...gap, nodeIds }]),
  ]) refused(refresh(policy, { ...held, team: { ...held.team, unknown } }), "refresh");
  for (const change of [{ apply: { eligible: true } }, { target: selected.target }, { hold: "condition unknown" },
    { team: { ...held.team, authorized: true } }]) refused(refresh(policy, { ...held, ...change }), "refresh");
  refused(refresh({ ...policy, rules: [{ ...winner, enabled: false }] }, selected), "refresh");
  refused(refresh({ ...policy, rules: [winner, observe] }, held), "refresh");
});

test("manual task truth rules out forged fallback, skipped observe, impossible winner and short-circuited gaps", () => {
  const never = { id: "never", type: "not", child: manual };
  for (const when of [manual, { id: "either", type: "any", children: [quota, manual] },
    { id: "again", type: "not", child: never }]) {
    const rule = { ...observe, when };
    refused(refresh({ ...policy, rules: [rule] }, fallback), "refresh");
    refused(refresh({ ...policy, rules: [rule, winner] }, selected), "refresh");
  }
  for (const when of [never, { id: "all", type: "all", children: [quota, never] }]) {
    refused(refresh({ ...policy, rules: [{ ...winner, when }] }, selected), "refresh");
  }
  const when = { id: "all", type: "all", children: [
    { id: "any", type: "any", children: [manual, quota] }, { ...quota, id: "other" },
  ] };
  const config = { ...policy, rules: [{ ...observe, when }, winner] };
  const withIds = (nodeIds: string[]) => read(config, {
    ...held, team: { ...held.team, unknown: [{ ...gap, nodeIds }] },
  });
  expect(withIds(["all", "other"]).evidence.hold).toBe("earlier unknown");
  expect(() => withIds(["all", "pct", "other"])).toThrow();
});

test("null proof only for withheld or unevaluated reports; history stays in this policy", () => {
  const unavailable = { ...held, hold: "quota unavailable", team: null };
  expect(read(policy, unavailable).evidence.team).toBeNull();
  refused(refresh({ ...policy, rules: [{ ...winner, when: quota }] }, unavailable), "refresh");
  refused(refresh(policy, { ...unavailable, team: proof }), "refresh");
  refused(refresh(policy, { ...held, team: null }), "refresh");
  const receipt = { at: 1, result: "applied", reason: "rule matched", preset: "opencode-go" };
  for (const item of [
    { ...receipt, preset: "gpt-led" }, { ...receipt, reason: "fallback" }, { ...receipt, result: "selected" },
    { ...receipt, preset: "default" }, { ...receipt, preset: "zhipu", reason: "fallback" },
    { ...receipt, team: proof }, { at: 1, result: "hold", reason: "no matching rule" },
  ]) refused(refresh(policy, selected, [item]), "refresh");
});

test("a mapped child can switch only with all three exact bound pairs, not target pairs", () => {
  const roles = Object.entries(policy.presets["opencode-go"].roles).map(([role, expected]) => ({
    role, expected, observed: policy.presets.default.roles[role as keyof typeof policy.presets.default.roles], status: "mismatch",
  }));
  const child = { ...selected, session: "child", slim: { status: "bound", presetName: "default" }, roles };
  expect(read(policy, child).evidence.apply.eligible).toBe(true);
  for (const change of [
    { roles: roles.slice(1) }, { roles: [...roles.slice(1), roles[1]] },
    { roles: roles.map(item => ({ ...item, observed: item.expected, status: "match" })) },
    { roles: roles.map(item => ({ ...item, status: "match" })) },
    { apply: { eligible: false, reason: "evidence mismatch" } },
    { slim: { status: "bound", presetName: "opencode-go" } },
  ]) refused(refresh(policy, { ...child, ...change }), "refresh");
});
