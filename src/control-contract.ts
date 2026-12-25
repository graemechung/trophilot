import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { sessionIDSchema } from "./host";
import { TEAM_PRESETS, type TeamPresetName } from "./presets";
import type { TeamProof } from "./team";

/**
 * The one syntax for a session identifier on the control surface: non-blank
 * and bounded. A session's `parentID` is held to the same syntax before it
 * may classify the session as a child.
 */
export const controlSessionIDSchema = sessionIDSchema.max(256);

export type Control =
  | { action: "status" | "preview" | "apply-once" }
  | { action: "auto"; enabled: boolean };

export interface DecisionRecord {
  at: number;
  result: "hold" | "selected" | "unchanged" | "applied" | "failed";
  reason: string;
  preset?: string;
}

export interface ControlResult {
  enabled: boolean;
  decision: DecisionRecord;
  recent: DecisionRecord[];
}

/** How a verified session classifies under the locked `Session.Info`. */
export type SessionKind = "root" | "child" | "invalid";

/** One critical role: what the policy requires and what Slim reports for it. */
export interface RoleEvidence {
  role: string;
  /** `match` only for exactly the required model and variant. */
  status: "match" | "mismatch" | "missing";
  expected: { model: string; variant: string };
  /** A part Slim did not report, or may not be shown, is `null`. */
  observed: { model: string | null; variant: string | null };
}

/** The binding Slim reports for a session's future children. */
export type SlimBinding =
  | { status: "bound"; presetName: string | null }
  | { status: "unbound" }
  | { status: "unavailable" };

/** The preset policy selects now. */
export interface PolicyTarget {
  preset: "default" | "gpt-led";
  reason: "rule matched" | "fallback";
  /** The Slim preset the policy maps this preset to. */
  slim: string;
}

/** Why policy selects no preset. */
export type PolicyHold =
  | "quota unavailable"
  | "invalid time"
  | "no matching rule"
  | "invalid configuration";

/**
 * Whether apply-once would act on this session on this observation. It is
 * derived from the same checks as the write path, so an eligible status never
 * hides a reason the write would stop on. A blocked reason never implies a
 * write happened or is possible.
 */
export type ApplyEligibility =
  | { eligible: true }
  | {
      eligible: false;
      reason:
        /** Configuration, identity or classification is invalid. */
        | "invalid"
        /** A child with no binding of its own: it has nothing to switch. */
        | "unbound child"
        /** A child bound to a preset the policy does not map. */
        | "child bound"
        /** Bound to the target's mapped name without its exact critical roles. */
        | "evidence mismatch"
        /** Policy selects no preset (see `hold`). */
        | "no target"
        /** This observation raced a write or a moved decision; read again. */
        | "stale"
        /** The binding could not be read. */
        | "unavailable";
    };

/**
 * Status evidence for trusted, correlated host clients only. It is never
 * part of `ControlResult`: the model-facing tool and uncorrelated callers
 * do not receive it. Everything here is bounded and sanitized: identifiers
 * only, no session, parent or project IDs, no quota, no secrets.
 *
 * The Slim binding and role observations describe what children of this
 * session would inherit. They are not a claim about which model the host
 * dispatches; the session's current native model is reported separately.
 */
export interface StatusEvidence {
  /** `null` until the session is read. */
  session: SessionKind | null;
  /** The session's current native model, when the host reports a safe one. */
  model: { providerID: string; id: string; variant?: string } | null;
  slim: SlimBinding;
  /** One entry per policy role, for a bound session with a target; else `null`. */
  roles: RoleEvidence[] | null;
  target: PolicyTarget | null;
  /** Set when `target` is `null`. */
  hold: PolicyHold | null;
  apply: ApplyEligibility;
}

/**
 * Version 3 evidence. Version 2's wire contract is not widened: a team
 * report is its own closed shape, with the three team presets, its own
 * holds and the decision's proof. Neither shape accepts the other.
 */
export interface TeamPolicyTarget extends Omit<PolicyTarget, "preset"> {
  preset: TeamPresetName;
}
export type TeamPolicyHold = PolicyHold | "condition unknown" | "earlier unknown" | "observed";
export interface TeamStatusEvidence extends Omit<StatusEvidence, "target" | "hold"> {
  target: TeamPolicyTarget | null;
  hold: TeamPolicyHold | null;
  /** The decision's proof, or `null` when nothing was evaluated (a withheld report). */
  team: TeamProof | null;
}
/** Status evidence of either policy version. */
export type RuntimeEvidence = StatusEvidence | TeamStatusEvidence;

// Wire bounds mirror the policy: an identifier is safe to show as text, and a
// model reference is `provider/model`.
const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const modelRef = z
  .string()
  .min(1)
  .max(257)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/);

const roleEvidence = z.strictObject({
  role: identifier,
  status: z.enum(["match", "mismatch", "missing"]),
  expected: z.strictObject({ model: modelRef, variant: identifier }),
  observed: z.strictObject({ model: modelRef.nullable(), variant: identifier.nullable() }),
});

/** A native model reference with safe parts only; `null` when none is known. */
export const nativeModelSchema = z
  .strictObject({ providerID: identifier, id: identifier, variant: identifier.optional() })
  .nullable();

export const statusEvidenceSchema = z.strictObject({
  session: z.enum(["root", "child", "invalid"]).nullable(),
  model: nativeModelSchema,
  slim: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("bound"), presetName: identifier.nullable() }),
    z.strictObject({ status: z.literal("unbound") }),
    z.strictObject({ status: z.literal("unavailable") }),
  ]),
  roles: z.array(roleEvidence).max(16).nullable(),
  target: z.strictObject({
    preset: z.enum(["default", "gpt-led"]),
    reason: z.enum(["rule matched", "fallback"]),
    slim: identifier,
  }).nullable(),
  hold: z.enum(["quota unavailable", "invalid time", "no matching rule", "invalid configuration"]).nullable(),
  apply: z.discriminatedUnion("eligible", [
    z.strictObject({ eligible: z.literal(true) }),
    z.strictObject({
      eligible: z.literal(false),
      reason: z.enum([
        "invalid",
        "unbound child",
        "child bound",
        "evidence mismatch",
        "no target",
        "stale",
        "unavailable",
      ]),
    }),
  ]),
}) satisfies z.ZodType<StatusEvidence>;

export const teamProofSchema = z.strictObject({
  rule: z.strictObject({
    id: identifier,
    action: z.enum(["select", "observe"]),
    preset: z.enum(TEAM_PRESETS).nullable(),
  }).nullable(),
  unknown: z.array(z.strictObject({
    ruleId: identifier,
    nodeIds: z.array(identifier).max(16),
  })).max(16),
  authorized: z.boolean(),
  task: z.enum(["unknown", "normal", "none"]),
}) satisfies z.ZodType<TeamProof>;

// Built on the version 2 report's own closed parts (session, model, Slim
// binding, roles, apply). Only the target, the holds and the proof differ.
export const teamStatusEvidenceSchema = z.strictObject({
  ...statusEvidenceSchema.shape,
  target: z.strictObject({
    preset: z.enum(TEAM_PRESETS),
    reason: z.enum(["rule matched", "fallback"]),
    slim: identifier,
  }).nullable(),
  hold: z.enum([
    "quota unavailable",
    "invalid time",
    "no matching rule",
    "invalid configuration",
    "condition unknown",
    "earlier unknown",
    "observed",
  ]).nullable(),
  team: teamProofSchema.nullable(),
}) satisfies z.ZodType<TeamStatusEvidence>;

/** Runtime reply: the public result plus evidence when a caller asked for it. */
export type RuntimeResult = ControlResult & { evidence?: RuntimeEvidence };

export interface RuntimeRequestOptions {
  /**
   * Compute `StatusEvidence` for a status request. Trusted, correlated host
   * clients only: it adds reads, and the evidence is never model-facing.
   */
  readonly evidence?: boolean;
}

export interface Runtime {
  control(
    sessionID: string,
    request: Control,
    signal?: AbortSignal,
    options?: RuntimeRequestOptions,
  ): Promise<RuntimeResult>;
  activity(sessionID: string): Promise<void>;
  dispose(): void;
}

export interface RuntimeOptions {
  now?: () => number;
  timeoutMs?: number;
  /** Register a single wakeup; return its cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

export type RuntimeContext = Pick<Plugin.Context, "session" | "rpc" | "storage">;
