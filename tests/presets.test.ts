import { expect, test } from "bun:test";
import { decidePreset, needsQuota, parsePresetConfig } from "../src/presets";
import { readQuotaSnapshot, type QuotaRpcContext } from "../src/quota";

const now = Date.parse("2026-01-05T00:30:00Z"); // Monday
const time = { timeZone: "UTC", days: [7], start: 1380, end: 60 };
const quota = { providerId: "p", rowId: "p.week", minPercentRemaining: 20 };
const base = {
  version: 1 as const,
  allowedPresets: ["fast", "base"],
  rules: [{ preset: "fast", time }],
};
const gated = {
  ...base,
  auto: true,
  maxAgeMs: 100,
  rules: [{ preset: "fast", time, quota }, { preset: "base", quota }],
  fallback: "base",
};
const parse = (value: unknown) => parsePresetConfig(JSON.stringify(value));

test("JSONC defaults, explicit zone, overnight start day and exclusive end", () => {
  const config = parsePresetConfig(`// schedule\n${JSON.stringify(base).slice(0, -1)},}`)!;
  expect(config).toEqual({ ...base, auto: false, maxAgeMs: 300_000 });
  expect(needsQuota(config)).toBe(false);
  expect(decidePreset(config, now - 90 * 60_000).preset).toBe("fast");
  expect(decidePreset(config, now).preset).toBe("fast");
  expect(decidePreset(config, now + 30 * 60_000)).toEqual({ reason: "no matching rule" });
  expect(decidePreset(config, NaN).preset).toBeUndefined();
  expect(decidePreset(config, 8_640_000_000_000_000)).toEqual({ reason: "invalid time" });
});

test("reject malformed, duplicated decoded keys, unsafe numbers and excessive inputs", () => {
  const text = JSON.stringify(gated);
  for (const input of [
    "", text + "{}", text + "/*", text.slice(1), text.replace("fast", "\\q"),
    text.replace('"version"', '"version":1,"vers\\u0069on"'),
    text.replace('"start"', '"start":1,"start"'),
    text.replace('"rowId"', '"rowId":"p.other","row\\u0049d"'),
    text.replace('"auto"', '"__proto__":{},"auto"'),
    text.replace('"version":1', '"version":1.0000000000000001'),
    text.replace("1380", "1e-400"),
    " ".repeat(65_536) + text, "[".repeat(20_000) + "]".repeat(20_000),
  ]) expect(parsePresetConfig(input)).toBeUndefined();
});

test("strict allowlist, version, rule, time, and selector validation", () => {
  for (const override of [
    { version: 2 }, { auto: "false" }, { unknown: true }, { maxAgeMs: 0 },
    { maxAgeMs: 86_400_001 }, { allowedPresets: [] }, { allowedPresets: ["fast", "fast"] },
    { allowedPresets: ["fast", " "] }, { allowedPresets: ["fast", "constructor"] },
    { allowedPresets: ["other"] }, { fallback: "other" }, { rules: [] },
    { rules: Array(65).fill(base.rules[0]) },
  ]) expect(parse({ ...base, ...override })).toBeUndefined();
  for (const condition of [
    {}, { time, extra: 1 },
    ...[{ days: [7, 7] }, { days: [0] }, { start: 60 }, { end: 1441 },
      { timeZone: "Bad/Zone" }, { typo: true }].map((override) => ({ time: { ...time, ...override } })),
    ...[{ rowId: "x.week" }, { rowId: "p." }, { providerId: "" },
      { minPercentRemaining: 101 }, { other: true }].map((override) => ({ quota: { ...quota, ...override } })),
  ]) expect(parse({ ...base, rules: [{ preset: "fast", ...condition }] })).toBeUndefined();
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
  expect(decidePreset(config, now + 100, await snapshot())).toEqual({ preset: "fast", reason: "rule matched" });
  const low = await snapshot([{ ...provider, rows: [{ ...row, percentRemaining: 19.9 }] }]);
  expect(decidePreset(config, now, low)).toEqual({ preset: "base", reason: "fallback" });
  const outside = parse({ ...gated, rules: [{ preset: "fast", quota, time: { ...time, days: [1] } },
    { preset: "base", quota }] })!;
  expect(decidePreset(outside, now, await snapshot())).toEqual({ preset: "base", reason: "rule matched" });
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
  const config = parse({ ...gated, rules: [...base.rules, ...gated.rules] })!;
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
