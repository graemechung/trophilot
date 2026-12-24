import { expect, test } from "bun:test";
import { configSchema, decidePreset, needsQuota, parsePresetConfig } from "../src/presets";
import { readQuotaSnapshot, type QuotaRpcContext } from "../src/quota";

const now = Date.parse("2026-01-05T00:30:00Z"); // Monday
const time = { timeZone: "UTC", days: [7], start: 1380, end: 60 };
const quota = { providerId: "p", rowId: "p.week", minPercentRemaining: 20 };
const glm = { model: "zhipuai-coding-plan/glm-5.4", variant: "max" };
const gpt = { model: "openai/gpt-5.2-codex", variant: "high" };
const id = (length: number) => "a".repeat(length);
/** `deep` beside the optional coordinator; a team may also name other roles. */
const team = (deep = gpt) => ({ deep, coordinator: deep });
/** `count` further roles, each bound to the pinned model. */
const named = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`role${i}`, glm]));
const base = {
  version: 2 as const,
  presets: { default: { slim: "gliders", roles: team(glm) } },
  rules: [],
};
const led = { slim: "gpt-team", roles: team({ ...gpt, variant: "xhigh" }) };
const scheduled = {
  ...base,
  presets: { ...base.presets, "gpt-led": led },
  rules: [{ preset: "gpt-led" as const, time }],
};
const gated = {
  ...scheduled,
  auto: true,
  maxAgeMs: 100,
  rules: [{ preset: "gpt-led" as const, time, quota }, { preset: "default" as const, quota }],
};
const defaults = { auto: false, maxAgeMs: 300_000, fallback: "default" as const };
const fallback = { preset: "default", reason: "fallback" };
const parse = (value: unknown) => parsePresetConfig(JSON.stringify(value));
/** `scheduled` with the default team replaced, optionally its Slim name. */
const withDefault = (roles: unknown, slim: unknown = "gliders") =>
  ({ ...scheduled, presets: { default: { slim, roles }, "gpt-led": led } });
/** `scheduled` with its gpt-led team replaced. */
const withLed = (value: unknown) => ({ ...scheduled, presets: { ...scheduled.presets, "gpt-led": value } });

test("JSONC defaults, explicit zone, overnight start day and exclusive end", () => {
  const config = parsePresetConfig(`// schedule\n${JSON.stringify(scheduled).slice(0, -1)},}`)!;
  expect(config).toEqual({ ...scheduled, ...defaults });
  expect(needsQuota(config)).toBe(false);
  expect(decidePreset(config, now - 90 * 60_000)).toEqual({ preset: "gpt-led", reason: "rule matched" });
  expect(decidePreset(config, now)).toEqual({ preset: "gpt-led", reason: "rule matched" });
  // A known nonmatch resolves to the normalized default, never to nothing.
  expect(decidePreset(config, now + 30 * 60_000)).toEqual(fallback);
  expect(decidePreset(config, NaN)).toEqual({ reason: "invalid time" });
  expect(decidePreset(config, 8_640_000_000_000_000)).toEqual({ reason: "invalid time" });
});

test("a default-only policy needs no rule and always resolves to default", () => {
  const config = parse(base)!;
  expect(config).toEqual({ ...base, ...defaults });
  expect(Object.hasOwn(config.presets, "gpt-led")).toBe(false);
  expect(needsQuota(config)).toBe(false);
  for (const at of [now, now + 30 * 60_000, 0]) expect(decidePreset(config, at)).toEqual(fallback);
});

test("reject malformed, duplicated decoded keys, unsafe numbers and excessive inputs", () => {
  const text = JSON.stringify(gated);
  for (const input of [
    "", text + "{}", text + "/*", text.slice(1), text.replace("1380", "\\q"),
    text.replace('"version"', '"version":2,"vers\\u0069on"'),
    text.replace('"start"', '"start":1,"start"'),
    text.replace('"rowId"', '"rowId":"p.other","row\\u0049d"'),
    text.replace('"auto"', '"__proto__":{},"auto"'),
    text.replace('"version":2', '"version":2.0000000000000001'),
    text.replace("1380", "1e-400"),
    " ".repeat(65_536) + text, "[".repeat(20_000) + "]".repeat(20_000),
    '{"a":'.repeat(6) + "0" + "}".repeat(6),
  ]) expect(parsePresetConfig(input)).toBeUndefined();
});

test("decoded duplicate and prototype keys are rejected in every container", () => {
  const text = JSON.stringify(gated);
  // Adds `extra` to the object opened by the first `anchor`.
  const within = (anchor: string, extra: string) => text.replace(anchor, anchor + extra);
  for (const [anchor, extra] of [
    // Policy
    [`{"version":2,`, `"constructor":0,`],
    [`"presets":{`, `"default":{},"def\\u0061ult":{},`],
    [`"presets":{`, `"toString":0,`],
    // Both teams, each down to its deepest valid object
    [`"default":{"slim":"gliders",`, `"slim":"x","sl\\u0069m":"y",`],
    [`"default":{"slim":"gliders",`, `"valueOf":0,`],
    [`"roles":{"deep":{"model":"zhipuai-coding-plan/glm-5.4",`, `"deep":{},"d\\u0065ep":{},`],
    [`"roles":{"deep":{"model":"zhipuai-coding-plan/glm-5.4",`, `"prototype":{},`],
    [`"deep":{"model":"zhipuai-coding-plan/glm-5.4","variant":"max"}`, `,"model":"a/b"`],
    [`"deep":{"model":"zhipuai-coding-plan/glm-5.4","variant":"max"}`, `,"propertyIsEnumerable":0`],
    [`"gpt-led":{"slim":"gpt-team",`, `"slim":"x","sl\\u0069m":"y",`],
    [`"gpt-led":{"slim":"gpt-team",`, `"__proto__":{},`],
    [`"roles":{"deep":{"model":"openai/gpt-5.2-codex","variant":"xhigh"`, `,"reviewer":{},"review\\u0065r":{}`],
    [`"roles":{"deep":{"model":"openai/gpt-5.2-codex","variant":"xhigh"`, `,"isPrototypeOf":0`],
    [`{"model":"openai/gpt-5.2-codex","variant":"xhigh"}`, `,"variant":"high"`],
    [`{"model":"openai/gpt-5.2-codex","variant":"xhigh"}`, `,"__defineGetter__":0`],
    // Rules, their time and quota
    [`"rules":[{`, `"preset":"default","pr\\u0065set":"gpt-led",`],
    [`"rules":[{`, `"hasOwnProperty":{},`],
    [`"time":{`, `"start":1,"st\\u0061rt":2,`],
    [`"time":{`, `"__lookupGetter__":0,`],
    [`"quota":{"providerId":"p"`, `,"toLocaleString":0`],
    [`{"preset":"default","quota":{`, `"preset":"gpt-led",`],
    [`{"preset":"default","quota":{`, `"constructor":{},`],
  ]) expect(parsePresetConfig(within(anchor, extra))).toBeUndefined();
  // Every Object.prototype member, escaped or plain, at any nesting.
  const names = [...Object.getOwnPropertyNames(Object.prototype), "prototype"];
  for (const name of names) {
    expect(parsePresetConfig(within(`{"version":2,`, `${JSON.stringify(name)}:0,`))).toBeUndefined();
    expect(parsePresetConfig(within(`"deep":{"model":"zhipuai-coding-plan/glm-5.4","variant":"max"}`,
      `,"${[...name].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}":0`)))
      .toBeUndefined();
  }
});

test("strict version, policy, rule, time, and selector validation", () => {
  for (const override of [
    { version: 1 }, { version: 3 }, { auto: "false" }, { unknown: true }, { maxAgeMs: 0 },
    { maxAgeMs: 86_400_001 }, { allowedPresets: ["default"] }, { rules: Array(65).fill(scheduled.rules[0]) },
  ]) expect(parse({ ...scheduled, ...override })).toBeUndefined();
  for (const condition of [
    {}, { time, extra: 1 },
    ...[{ days: [7, 7] }, { days: [0] }, { start: 60 }, { end: 1441 },
      { timeZone: "Bad/Zone" }, { typo: true }].map((override) => ({ time: { ...time, ...override } })),
    ...[{ rowId: "x.week" }, { rowId: "p." }, { providerId: "" },
      { minPercentRemaining: 101 }, { other: true }].map((override) => ({ quota: { ...quota, ...override } })),
  ]) expect(parse({ ...scheduled, rules: [{ preset: "gpt-led", ...condition }] })).toBeUndefined();
  // A rule targets a defined logical preset, never a Slim name or spelling variant.
  for (const preset of ["other", "gliders", "gpt-team", "DEFAULT", "GPT-led", 1]) {
    expect(parse({ ...scheduled, rules: [{ preset, time }] })).toBeUndefined();
  }
});

test("rules name only defined presets; an unreferenced gpt-led is never reached", () => {
  expect(parse({ ...base, rules: [{ preset: "gpt-led", time }] })).toBeUndefined();
  // A rule may keep or return work on default.
  const kept = parse({ ...base, rules: [{ preset: "default", time }] })!;
  expect(kept.rules).toEqual([{ preset: "default", time }]);
  expect(decidePreset(kept, now)).toEqual({ preset: "default", reason: "rule matched" });
  expect(decidePreset(kept, now + 30 * 60_000)).toEqual(fallback);
  // No rule at all: gpt-led stays defined, but nothing can select it.
  const idle = parse({ ...scheduled, rules: [] })!;
  expect(idle.presets["gpt-led"]).toEqual(led);
  expect(needsQuota(idle)).toBe(false);
  for (const at of [now - 90 * 60_000, now]) expect(decidePreset(idle, at)).toEqual(fallback);
});

test("a team is a bounded map of named roles that must include deep", () => {
  // `deep` alone suffices; the coordinator and further named roles may join it, 16 at most.
  for (const roles of [
    { deep: glm }, team(glm), { ...team(glm), reviewer: gpt }, { ...team(glm), ...named(14) },
    { deep: glm, ...named(15) },
  ]) expect(parse(withDefault(roles))).toBeDefined();
  for (const roles of [
    {}, { coordinator: gpt }, { reviewer: gpt }, { Deep: glm },
    { ...team(glm), ...named(15) }, { deep: glm, ...named(16) },
    // Every specified role is critical, so each is a strict model and variant.
    { deep: glm, reviewer: { model: gpt.model } },
    { deep: glm, reviewer: { ...gpt, extra: 1 } },
    { deep: glm, reviewer: gpt.model },
    { deep: glm, reviewer: null },
    { deep: glm, coordinator: { model: gpt.model } },
    // A role name is a safe identifier.
    { deep: glm, "": gpt }, { deep: glm, "-x": gpt }, { deep: glm, "a b": gpt },
    { deep: glm, constructor: gpt }, { deep: glm, toString: gpt }, { deep: glm, prototype: gpt },
    { deep: glm, [id(129)]: gpt }, { deep: glm, ...Object.fromEntries([["__proto__", gpt]]) },
  ]) expect(parse(withDefault(roles))).toBeUndefined();
  // gpt-led is a team too, so it must also name deep and stay within the bound.
  expect(parse(withLed({ ...led, roles: { deep: gpt } }))).toBeDefined();
  for (const roles of [{}, { coordinator: gpt }, { ...led.roles, ...named(15) }]) {
    expect(parse(withLed({ ...led, roles }))).toBeUndefined();
  }
  // An object parsed directly reports an unsafe role name as an issue.
  expect(configSchema.safeParse(withDefault({ deep: glm, constructor: gpt })).success).toBe(false);
});

test("default deep is pinned, other default roles are free, gpt-led is a separate GPT team", () => {
  // The pinned deep role may sit beside any other role, a GPT coordinator included.
  expect(parse(withDefault(team(glm)))).toBeDefined();
  expect(parse(withDefault({ ...team(glm), reviewer: { ...gpt, variant: "xhigh" },
    coordinator: { model: "openai-codex/gpt-5.3-codex", variant: "xhigh" } }))).toBeDefined();
  for (const roles of [
    { deep: { ...glm, variant: "high" } },
    { deep: { ...glm, variant: "Max" } },
    { deep: { ...glm, model: "zhipuai/glm-5.4" } },
    { deep: { ...glm, model: "zhipuai-coding-plan/glm-5.4 " } },
    team(gpt),
    { ...team(glm), deep: { model: glm.model } },
  ]) expect(parse(withDefault(roles))).toBeUndefined();
  // gpt-led names its own GPT deep, variant and Slim preset.
  expect(parse(withLed({ ...led, roles: { deep: { ...gpt, variant: "xhigh" } } }))).toBeDefined();
  for (const value of [
    { ...led, slim: "gliders" },
    { ...led, roles: team(glm) },
    { ...led, roles: team({ model: "openai/o3", variant: "high" }) },
    { ...led, roles: team({ model: "openai/gpt-", variant: "high" }) },
    { ...led, roles: team({ model: "gpt-5.2-codex", variant: "high" }) },
    { ...led, roles: { ...team(), deep: { model: gpt.model } } },
    { slim: "gpt-team" },
  ]) expect(parse(withLed(value))).toBeUndefined();
  for (const presets of [{ "gpt-led": led }, { ...scheduled.presets, other: led }]) {
    expect(parse({ ...scheduled, presets })).toBeUndefined();
  }
});

test("identifiers are bounded, strictly formed and safe to use as keys", () => {
  const coordinator = (role: unknown) => withDefault({ ...team(glm), coordinator: role });
  // Longest accepted form: 128 characters per identifier, 257 per model reference.
  expect(parse(withDefault({ ...team(glm), coordinator: { model: `${id(128)}/${id(128)}`, variant: id(128) } },
    id(128)))).toBeDefined();
  for (const value of ["", "-x", "a b", "a/b", "a\n", "constructor", "prototype", "toString", "valueOf", id(129)]) {
    expect(parse(withDefault(team(glm), value))).toBeUndefined();
    expect(parse(coordinator({ ...gpt, variant: value }))).toBeUndefined();
    expect(parse({ ...scheduled, presets: { ...scheduled.presets, "gpt-led": { ...led, slim: value } } }))
      .toBeUndefined();
  }
  for (const model of [
    "", "openai", "openai/", "/gpt", "openai//gpt", "openai/gpt/x", "openai/gpt x", "openai/-gpt",
    "constructor/gpt-5.2-codex", "openai/prototype", "openai/hasOwnProperty",
    `${id(129)}/gpt-5.2-codex`, `openai/${id(129)}`,
  ]) expect(parse(coordinator({ model, variant: "high" }))).toBeUndefined();
});

test("fallback is normalized to the literal default and accepts nothing else", () => {
  expect(parse({ ...base, fallback: "default" })).toEqual(parse(base));
  for (const value of ["gpt-led", "gliders", "", null, 2, {}]) {
    expect(parse({ ...scheduled, fallback: value })).toBeUndefined();
  }
  // An object that bypassed the schema is granted no fallback at all.
  expect(decidePreset({ ...parse(scheduled)!, fallback: "gpt-led" } as never, now + 30 * 60_000))
    .toEqual({ reason: "no matching rule" });
});

test("configSchema accepts version 2 only, locates defects without throwing and detaches its result", () => {
  const input = structuredClone(scheduled);
  const parsed = configSchema.parse(input);
  expect(parsed).toEqual({ ...scheduled, ...defaults });
  input.presets.default.slim = "changed";
  input.rules.length = 0;
  expect(parsed).toEqual({ ...scheduled, ...defaults });
  const attempt = (value: unknown) => {
    let result: ReturnType<typeof configSchema.safeParse> | undefined;
    expect(() => { result = configSchema.safeParse(value); }).not.toThrow();
    if (!result) throw new Error("safeParse did not return");
    return result.success ? [] : result.error.issues.map(({ path, message }) => ({ path, message }));
  };
  expect(attempt(scheduled)).toEqual([]);
  expect(attempt({ ...scheduled, rules: [] })).toEqual([]);
  expect(attempt({ ...scheduled, version: 1 })).toEqual([{ path: ["version"], message: "Invalid input: expected 2" }]);
  expect(attempt({ ...base, rules: [{ preset: "gpt-led", time }] })).toEqual([
    { path: [], message: "a rule may target only a defined preset" },
  ]);
  // A zone or window the policy's own validator refuses is reported at its rule.
  for (const override of [{ timeZone: "Bad/Zone" }, { days: [0] }, { start: 60 }, { start: 1440 }, { end: 1441 }]) {
    expect(attempt({ ...scheduled, rules: [{ preset: "gpt-led", time: { ...time, ...override } }] }))
      .toContainEqual({ path: ["rules", 0, "time"], message: "invalid time window or zone" });
  }
  // A team without deep is reported there and at the preset that constrains deep.
  expect(attempt(withDefault({ coordinator: gpt }))).toEqual(expect.arrayContaining([
    { path: ["presets", "default", "roles"], message: "roles must name deep" },
    { path: ["presets", "default"], message: "default deep must be zhipuai-coding-plan/glm-5.4 at max" },
  ]));
  expect(attempt(withLed({ ...led, roles: { coordinator: gpt } }))).toEqual(expect.arrayContaining([
    { path: ["presets", "gpt-led", "roles"], message: "roles must name deep" },
    { path: ["presets", "gpt-led"], message: "gpt-led deep must name a GPT model" },
  ]));
  expect(attempt(withDefault({ ...team(glm), ...named(15) }))).toEqual([
    { path: ["presets", "default", "roles"], message: "roles may name at most 16 roles" },
  ]);
  expect(attempt(withDefault(team(gpt)))).toEqual([
    { path: ["presets", "default"], message: "default deep must be zhipuai-coding-plan/glm-5.4 at max" },
  ]);
  expect(attempt({ ...scheduled, presets: { ...scheduled.presets, "gpt-led": { ...led, slim: "gliders" } } })).toEqual([
    { path: ["presets"], message: "gpt-led must name a different Slim preset" },
  ]);
});

const row = {
  id: quota.rowId, providerId: quota.providerId, label: "", type: "quota",
  method: "remote_api", authority: "provider_reported", prominence: "primary",
  percentRemaining: 20, observedAtMs: now,
};
const provider = { providerId: "p", label: "P", refreshing: false, okAtMs: now, rows: [row] };

async function snapshot(providers: unknown[] = [provider], generatedAtMs = now) {
  const rpc = () => ({
    snapshot: async () => ({
      snapshot: { version: 6, providers, generatedAtMs, serverId: "offline", revision: 1, resetNotices: [] },
    }),
  });
  const result = await readQuotaSnapshot({ rpc } as unknown as QuotaRpcContext, { nowMs: now });
  if (!result.ok) throw new Error(result.reason);
  return result;
}

test("first-match AND, inclusive age and threshold, known misses allow fallback", async () => {
  const config = parse(gated)!;
  expect(needsQuota(config)).toBe(true);
  expect(decidePreset(config, now + 100, await snapshot())).toEqual({ preset: "gpt-led", reason: "rule matched" });
  const low = await snapshot([{ ...provider, rows: [{ ...row, percentRemaining: 19.9 }] }]);
  expect(decidePreset(config, now, low)).toEqual(fallback);
  const outside = parse({ ...gated, rules: [{ preset: "gpt-led", quota, time: { ...time, days: [1] } },
    { preset: "default", quota }] })!;
  expect(decidePreset(outside, now, await snapshot())).toEqual({ preset: "default", reason: "rule matched" });
});

test("recheck freshness at decision, even after successful adapter filtering", async () => {
  const config = parse(gated)!;
  for (const data of [
    await snapshot(undefined, now - 100),
    await snapshot([{ ...provider, okAtMs: now - 100 }]),
    ...await Promise.all([
      { observedAtMs: now - 100 }, { expiresAtMs: now + 1 },
      { resetsAt: new Date(now + 1).toISOString() },
    ].map((change) => snapshot([{ ...provider, rows: [{ ...row, ...change }] }]))),
  ]) expect(decidePreset(config, now + 1, data)).toEqual({ reason: "quota unavailable" });
  expect(decidePreset(config, now - 1, await snapshot()).preset).toBeUndefined();
});

test("unknown quota anywhere blocks earlier matches, later rules and fallback", async () => {
  const config = parse({ ...gated, rules: [...scheduled.rules, ...gated.rules] })!;
  for (const data of [
    undefined, await snapshot([provider, provider]),
    await snapshot([{ ...provider, rows: [row, row] }]),
    await snapshot([{ ...provider, rows: [row, { ...row, expiresAtMs: now }] }]),
    ...await Promise.all([
      { id: "p.other" }, { type: "status" }, { percentRemaining: undefined },
      { percentRemaining: -1 }, { percentRemaining: 101 },
    ].map((change) => snapshot([{ ...provider, rows: [{ ...row, ...change }] }]))),
  ]) {
    expect(decidePreset(config, now, data)).toEqual({ reason: "quota unavailable" });
    expect(decidePreset(parse(gated)!, now, data)).toEqual({ reason: "quota unavailable" });
  }
});
