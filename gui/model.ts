// Plain data only: the Rune loader cannot import the backend or its npm dependencies.
export type Action = "refresh" | "preview" | "on" | "off" | "apply";

/** The only logical presets a decision may name. */
export type TeamPresetName = "default" | "opencode-go" | "zhipu";
export type PresetName = TeamPresetName | "gpt-led";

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
  preset: "default" | "gpt-led";
  time?: TimeWindow;
  quota?: QuotaCondition;
}

/** Policy version 2 as the backend publishes it. `gpt-led` is only ever selected by a rule. */
export interface V2 {
  version: 2;
  auto: boolean;
  presets: { default: Preset; "gpt-led"?: Preset };
  maxAgeMs: number;
  rules: Rule[];
  fallback: "default";
}

export interface TeamSource {
  provider: ID;
  period: ID;
}

export type TeamCondition =
  | { id: string; type: "remaining" | "pacing-surplus"; source: TeamSource; op: "lt" | "lte" | "gt" | "gte"; value: number }
  | { id: string; type: "weekday"; days: readonly number[] }
  | { id: string; type: "time-range"; start: string; end: string }
  | { id: string; type: "normal-task"; value: boolean }
  | { id: string; type: "window-state"; source: TeamSource; value: "active" | "inactive-confirmed" | "unknown" }
  | { id: string; type: "reset-by"; source: TeamSource; time: string }
  | { id: string; type: "all" | "any"; children: readonly TeamCondition[] }
  | { id: string; type: "not"; child: TeamCondition };

export interface TeamRule {
  id: string;
  enabled: boolean;
  when: TeamCondition;
  then: { type: "select"; preset: ID } | { type: "observe" };
}

export interface TeamPolicy {
  version: 3;
  auto: boolean;
  timeZone: "Asia/Shanghai";
  presets: Record<TeamPresetName, { slim: string; roles: Record<"deep" | "designer" | "fixer", RoleRequirement> }>;
  maxAgeMs: number;
  rules: TeamRule[];
  fallback: { type: "select"; preset: TeamPresetName };
}

export type Policy = V2 | TeamPolicy;

export interface TeamProof {
  rule: { id: string; action: "select" | "observe"; preset: TeamPresetName | null } | null;
  unknown: readonly { ruleId: string; nodeIds: readonly string[] }[];
  authorized: boolean;
  task: "unknown" | "normal" | "none";
}

type TeamHold = "condition unknown" | "earlier unknown" | "observed";

export type HoldReason =
  | TeamHold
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
export type PolicyHold = TeamHold | "quota unavailable" | "invalid time" | "no matching rule" | "invalid configuration";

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
  /** Required only in version 3; null when no proof was produced. */
  team?: TeamProof | null;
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

// Phase 6 — additive trophilot.v1 wire contract.
export type ID = string;
export type Revision = string; // opaque server hash; conflict detector, NOT auth

export interface ModelRef {
  providerID: ID;
  id: ID;
  variant?: ID;
}

export type Role =
  "orchestrator" | "coordinator" | "oracle" | "deep" | "designer" | "fixer" | "explorer" | "ultrabrain" | "desktop";

export type Trigger =
  "created" | "prompt" | "delegation" | "idle" | "minute" | "quota" | "catalog" | "config" | "manual";

export type Activity = "busy" | "idle" | "retry" | "unknown";
export type RoutingMode = "new-only" | "idle-and-new" | "active-handoff";
export type SessionPolicy = "inherit" | "locked";

export interface Scope {
  sessionID: ID; // viewed session (root OR subagent); backend attests owning root
  requestID: ID;
}

export interface GlobalScope {
  requestID: ID;
  sessionID?: ID;
}

export interface Revisions {
  trophilot: Revision | null;
  slim: Revision | null;
  catalog: Revision | null;
  tree: Revision | null;
  generation: number;
}

export interface Mutation {
  operationID: ID; // UUIDv4 idempotency key
  expected: Revisions;
}

export type Write = Scope & Mutation;
export type GlobalWrite = GlobalScope & Mutation;

export type HandoffFailure =
  | "BOUNDARY_UNSUPPORTED"
  | "ACTIVITY_UNKNOWN"
  | "INBOX_UNKNOWN"
  | "INPUT_PENDING"
  | "MULTIPLE_TOOLS"
  | "TOOL_UNTRACKED"
  | "BOUNDARY_EXPIRED"
  | "EXECUTION_CHANGED"
  | "MODEL_CHANGED"
  | "MODEL_UNAVAILABLE"
  | "VARIANT_UNSUPPORTED"
  | "ROLE_UNPROVEN"
  | "OPERATION_CONFLICT"
  | "JOURNAL_UNAVAILABLE"
  | "SWITCH_UNCONFIRMED"
  | "READBACK_MISMATCH"
  | "CONTINUATION_UNCONFIRMED"
  | "EXECUTION_UNCONFIRMED";

export type Reason =
  | HandoffFailure
  | "INVALID_INPUT"
  | "UNAUTHORIZED"
  | "CALLER_UNVERIFIED"
  | "HOST_UNSUPPORTED"
  | "SESSION_UNAVAILABLE"
  | "INVALID_ANCESTRY"
  | "SCOPE_MISMATCH"
  | "TREE_INCOMPLETE"
  | "TREE_CHANGED"
  | "CONFIG_INVALID"
  | "CONFIG_UNAVAILABLE"
  | "REVISION_CONFLICT"
  | "CATALOG_CHANGED"
  | "UNSAFE_TARGET"
  | "SYMLINK_CHANGED"
  | "WRITER_BUSY"
  | "RECOVERY_REQUIRED"
  | "MIGRATION_REQUIRED"
  | "PRESET_IN_USE"
  | "BACKUP_UNAVAILABLE"
  | "SLIM_UNAVAILABLE"
  | "SLIM_RELOAD_UNCONFIRMED"
  | "EVIDENCE_MISMATCH"
  | "QUOTA_UNAVAILABLE"
  | "CONDITION_UNKNOWN"
  | "EARLIER_UNKNOWN"
  | "NO_TARGET"
  | "OBSERVE_ONLY"
  | "AUTO_DISABLED"
  | "SESSION_LOCKED"
  | "MODE_EXCLUDED"
  | "UNCHANGED"
  | "DECISION_EXPIRED"
  | "TIMEOUT"
  | "CANCELLED"
  | "DISPOSED"
  | "INTERNAL";

export type Reply<T> = {
  requestID: ID;
  sessionID?: ID;
  revisions: Revisions;
} & (
  | { ok: true; data: T }
  | {
      ok: false;
      error: {
        code: Reason;
        retryable: boolean;
        effect: "none" | "committed" | "rolled-back" | "uncertain";
        operationID?: ID;
      };
    }
);

export type Gate = { available: true } | { available: false; reason: Reason };

export type Capability =
  | "treeRead"
  | "catalogRead"
  | "configurationWrite"
  | "presetBind"
  | "idleSwitch"
  | "stepHandoff"
  | "childHandoff"
  | "orchestratorHandoff"
  | "automaticRouting"
  | "globalSettingsWrite"
  | "backups"
  | "launcher";

export type Capabilities = Record<Capability, Gate>;
export interface SlimBindingInfo {
  status: "bound" | "unbound" | "unavailable";
  presetName: ID | null;
}

export interface TreeNode {
  nodeKey: ID; // opaque server key scoped to current tree revision
  parentKey: ID | null;
  role: ID | null;
  roleProven: boolean;
  current: boolean;
  root: boolean;
  activity: Activity;
  model: ModelRef | null;
  binding: SlimBindingInfo;
  handoff: Gate;
  pendingOperationID: ID | null;
}

export interface Tree {
  rootSessionID: ID;
  currentSessionID: ID;
  rootKey: ID;
  currentKey: ID;
  complete: boolean;
  nodes: TreeNode[];
}

export interface RoleMapping {
  models: ModelRef[]; // ordered chain (1..8); models[0] is primary
  readonly?: boolean;
  readonlyReason?: Reason;
}

export interface PresetDefinition {
  name: ID;
  slim: ID;
  roles: Record<ID, RoleMapping>;
  referencedByRules?: ID[];
}

export interface GlobalSettings {
  autoDefault: boolean;
  orchestratorMode: RoutingMode;
  handoffCompression: boolean;
  handoffTimeoutMs: number;
  maxAgeMs: number;
  timeZone: string;
  refreshIntervalMs: number;
  historyEnabled: boolean;
  indicatorEnabled: boolean;
}

export interface QuotaSourceEntry {
  provider: ID;
  period: ID;
  label: string;
  state: "ready" | "stale" | "unavailable";
  supported: Array<"remaining" | "pacing-surplus" | "window-state" | "reset-by">;
}

export interface OrchestratorRule {
  id: ID;
  enabled: boolean;
  when: TeamCondition; // existing three-valued TeamCondition (type/children/child)
  then: { type: "select"; model: ModelRef; mode?: RoutingMode } | { type: "observe" };
}

export interface OrchestratorConfig {
  version: 3;
  enabled: boolean;
  mode: RoutingMode;
  rules: OrchestratorRule[];
  fallback: ModelRef | null;
}

export interface RuleSet {
  rules: TeamRule[];
  fallback: { type: "select"; preset: ID };
}

export interface EditorDocument {
  diskVersion: 2 | 3 | 4;
  presets: PresetDefinition[];
  team: RuleSet | null;
  orchestrator: OrchestratorConfig | null;
  settings: GlobalSettings;
  quotaSources: QuotaSourceEntry[];
  migrationRequired: boolean;
}

export interface CatalogModel {
  providerID: ID;
  providerLabel: string;
  id: ID;
  name: string;
  enabled: boolean;
  variants: ID[];
  defaultVariant: ID | null;
}

export interface Catalog {
  models: CatalogModel[];
  complete: boolean;
  nextCursor: string | null;
}

export interface BackupEntry {
  id: ID;
  target: "trophilot" | "slim" | "dual";
  createdAt: number;
  revision: Revision;
}

export interface BackupSnapshot {
  entries: BackupEntry[];
}

export type PlanAction = "none" | "bind" | "switch-idle" | "handoff";

export interface NodePlan {
  nodeKey: ID;
  role: ID | null;
  activity: Activity;
  action: PlanAction;
  current: ModelRef | null;
  target: ModelRef | null;
  preset: ID | null;
  eligible: boolean;
  reason: Reason | null;
}

export interface RuleTrace {
  ruleID: ID;
  outcome: "true" | "false" | "unknown" | "disabled";
  unknownNodeIDs: ID[];
}

export interface Evaluation {
  draftID?: ID;
  trigger: Trigger;
  at: number;
  winner: ID | null;
  authorized: boolean;
  reason: Reason | null;
  targetPreset: ID | null;
  targetModel: ModelRef | null;
  wouldChange: boolean;
  affectedRunningChildren: number;
  trace: RuleTrace[];
  plan: NodePlan[];
}

export type RoutingEventKind = "routing" | "preset" | "handoff" | "settings";

export interface RoutingEvent {
  seq: number;
  at: number;
  kind: RoutingEventKind;
  trigger: Trigger;
  nodeKey: ID;
  role: ID | null;
  operationID: ID | null;
  ruleID: ID | null;
  from: ModelRef | null;
  to: ModelRef | null;
  preset: ID | null;
  result: "held" | "planned" | "pending" | "applied" | "confirmed" | "failed" | "uncertain";
  reason: Reason | null;
}

export interface HistoryPage {
  events: RoutingEvent[];
  nextCursor: string | null;
  reset: boolean;
}

export interface TurnEvent {
  eventID: ID;
  messageID: ID;
  at: number;
  kind: "preset" | "model" | "handoff";
  role: ID | null;
  from: ModelRef | null;
  to: ModelRef | null;
  preset: ID | null;
  reason: Reason | null;
  confirmed: true;
}

export interface HealthSummary {
  configuration: "valid" | "invalid" | "unknown";
  rules: "ready" | "held" | "unknown";
  quota: "fresh" | "stale" | "unavailable" | "not-required";
  syncState: "synced" | "drifted" | "recovery-required" | "unknown";
}

export interface QuickHandoffHint {
  eligible: boolean;
  target: ModelRef | null;
  reason: Reason | null;
}

export type OperationPhase =
  | "requested"
  | "validated"
  | "boundary_pending"
  | "armed"
  | "waiting_tool"
  | "boundary_ready"
  | "switch_pending"
  | "switched"
  | "idle_switch_pending"
  | "continuation_pending"
  | "awaiting_execution"
  | "adopted"
  | "confirmed"
  | "blocked"
  | "cancelled"
  | "uncertain";

export interface Operation {
  operationID: ID;
  nodeKey: ID;
  role: ID | null;
  phase: OperationPhase;
  from: ModelRef | null;
  target: ModelRef | null;
  switchVerified: boolean;
  executionVerified: boolean;
  reason: Reason | null;
  updatedAt: number;
  canCancel: boolean;
}

export interface Summary {
  rootSessionID: ID;
  currentSessionID: ID;
  rootKey: ID;
  current: TreeNode;
  root: TreeNode;
  auto: boolean;
  sessionPolicy: SessionPolicy;
  orchestratorMode: RoutingMode | null;
  targetPreset: ID | null;
  targetModel: ModelRef | null;
  hold: Reason | null;
  health: HealthSummary;
  activeChildren: number | null;
  pending: number;
  quickHandoff: QuickHandoffHint;
  capabilities: Capabilities;
}

export interface PanelSnapshot {
  summary: Summary;
  tree: Tree;
  editor: EditorDocument | null;
  evaluation: Evaluation | null;
  activeOperations: Operation[];
  recent: RoutingEvent[];
}

export interface NodeOutcome {
  nodeKey: ID;
  result: "unchanged" | "applied" | "pending" | "blocked" | "failed" | "uncertain";
  reason: Reason | null;
  operationID: ID | null;
}

export interface MutationResult {
  operationID: ID;
  persistence: "not-requested" | "committed";
  reconciliation: "complete" | "pending" | "partial" | "blocked";
  outcomes: NodeOutcome[];
}

export interface LaunchOptions {
  presets: Array<{ name: ID; slim: ID }>;
  canCreate: boolean;
  reason: Reason | null;
}

export interface LaunchResult {
  operationID: ID;
  sessionID: ID | null;
  state: "created" | "verified" | "blocked" | "unconfirmed";
  reason: Reason | null;
}

export type Draft =
  | { kind: "preset"; preset: PresetDefinition; previousName?: ID }
  | { kind: "presets"; presets: PresetDefinition[] }
  | { kind: "rules"; value: RuleSet }
  | { kind: "orchestrator"; value: OrchestratorConfig }
  | { kind: "settings"; value: GlobalSettings };

export type Target = { kind: "root" } | { kind: "current" } | { kind: "node"; nodeKey: ID };
type Method<I, O> = { input: I; output: Reply<O> };

export interface Phase6RpcMethods {
  // Read & Discovery
  capabilities: Method<GlobalScope, Capabilities>;
  indicator: Method<Scope, Summary>;
  panelSnapshot: Method<Scope, PanelSnapshot>;
  sessionTree: Method<Scope, Tree>;
  editorRead: Method<GlobalScope, EditorDocument>;
  modelCatalog: Method<GlobalScope & { cursor?: string; limit?: number }, Catalog>;
  dryRun: Method<Scope & { draft?: Draft; target?: Target; trigger?: Trigger; draftID?: ID }, Evaluation>;
  history: Method<Scope & { cursor?: string; limit?: number; kind?: RoutingEventKind }, HistoryPage>;
  turnEvents: Method<Scope & { messageIDs: ID[] }, { events: TurnEvent[] }>;
  backupSnapshot: Method<GlobalScope, BackupSnapshot>;
  launchOptions: Method<GlobalScope, LaunchOptions>;

  // Session Tree Controls & Mutations
  rootAuto: Method<Write & { enabled: boolean }, MutationResult>;
  sessionPolicySet: Method<Write & { policy: SessionPolicy }, MutationResult>;
  rootApplyOnce: Method<Write, MutationResult>;
  presetSave: Method<Write & { preset: PresetDefinition; previousName?: ID; applyNow?: boolean }, MutationResult>; // defaults applyNow: true
  presetDuplicate: Method<Write & { sourceName: ID; newName: ID }, MutationResult>;
  presetDelete: Method<Write & { name: ID }, MutationResult>;
  presetApply: Method<Write & { name: ID; target: Target }, MutationResult>;
  rulesSave: Method<Write & { value: RuleSet }, MutationResult>;
  orchestratorSave: Method<Write & { value: OrchestratorConfig }, MutationResult>;
  settingsSave: Method<GlobalWrite & { value: GlobalSettings }, MutationResult>;
  backupRestore: Method<GlobalWrite & { backupID: ID }, MutationResult>;
  launchPreset: Method<GlobalWrite & { presetName: ID; mode?: SessionPolicy }, LaunchResult>;

  // Handoff & Operation Lifecycle
  handoffStart: Method<Write & { target: Target; model: ModelRef }, Operation>;
  quickHandoff: Method<Write & { model: ModelRef }, Operation>;
  operationStatus: Method<Scope & { operationID: ID }, Operation>;
  operationCancel: Method<Scope & { operationID: ID }, Operation>;
  operationReconcile: Method<Scope & { operationID: ID }, Operation>;
}

export type MethodName = keyof Phase6RpcMethods;
export type Input<M extends MethodName> = Phase6RpcMethods[M]["input"];
export type Output<M extends MethodName> = Extract<Phase6RpcMethods[M]["output"], { ok: true }>["data"];
export type Params<M extends MethodName> = Omit<
  Input<M>,
  keyof GlobalScope | "expected" | (Input<M> extends Mutation ? "operationID" : never)
>;
