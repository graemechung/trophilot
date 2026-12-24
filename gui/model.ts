// Plain data only: the Rune loader cannot import the backend or its npm dependencies.
export type Action = "refresh" | "preview" | "on" | "off" | "apply";

/** The only logical presets a decision may name. */
export type PresetName = "default" | "gpt-led";

export interface RoleRequirement {
  model: string;
  variant: string;
}

/** A team must name `deep`; every role it names is critical. */
export interface Team {
  deep: RoleRequirement;
  [role: string]: RoleRequirement;
}

export interface Preset {
  /** The Slim preset the policy maps this logical preset to. */
  slim: string;
  roles: Team;
}

export interface TimeWindow {
  timeZone: string;
  days?: number[];
  start: number;
  end: number;
}

export interface QuotaCondition {
  providerId: string;
  rowId: string;
  minPercentRemaining: number;
}

export interface Rule {
  preset: PresetName;
  time?: TimeWindow;
  quota?: QuotaCondition;
}

/** Policy version 2 as the backend publishes it. `gpt-led` is only ever selected by a rule. */
export interface Policy {
  version: 2;
  auto: boolean;
  presets: { default: Preset; "gpt-led"?: Preset };
  maxAgeMs: number;
  rules: Rule[];
  fallback: "default";
}

export type HoldReason =
  | "cancelled" | "invalid configuration" | "invalid timeout" | "invalid session" | "invalid control"
  | "invalid setting" | "session limit" | "disable queued" | "setting busy" | "evaluation busy"
  | "setting pending" | "auto enabled" | "auto disabled" | "quota unavailable" | "decision expired"
  | "invalid time" | "no matching rule" | "child unbound" | "child bound";
export type FailureReason =
  | "session unavailable" | "preset unavailable" | "apply unconfirmed" | "apply timeout" | "apply interrupted"
  | "readback mismatch" | "decision expired" | "timeout" | "operation unavailable" | "evidence mismatch";
export type AutoReason = "auto enabled" | "auto disabled";
export type PresetReason = "rule matched" | "fallback";
export type DecisionReason = HoldReason | FailureReason | AutoReason | PresetReason;

export interface Decision {
  at: number;
  result: "hold" | "selected" | "unchanged" | "applied" | "failed";
  reason: DecisionReason;
  /** Present exactly for a decision that names a preset. */
  preset?: PresetName;
}

export interface Result {
  enabled: boolean;
  decision: Decision;
  recent: Decision[];
}

export type SessionKind = "root" | "child" | "invalid";

/** The session's current native model, when the host reports a safe one. */
export interface NativeModel {
  providerID: string;
  id: string;
  variant?: string;
}

/** The binding Slim reports for the session's future children. */
export type SlimBinding =
  | { status: "bound"; presetName: string | null }
  | { status: "unbound" }
  | { status: "unavailable" };

export interface RoleEvidence {
  role: string;
  /** `match` only for exactly the required model and variant. */
  status: "match" | "mismatch" | "missing";
  expected: RoleRequirement;
  /** A part Slim did not report, or may not be shown, is `null`. */
  observed: { model: string | null; variant: string | null };
}

/** The preset policy selects now. */
export interface PolicyTarget {
  preset: PresetName;
  reason: PresetReason;
  slim: string;
}

/** Why policy selects no preset. */
export type PolicyHold = "quota unavailable" | "invalid time" | "no matching rule" | "invalid configuration";

export type ApplyBlock =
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

export type ApplyEligibility = { eligible: true } | { eligible: false; reason: ApplyBlock };

/**
 * What one verified status observed. The native model, the policy target and
 * the binding future children would inherit are separate facts; none of them
 * implies another.
 */
export interface StatusEvidence {
  session: SessionKind | null;
  model: NativeModel | null;
  slim: SlimBinding;
  /** One entry per target role, for a bound session with a target; else `null`. */
  roles: RoleEvidence[] | null;
  target: PolicyTarget | null;
  /** Present exactly when `target` is `null`. */
  hold: PolicyHold | null;
  apply: ApplyEligibility;
}

export interface Status extends Result {
  policy: Policy | null;
  evidence: StatusEvidence;
}

/** A reply could not be verified, or a write's outcome is not known. */
export type Notice = "unverified" | "unconfirmed";

/** Why a gesture is withheld. */
export type Block =
  | Notice
  /** No routed session is established for the panel. */
  | "no session"
  | "invalid configuration"
  | "setting pending"
  | "invalid session"
  | Exclude<ApplyBlock, "invalid">;

export interface PanelStateModel {
  available: boolean;
  pending?: Action;
  status?: Status;
  outcome?: Decision;
  notice?: Notice;
  uncertain?: boolean;
  /**
   * Every gesture that is not offered, with the reason it is withheld. An
   * action without an entry is offered; `refresh` is never listed.
   */
  blocked: Partial<Record<Action, Block>>;
}
