import { parse, visit } from "jsonc-parser";
import { z } from "zod";
import { matchesTimeWindow } from "./policy/time";
import { DEFAULT_QUOTA_MAX_AGE_MS, type QuotaSnapshotSuccess } from "./quota";

const identifier = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== "prototype");
const distinct = (values: unknown[]) => new Set(values).size === values.length;
const safeId = (value: string | undefined) => value !== undefined && identifier.safeParse(value).success;

/** `provider/model`: two safe identifiers joined by exactly one slash. */
const modelRef = z.string().max(257).refine((ref) => {
  const [provider, id, extra] = ref.split("/");
  return extra === undefined && safeId(provider) && safeId(id);
});

const timeSchema = z.strictObject({
  timeZone: z.string().max(128).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/),
  days: z.array(z.int().min(1).max(7)).min(1).max(7).refine(distinct).optional(),
  start: z.int(),
  end: z.int(),
}).refine((time) => {
  // Use the policy's own window and zone validation at a fixed instant. What
  // it raises is reported as an issue, so parsing fails instead of throwing.
  try {
    matchesTimeWindow(new Date(0), time.timeZone, time);
    return true;
  } catch {
    return false;
  }
}, { error: "invalid time window or zone" });

const quotaSchema = z.strictObject({
  providerId: identifier,
  rowId: identifier,
  minPercentRemaining: z.int().min(0).max(100),
}).refine(({ providerId, rowId }) =>
  rowId.startsWith(`${providerId}.`) && rowId.length > providerId.length + 1
);

// Every role names its model and variant, so a binding can be proven exactly.
const roleSchema = z.strictObject({ model: modelRef, variant: identifier });

/**
 * A team is a bounded map of policy-designated roles. `deep` is the one name
 * it must have; `coordinator` and any other safe name are optional. Whatever
 * a policy specifies is critical, so each entry is a strict model and variant.
 */
const MAX_ROLES = 16;
const teamSchema = z.record(identifier, roleSchema)
  .refine((roles) => Object.hasOwn(roles, "deep"), { error: "roles must name deep" })
  .refine((roles) => Object.keys(roles).length <= MAX_ROLES, {
    error: `roles may name at most ${MAX_ROLES} roles`,
  });
const presetSchema = z.strictObject({ slim: identifier, roles: teamSchema });

/**
 * The default team is anchored at its deep role; its other roles, including
 * a GPT coordinator, are not constrained. Rules and the fallback can move
 * deep work only to `gpt-led`, whose deep model must name a GPT model. The
 * two logical presets never share one Slim preset.
 */
const DEFAULT_DEEP_MODEL = "zhipuai-coding-plan/glm-5.4";
const DEFAULT_DEEP_VARIANT = "max";
const modelId = (ref: string) => ref.slice(ref.indexOf("/") + 1);

const presetsSchema = z.strictObject({
  // A team that lacks `deep` is already reported; these must not throw on it.
  default: presetSchema.refine(
    ({ roles }) =>
      roles.deep?.model === DEFAULT_DEEP_MODEL && roles.deep.variant === DEFAULT_DEEP_VARIANT,
    { error: "default deep must be zhipuai-coding-plan/glm-5.4 at max" },
  ),
  "gpt-led": presetSchema
    .refine(({ roles }) => /^gpt-[A-Za-z0-9]/.test(modelId(roles.deep?.model ?? "")), {
      error: "gpt-led deep must name a GPT model",
    })
    .optional(),
}).refine(
  ({ default: base, "gpt-led": led }) => led === undefined || led.slim !== base.slim,
  { error: "gpt-led must name a different Slim preset" },
);

const ruleSchema = z.strictObject({
  preset: z.enum(["default", "gpt-led"]),
  time: timeSchema.optional(),
  quota: quotaSchema.optional(),
}).refine(({ time, quota }) => time !== undefined || quota !== undefined);

/**
 * Trusted policy, version 2 only: version 1 is not migrated, only rejected.
 * `presets` are the logical targets a decision can return. `default` is always
 * defined and is the only fallback (normalized when omitted): it applies to a
 * known nonmatch, while any unknown quota or invalid time holds. A rule names
 * a defined logical preset. Rules may be empty: without one only `default` is
 * ever decided, so a defined `gpt-led` is never selected implicitly.
 */
export const configSchema = z.strictObject({
  version: z.literal(2),
  auto: z.boolean().default(false),
  presets: presetsSchema,
  maxAgeMs: z.int().positive().max(86_400_000).default(DEFAULT_QUOTA_MAX_AGE_MS),
  rules: z.array(ruleSchema).max(64),
  fallback: z.literal("default").default("default"),
}).refine(
  ({ presets, rules }) =>
    rules.every(({ preset }) => preset === "default" || presets["gpt-led"] !== undefined),
  { error: "a rule may target only a defined preset" },
);

export type PresetConfig = z.infer<typeof configSchema>;

// Decoded keys that would shadow an Object.prototype member once materialized.
const unsafeKeys = new Set(["prototype", ...Object.getOwnPropertyNames(Object.prototype)]);

/** JSONC with trailing commas. Check decoded keys before materializing objects. */
export function parsePresetConfig(text: string): PresetConfig | undefined {
  if (typeof text !== "string" || text.length > 65_536) return;
  const options = { allowTrailingComma: true };
  const scopes: Set<string>[] = [];
  function reject(): never {
    throw new Error("invalid preset config");
  }
  function enter() {
    // Deepest valid container: presets > default > roles > deep (or rule > time > days).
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
        // Applies to every container, whatever its depth: duplicates after
        // escape decoding and prototype keys are rejected before objects exist.
        const keys = scopes.at(-1);
        if (!keys || keys.has(key) || unsafeKeys.has(key)) reject();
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
  // A known nonmatch selects the literal default; nothing else may stand in.
  return config.fallback === "default" ? { preset: "default", reason: "fallback" } : { reason: "no matching rule" };
}
