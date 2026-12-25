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

/**
 * Team policy, version 3 (opt-in): the closed grammar of one migrated
 * schedule, not a general engine. Everything it may name is enumerated: two
 * quota providers, two periods, three logical presets that each map to the
 * Slim preset of the same name, and the three roles that prove them.
 * Conditions are three-valued; `./team` says what each leaf needs.
 */
export const TEAM_PROVIDERS = ["openai", "zhipu"] as const;
export const TEAM_PERIODS = ["five_hour", "week"] as const;
export const TEAM_PRESETS = ["default", "opencode-go", "zhipu"] as const;
export type TeamProvider = (typeof TEAM_PROVIDERS)[number];
export type TeamPeriod = (typeof TEAM_PERIODS)[number];
export type TeamPresetName = (typeof TEAM_PRESETS)[number];
export type WindowState = "active" | "inactive-confirmed" | "unknown";
export type NumericOperator = "lt" | "lte" | "gt" | "gte";

export interface TeamSource {
  readonly provider: TeamProvider;
  readonly period: TeamPeriod;
}

/** A policy condition. Every node carries the `id` its proof is reported under. */
export type TeamCondition =
  | { readonly id: string; readonly type: "remaining"; readonly source: TeamSource; readonly op: NumericOperator; readonly value: number }
  | { readonly id: string; readonly type: "pacing-surplus"; readonly source: TeamSource; readonly op: NumericOperator; readonly value: number }
  | { readonly id: string; readonly type: "weekday"; readonly days: readonly number[] }
  | { readonly id: string; readonly type: "time-range"; readonly start: string; readonly end: string }
  | { readonly id: string; readonly type: "normal-task"; readonly value: boolean }
  | { readonly id: string; readonly type: "window-state"; readonly source: TeamSource; readonly value: WindowState }
  | { readonly id: string; readonly type: "reset-by"; readonly source: TeamSource; readonly time: string }
  | { readonly id: string; readonly type: "all"; readonly children: readonly TeamCondition[] }
  | { readonly id: string; readonly type: "any"; readonly children: readonly TeamCondition[] }
  | { readonly id: string; readonly type: "not"; readonly child: TeamCondition };

export type TeamAction =
  | { readonly type: "select"; readonly preset: TeamPresetName }
  | { readonly type: "observe" };
export interface TeamRule {
  readonly id: string;
  readonly enabled: boolean;
  readonly when: TeamCondition;
  readonly then: TeamAction;
}

const MAX_CONDITION_DEPTH = 4;
const MAX_CHILDREN = 8;
const MAX_TEAM_RULES = 16;
const clockTime = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOfTime = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const threshold = z.int().min(0).max(100);
const operator = z.enum(["lt", "lte", "gt", "gte"]);
const clock = z.string().regex(clockTime);
const teamSource = z.strictObject({ provider: z.enum(TEAM_PROVIDERS), period: z.enum(TEAM_PERIODS) });
// Window state and reset are read for the five-hour window only.
const windowSource = z.strictObject({ provider: z.enum(TEAM_PROVIDERS), period: z.literal("five_hour") });
const depthOf = (node: TeamCondition): number =>
  node.type === "all" || node.type === "any" ? 1 + Math.max(...node.children.map(depthOf))
  : node.type === "not" ? 1 + depthOf(node.child)
  : 1;
const nodeIds = (node: TeamCondition, ids: string[] = []): string[] => {
  ids.push(node.id);
  if (node.type === "all" || node.type === "any") for (const child of node.children) nodeIds(child, ids);
  else if (node.type === "not") nodeIds(node.child, ids);
  return ids;
};
const endsAfterStart = ({ start, end }: { start: string; end: string }) =>
  minutesOfTime(start) < (end === "24:00" ? 1440 : minutesOfTime(end));

const condition: z.ZodType<TeamCondition> = z
  .lazy(() => z.discriminatedUnion("type", [
    z.strictObject({ id: identifier, type: z.literal("remaining"), source: teamSource, op: operator, value: threshold }),
    z.strictObject({ id: identifier, type: z.literal("pacing-surplus"), source: teamSource, op: operator, value: threshold }),
    z.strictObject({
      id: identifier,
      type: z.literal("weekday"),
      days: z.array(z.int().min(1).max(7)).min(1).max(7).refine(distinct),
    }),
    z.strictObject({
      id: identifier,
      type: z.literal("time-range"),
      start: clock,
      end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/),
    }).refine(endsAfterStart, { error: "a time range must end after it starts" }),
    z.strictObject({ id: identifier, type: z.literal("normal-task"), value: z.boolean() }),
    z.strictObject({
      id: identifier,
      type: z.literal("window-state"),
      source: windowSource,
      value: z.enum(["active", "inactive-confirmed", "unknown"]),
    }),
    z.strictObject({ id: identifier, type: z.literal("reset-by"), source: windowSource, time: clock }),
    z.strictObject({ id: identifier, type: z.literal("all"), children: z.array(condition).min(1).max(MAX_CHILDREN) }),
    z.strictObject({ id: identifier, type: z.literal("any"), children: z.array(condition).min(1).max(MAX_CHILDREN) }),
    z.strictObject({ id: identifier, type: z.literal("not"), child: condition }),
  ]))
  .refine((node) => depthOf(node) <= MAX_CONDITION_DEPTH, {
    error: `conditions may nest at most ${MAX_CONDITION_DEPTH} deep`,
  });

// Exactly the three roles a team preset is proven by, each named exactly.
const teamRolesSchema = z.strictObject({ deep: roleSchema, designer: roleSchema, fixer: roleSchema });
const teamPresetSchema = z.strictObject({ slim: identifier, roles: teamRolesSchema });
const mapsTo = (name: TeamPresetName) => (preset: z.infer<typeof teamPresetSchema>) => preset.slim === name;
const teamPresetsSchema = z.strictObject({
  default: teamPresetSchema.refine(mapsTo("default"), { error: "default must map to the default Slim preset" }),
  "opencode-go": teamPresetSchema.refine(mapsTo("opencode-go"), {
    error: "opencode-go must map to the opencode-go Slim preset",
  }),
  zhipu: teamPresetSchema.refine(mapsTo("zhipu"), { error: "zhipu must map to the zhipu Slim preset" }),
});

export const teamConditionSchema = condition.refine((when) => distinct(nodeIds(when)), {
  error: "condition ids must be distinct within a rule",
});

// `enabled` is required: an omitted field never switches a rule on or off.
export const teamRuleSchema = z.strictObject({
  id: identifier,
  enabled: z.boolean(),
  when: teamConditionSchema,
  then: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("select"), preset: z.enum(TEAM_PRESETS) }),
    z.strictObject({ type: z.literal("observe") }),
  ]),
});

/**
 * Trusted team policy, version 3. Rules are evaluated in order: one whose
 * condition is unknown is skipped and remembered, the first true rule
 * decides, and the fallback applies only when every enabled rule is false.
 * A select that follows an unknown rule recommends but never authorizes a
 * write. No free text is accepted: no labels, no runtime overrides.
 */
export const teamConfigSchema = z.strictObject({
  version: z.literal(3),
  auto: z.boolean().default(false),
  timeZone: z.literal("Asia/Shanghai"),
  presets: teamPresetsSchema,
  maxAgeMs: z.int().positive().max(86_400_000).default(DEFAULT_QUOTA_MAX_AGE_MS),
  rules: z.array(teamRuleSchema).max(MAX_TEAM_RULES),
  fallback: z.strictObject({ type: z.literal("select"), preset: z.enum(TEAM_PRESETS) }),
}).refine(({ rules }) => distinct(rules.map((rule) => rule.id)), { error: "rule ids must be distinct" });

export type TeamConfig = z.infer<typeof teamConfigSchema>;

/** Either trusted policy. `version` tells them apart; neither reads the other's fields. */
export type Policy = PresetConfig | TeamConfig;

// Decoded keys that would shadow an Object.prototype member once materialized.
const unsafeKeys = new Set(["prototype", ...Object.getOwnPropertyNames(Object.prototype)]);

/** JSONC with trailing commas. Check decoded keys before materializing objects. */
export function parsePolicy(text: string): Policy | undefined {
  if (typeof text !== "string" || text.length > 65_536) return;
  // Containers a version 3 file may nest: file, rules and rule, then per
  // level of condition depth a node and its children array (a leaf's
  // `source` stands in for that array). Version 2's deepest valid chain,
  // presets > default > roles > deep, stays well below.
  const maxScopes = 3 + 2 * MAX_CONDITION_DEPTH;
  const options = { allowTrailingComma: true };
  const scopes: Set<string>[] = [];
  function reject(): never {
    throw new Error("invalid preset config");
  }
  function enter() {
    if (scopes.length >= maxScopes) reject();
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
    const parsed = parse(text, [], options);
    // Version decides the schema; neither reads the other's fields.
    return configSchema.safeParse(parsed).data ?? teamConfigSchema.safeParse(parsed).data;
  } catch {
    return undefined;
  }
}

/**
 * Version 2 only, exactly as before a version 3 existed. Any other version,
 * valid or not, is not a version 2 policy: the version 2 engine never reads
 * one, and its callers need no version check of their own.
 */
export function parsePresetConfig(text: string): PresetConfig | undefined {
  const policy = parsePolicy(text);
  return policy?.version === 2 ? policy : undefined;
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
