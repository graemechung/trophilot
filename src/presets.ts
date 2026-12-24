import { parse, visit } from "jsonc-parser";
import { z } from "zod";
import { matchesTimeWindow } from "./policy/time";
import { DEFAULT_QUOTA_MAX_AGE_MS, type QuotaSnapshotSuccess } from "./quota";

const identifier = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== "prototype");
const distinct = (values: unknown[]) => new Set(values).size === values.length;

const timeSchema = z.strictObject({
  timeZone: z.string().max(128).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/),
  days: z.array(z.int().min(1).max(7)).min(1).max(7).refine(distinct).optional(),
  start: z.int(),
  end: z.int(),
}).refine((time) => {
  // Use the policy's own window and zone validation at a fixed instant.
  matchesTimeWindow(new Date(0), time.timeZone, time);
  return true;
});

const quotaSchema = z.strictObject({
  providerId: identifier,
  rowId: identifier,
  minPercentRemaining: z.int().min(0).max(100),
}).refine(({ providerId, rowId }) =>
  rowId.startsWith(`${providerId}.`) && rowId.length > providerId.length + 1
);

const ruleSchema = z.strictObject({
  preset: identifier,
  time: timeSchema.optional(),
  quota: quotaSchema.optional(),
}).refine(({ time, quota }) => time !== undefined || quota !== undefined);

const configSchema = z.strictObject({
  version: z.literal(1),
  auto: z.boolean().default(false),
  allowedPresets: z.array(identifier).min(1).max(64).refine(distinct),
  maxAgeMs: z.int().positive().max(86_400_000).default(DEFAULT_QUOTA_MAX_AGE_MS),
  rules: z.array(ruleSchema).min(1).max(64),
  fallback: identifier.optional(),
}).refine(({ allowedPresets, rules, fallback }) =>
  (fallback === undefined || allowedPresets.includes(fallback)) &&
  rules.every(({ preset }) => allowedPresets.includes(preset))
);

export type PresetConfig = z.infer<typeof configSchema>;

/** JSONC with trailing commas. Check decoded keys before materializing objects. */
export function parsePresetConfig(text: string): PresetConfig | undefined {
  if (typeof text !== "string" || text.length > 65_536) return;
  const options = { allowTrailingComma: true };
  const scopes: Set<string>[] = [];
  function reject(): never {
    throw new Error("invalid preset config");
  }
  function enter() {
    if (scopes.length >= 5) reject();
    scopes.push(new Set());
  }
  function leave() {
    scopes.pop();
  }
  try {
    visit(text, {
      onError: reject,
      onObjectBegin: enter,
      onObjectEnd: leave,
      onArrayBegin: enter,
      onArrayEnd: leave,
      onObjectProperty(key) {
        const keys = scopes.at(-1);
        if (!keys || keys.has(key) || key === "__proto__") reject();
        keys.add(key);
      },
      onLiteralValue(value, offset, length) {
        // Neither underflow nor rounding may turn a fraction into an integer.
        if (typeof value === "number" && !/^\d+$/.test(text.slice(offset, offset + length))) reject();
      },
    }, options);
    return configSchema.safeParse(parse(text, [], options)).data;
  } catch {
    return undefined;
  }
}

export function needsQuota(config: PresetConfig): boolean {
  return config.rules.some((rule) => rule.quota !== undefined);
}

function remaining(
  { providerId, rowId }: z.infer<typeof quotaSchema>,
  quota: QuotaSnapshotSuccess,
  nowMs: number,
  maxAgeMs: number,
): number | undefined {
  const fresh = (ms?: number) =>
    ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms <= nowMs && nowMs - ms <= maxAgeMs;
  // Exclusions have no structured row identity: even a single surviving
  // match could have had a duplicate removed by the adapter.
  if (!fresh(quota.snapshot.generatedAtMs) ||
      quota.exclusions.some((entry) => entry.providerId === providerId)) return;
  const providers = quota.providers.filter((item) => item.providerId === providerId);
  if (providers.length !== 1) return;
  const provider = providers[0];
  if (provider.error || !fresh(provider.okAtMs)) return;
  const rows = provider.rows.filter((item) => item.id === rowId);
  if (rows.length !== 1) return;
  const row = rows[0];
  if (row.providerId !== providerId || row.type !== "quota" ||
      (row.observedAtMs !== undefined && !fresh(row.observedAtMs)) ||
      (row.expiresAtMs !== undefined && !(row.expiresAtMs > nowMs)) ||
      (row.resetsAt !== undefined && !(Date.parse(row.resetsAt) > nowMs)) ||
      (row.windowStartedAt !== undefined && !(Date.parse(row.windowStartedAt) <= nowMs))) return;
  const percent = row.percentRemaining;
  if (percent !== undefined && Number.isFinite(percent) && percent >= 0 && percent <= 100) return percent;
}

/** First match wins, but all referenced quota must be known even for fallback. */
export function decidePreset(
  config: PresetConfig,
  nowMs: number,
  quota?: QuotaSnapshotSuccess,
): { preset?: string; reason: string } {
  const now = new Date(nowMs);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(now.getTime())) {
    return { reason: "invalid time" };
  }
  let selected: string | undefined;
  for (const { preset, time, quota: condition } of config.rules) {
    if (condition) {
      const percent = quota?.ok ? remaining(condition, quota, nowMs, config.maxAgeMs) : undefined;
      if (percent === undefined) return { reason: "quota unavailable" };
      if (percent < condition.minPercentRemaining) continue;
    }
    if (!selected) {
      try {
        if (!time || matchesTimeWindow(now, time.timeZone, time)) selected = preset;
      } catch {
        // A valid JS Date may still fall outside the policy's local CE range.
        return { reason: "invalid time" };
      }
    }
  }
  if (selected) return { preset: selected, reason: "rule matched" };
  if (config.fallback) return { preset: config.fallback, reason: "fallback" };
  return { reason: "no matching rule" };
}
