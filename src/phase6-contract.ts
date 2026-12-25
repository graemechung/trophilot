import { z } from "zod";
import { teamRuleSchema } from "./presets";

const obj = z.strictObject;
const bool = z.boolean();
const count = z.int().nonnegative();
const label = z.string().min(1).max(256).regex(/^[^\p{C}@]+$/u);
export const ID = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:+-]*$/)
  .refine(id => id !== "prototype" && !Object.hasOwn(Object.prototype, id));
export const Revision = ID;
const operationID = z.uuidv4();
const optionalID = ID.nullable();
export const ModelRef = obj({
  providerID: ID, id: z.string().max(256).regex(/^(?!.*\.\.)\w[\w.:+-]*(?:\/\w[\w.:+-]*)?$/)
    .refine(value => !/^[a-z]:\//i.test(value)), variant: ID.optional(),
});
const model = ModelRef.nullable();
export const Role = z.enum(["orchestrator", "coordinator", "oracle", "deep", "designer", "fixer", "explorer", "ultrabrain", "desktop"]);
export const Trigger = z.enum(["created", "prompt", "delegation", "idle", "minute", "quota", "catalog", "config", "manual"]);
export const Activity = z.enum(["busy", "idle", "retry", "unknown"]);
export const RoutingMode = z.enum(["new-only", "idle-and-new", "active-handoff"]);
export const SessionPolicy = z.enum(["inherit", "locked"]);
export const Scope = obj({ sessionID: ID, requestID: ID });
export const GlobalScope = Scope.partial({ sessionID: true });
export const Revisions = obj({
  trophilot: optionalID, slim: optionalID, catalog: optionalID, tree: optionalID, generation: count,
});
export const Mutation = obj({ operationID, expected: Revisions });
export const Write = Scope.extend(Mutation.shape);
export const GlobalWrite = GlobalScope.extend(Mutation.shape);
export const HandoffFailure = z.enum([
  "BOUNDARY_UNSUPPORTED", "ACTIVITY_UNKNOWN", "INBOX_UNKNOWN", "INPUT_PENDING",
  "MULTIPLE_TOOLS", "TOOL_UNTRACKED", "BOUNDARY_EXPIRED", "EXECUTION_CHANGED",
  "MODEL_CHANGED", "MODEL_UNAVAILABLE", "VARIANT_UNSUPPORTED", "ROLE_UNPROVEN",
  "OPERATION_CONFLICT", "JOURNAL_UNAVAILABLE", "SWITCH_UNCONFIRMED", "READBACK_MISMATCH",
  "CONTINUATION_UNCONFIRMED", "EXECUTION_UNCONFIRMED",
]);
export const Reason = z.enum([
  ...HandoffFailure.options, "INVALID_INPUT", "UNAUTHORIZED", "CALLER_UNVERIFIED",
  "HOST_UNSUPPORTED", "SESSION_UNAVAILABLE", "INVALID_ANCESTRY", "SCOPE_MISMATCH",
  "TREE_INCOMPLETE", "TREE_CHANGED", "CONFIG_INVALID", "CONFIG_UNAVAILABLE", "REVISION_CONFLICT",
  "CATALOG_CHANGED", "UNSAFE_TARGET", "SYMLINK_CHANGED", "WRITER_BUSY", "RECOVERY_REQUIRED",
  "MIGRATION_REQUIRED", "PRESET_IN_USE", "BACKUP_UNAVAILABLE", "SLIM_UNAVAILABLE",
  "SLIM_RELOAD_UNCONFIRMED", "EVIDENCE_MISMATCH", "QUOTA_UNAVAILABLE", "CONDITION_UNKNOWN",
  "EARLIER_UNKNOWN", "NO_TARGET", "OBSERVE_ONLY", "AUTO_DISABLED", "SESSION_LOCKED",
  "MODE_EXCLUDED", "UNCHANGED", "DECISION_EXPIRED", "TIMEOUT", "CANCELLED", "DISPOSED", "INTERNAL",
]);
const reason = Reason.nullable();
const envelope = GlobalScope.extend({ revisions: Revisions });
const failure = envelope.extend({ ok: z.literal(false), error: obj({
  code: Reason, retryable: bool, effect: z.enum(["none", "committed", "rolled-back", "uncertain"]),
  operationID: operationID.optional(),
}) });
export const Reply = <T extends z.ZodType>(data: T) => z.discriminatedUnion("ok", [
  envelope.extend({ ok: z.literal(true), data }), failure,
]);
export type Reply<T> = z.infer<typeof failure> | (z.infer<typeof envelope> & { ok: true; data: T });
export const Gate = z.discriminatedUnion("available", [
  obj({ available: z.literal(true) }), obj({ available: z.literal(false), reason: Reason }),
]);
export const Capabilities = obj({
  treeRead: Gate, catalogRead: Gate, configurationWrite: Gate, presetBind: Gate, idleSwitch: Gate,
  stepHandoff: Gate, childHandoff: Gate, orchestratorHandoff: Gate, automaticRouting: Gate,
  globalSettingsWrite: Gate, backups: Gate, launcher: Gate,
});
export const Capability = Capabilities.keyof();
export const SlimBindingInfo = obj({ status: z.enum(["bound", "unbound", "unavailable"]), presetName: optionalID });
export const TreeNode = obj({
  nodeKey: ID, parentKey: optionalID, role: optionalID, roleProven: bool, current: bool, root: bool,
  activity: Activity, model, binding: SlimBindingInfo, handoff: Gate, pendingOperationID: operationID.nullable(),
});
export const Tree = obj({
  rootSessionID: ID, currentSessionID: ID, rootKey: ID, currentKey: ID, complete: bool,
  nodes: z.array(TreeNode).min(1).max(128),
});
export const RoleMapping = obj({
  models: z.array(ModelRef).min(1).max(8), readonly: bool.optional(), readonlyReason: Reason.optional(),
});
// Zod records skip __proto__ during materialization. Validate the original
// own keys first, including non-enumerable keys in direct calls.
const roles = z.unknown().refine(value => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const names = Object.getOwnPropertyNames(value);
  return names.length > 0 && names.length <= 32 &&
    names.every(name => ID.safeParse(name).success && Object.prototype.propertyIsEnumerable.call(value, name));
}).pipe(z.record(ID, RoleMapping));
export const PresetDefinition = obj({
  name: ID, slim: ID, roles,
  referencedByRules: z.array(ID).max(64).optional(),
});
const presets = z.array(PresetDefinition).max(64);
export const GlobalSettings = obj({
  autoDefault: bool, orchestratorMode: RoutingMode, handoffCompression: bool,
  handoffTimeoutMs: z.int().positive().max(86400000), maxAgeMs: z.int().positive().max(86400000),
  timeZone: z.string().max(128).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/).refine(timeZone => {
    try { new Intl.DateTimeFormat("en", { timeZone }); return true; } catch { return false; }
  }),
  refreshIntervalMs: z.int().positive().max(86400000), historyEnabled: bool, indicatorEnabled: bool,
});
export const QuotaSourceEntry = obj({
  provider: ID, period: ID, label, state: z.enum(["ready", "stale", "unavailable"]),
  supported: z.array(z.enum(["remaining", "pacing-surplus", "window-state", "reset-by"])).max(4),
});
// Reject pathological recursion before entering the legacy lazy schema.
function bounded(node: unknown, depth = 1): boolean {
  if (depth > 4 || !node || typeof node !== "object") return false;
  if ("child" in node && !bounded(node.child, depth + 1)) return false;
  return !("children" in node) || (Array.isArray(node.children) && node.children.length <= 8 &&
    node.children.every(child => bounded(child, depth + 1)));
}
export const TeamCondition = z.unknown().refine(node => bounded(node)).pipe(teamRuleSchema.shape.when);
export const TeamRule = obj({ ...teamRuleSchema.shape, when: TeamCondition });
export const OrchestratorRule = obj({
  id: ID, enabled: bool, when: TeamCondition, then: z.discriminatedUnion("type", [
    obj({ type: z.literal("select"), model: ModelRef, mode: RoutingMode.optional() }),
    obj({ type: z.literal("observe") }),
  ]),
});
const unique = (rules: { id: string }[]) => new Set(rules.map(r => r.id)).size === rules.length;
export const OrchestratorConfig = obj({
  version: z.literal(3), enabled: bool, mode: RoutingMode,
  rules: z.array(OrchestratorRule).max(16).refine(unique), fallback: model,
});
export const RuleSet = obj({
  rules: z.array(TeamRule).max(16).refine(unique), fallback: obj({ type: z.literal("select"), preset: ID }),
});
export const EditorDocument = obj({
  diskVersion: z.literal([2, 3, 4]), presets, team: RuleSet.nullable(),
  orchestrator: OrchestratorConfig.nullable(), settings: GlobalSettings,
  quotaSources: z.array(QuotaSourceEntry).max(64), migrationRequired: bool,
});
// Never use provider-configured free text, even if it resembles a public label.
const publicProviders = new Map([
  ["openai", "OpenAI"], ["anthropic", "Anthropic"], ["google", "Google"], ["zhipu", "Zhipu"],
  ["opencode-go", "OpenCode Go"], ["deepseek", "DeepSeek"], ["xai", "xAI"],
]);
export function providerLabel(id: string) { return publicProviders.get(id) ?? id; }
export const CatalogModel = obj({
  providerID: ID, providerLabel: z.string().max(256), id: ModelRef.shape.id, name: ModelRef.shape.id, enabled: bool,
  variants: z.array(ID).max(128), defaultVariant: optionalID,
}).refine(row => row.name === row.id && row.providerLabel === providerLabel(row.providerID));
const cursor = z.string().min(1).max(512);
export const Catalog = obj({ models: z.array(CatalogModel).max(128), complete: bool, nextCursor: cursor.nullable() });
export const BackupEntry = obj({ id: ID, target: z.enum(["trophilot", "slim", "dual"]), createdAt: count, revision: Revision });
export const BackupSnapshot = obj({ entries: z.array(BackupEntry).max(128) });
export const PlanAction = z.enum(["none", "bind", "switch-idle", "handoff"]);
export const NodePlan = obj({
  nodeKey: ID, role: optionalID, activity: Activity, action: PlanAction, current: model, target: model,
  preset: optionalID, eligible: bool, reason,
});
export const RuleTrace = obj({
  ruleID: ID, outcome: z.enum(["true", "false", "unknown", "disabled"]), unknownNodeIDs: z.array(ID).max(16),
});
export const Evaluation = obj({
  draftID: ID.optional(), trigger: Trigger, at: count, winner: optionalID, authorized: bool, reason,
  targetPreset: optionalID, targetModel: model, wouldChange: bool, affectedRunningChildren: count.max(128),
  trace: z.array(RuleTrace).max(64), plan: z.array(NodePlan).max(128),
});
export const RoutingEventKind = z.enum(["routing", "preset", "handoff", "settings"]);
const transition = { at: count, role: optionalID, from: model, to: model, preset: optionalID, reason };
export const RoutingEvent = obj({
  ...transition, seq: count, kind: RoutingEventKind, trigger: Trigger, nodeKey: ID,
  operationID: operationID.nullable(), ruleID: optionalID,
  result: z.enum(["held", "planned", "pending", "applied", "confirmed", "failed", "uncertain"]),
});
export const HistoryPage = obj({ events: z.array(RoutingEvent).max(128), nextCursor: cursor.nullable(), reset: bool });
export const TurnEvent = obj({
  ...transition, eventID: ID, messageID: ID, kind: z.enum(["preset", "model", "handoff"]), confirmed: z.literal(true),
});
export const HealthSummary = obj({
  configuration: z.enum(["valid", "invalid", "unknown"]), rules: z.enum(["ready", "held", "unknown"]),
  quota: z.enum(["fresh", "stale", "unavailable", "not-required"]),
  syncState: z.enum(["synced", "drifted", "recovery-required", "unknown"]),
});
export const QuickHandoffHint = obj({ eligible: bool, target: model, reason });
export const OperationPhase = z.enum([
  "requested", "validated", "boundary_pending", "armed", "waiting_tool", "boundary_ready",
  "switch_pending", "switched", "idle_switch_pending", "continuation_pending", "awaiting_execution",
  "adopted", "confirmed", "blocked", "cancelled", "uncertain",
]);
export const Operation = obj({
  operationID, nodeKey: ID, role: optionalID, phase: OperationPhase, from: model, target: model,
  switchVerified: bool, executionVerified: bool, reason, updatedAt: count, canCancel: bool,
});
export const Summary = obj({
  rootSessionID: ID, currentSessionID: ID, rootKey: ID, current: TreeNode, root: TreeNode, auto: bool,
  sessionPolicy: SessionPolicy, orchestratorMode: RoutingMode.nullable(), targetPreset: optionalID,
  targetModel: model, hold: reason, health: HealthSummary, activeChildren: count.nullable(), pending: count,
  quickHandoff: QuickHandoffHint, capabilities: Capabilities,
});
export const PanelSnapshot = obj({
  summary: Summary, tree: Tree, editor: EditorDocument.nullable(), evaluation: Evaluation.nullable(),
  activeOperations: z.array(Operation).max(128), recent: z.array(RoutingEvent).max(128),
});
export const NodeOutcome = obj({
  nodeKey: ID, result: z.enum(["unchanged", "applied", "pending", "blocked", "failed", "uncertain"]),
  reason, operationID: operationID.nullable(),
});
export const MutationResult = obj({
  operationID, persistence: z.enum(["not-requested", "committed"]),
  reconciliation: z.enum(["complete", "pending", "partial", "blocked"]), outcomes: z.array(NodeOutcome).max(128),
});
export const LaunchOptions = obj({ presets: z.array(obj({ name: ID, slim: ID })).max(64), canCreate: bool, reason });
export const LaunchResult = obj({
  operationID, sessionID: optionalID, state: z.enum(["created", "verified", "blocked", "unconfirmed"]), reason,
});
const presetFields = { preset: PresetDefinition, previousName: ID.optional() };
export const Draft = z.discriminatedUnion("kind", [
  obj({ kind: z.literal("preset"), ...presetFields }), obj({ kind: z.literal("presets"), presets }),
  obj({ kind: z.literal("rules"), value: RuleSet }), obj({ kind: z.literal("orchestrator"), value: OrchestratorConfig }),
  obj({ kind: z.literal("settings"), value: GlobalSettings }),
]);
export const Target = z.discriminatedUnion("kind", [
  obj({ kind: z.literal("root") }), obj({ kind: z.literal("current") }), obj({ kind: z.literal("node"), nodeKey: ID }),
]);
const page = { cursor: cursor.optional(), limit: z.int().min(1).max(128).optional() };
const method = <I extends z.ZodType, O extends z.ZodType>(input: I, data: O) => ({ input, output: Reply(data) });
const operation = method(Scope.extend({ operationID }), Operation);
export const phase6Methods = {
  capabilities: method(GlobalScope, Capabilities),
  indicator: method(Scope, Summary),
  panelSnapshot: method(Scope, PanelSnapshot),
  sessionTree: method(Scope, Tree),
  editorRead: method(GlobalScope, EditorDocument),
  modelCatalog: method(GlobalScope.extend(page), Catalog),
  dryRun: method(Scope.extend({
    draft: Draft.optional(), target: Target.optional(), trigger: Trigger.optional(), draftID: ID.optional(),
  }), Evaluation),
  history: method(Scope.extend({ ...page, kind: RoutingEventKind.optional() }), HistoryPage),
  turnEvents: method(Scope.extend({ messageIDs: z.array(ID).max(128) }), obj({ events: z.array(TurnEvent).max(128) })),
  backupSnapshot: method(GlobalScope, BackupSnapshot),
  launchOptions: method(GlobalScope, LaunchOptions),
  rootAuto: method(Write.extend({ enabled: bool }), MutationResult),
  sessionPolicySet: method(Write.extend({ policy: SessionPolicy }), MutationResult),
  rootApplyOnce: method(Write, MutationResult),
  presetSave: method(Write.extend({ ...presetFields, applyNow: bool.optional() }), MutationResult),
  presetDuplicate: method(Write.extend({ sourceName: ID, newName: ID }), MutationResult),
  presetDelete: method(Write.extend({ name: ID }), MutationResult),
  presetApply: method(Write.extend({ name: ID, target: Target }), MutationResult),
  rulesSave: method(Write.extend({ value: RuleSet }), MutationResult),
  orchestratorSave: method(Write.extend({ value: OrchestratorConfig }), MutationResult),
  settingsSave: method(GlobalWrite.extend({ value: GlobalSettings }), MutationResult),
  backupRestore: method(GlobalWrite.extend({ backupID: ID }), MutationResult),
  launchPreset: method(GlobalWrite.extend({ presetName: ID, mode: SessionPolicy.optional() }), LaunchResult),
  handoffStart: method(Write.extend({ target: Target, model: ModelRef }), Operation),
  quickHandoff: method(Write.extend({ model: ModelRef }), Operation),
  operationStatus: operation, operationCancel: operation, operationReconcile: operation,
};
export type Phase6RpcMethods = {
  [K in keyof typeof phase6Methods]: {
    input: z.infer<(typeof phase6Methods)[K]["input"]>;
    output: z.infer<(typeof phase6Methods)[K]["output"]>;
  }
};

export type ID = z.infer<typeof ID>;
export type Revision = z.infer<typeof Revision>;
export type ModelRef = z.infer<typeof ModelRef>;
export type Role = z.infer<typeof Role>;
export type Trigger = z.infer<typeof Trigger>;
export type Activity = z.infer<typeof Activity>;
export type RoutingMode = z.infer<typeof RoutingMode>;
export type SessionPolicy = z.infer<typeof SessionPolicy>;
export type Scope = z.infer<typeof Scope>;
export type GlobalScope = z.infer<typeof GlobalScope>;
export type Revisions = z.infer<typeof Revisions>;
export type Mutation = z.infer<typeof Mutation>;
export type Write = z.infer<typeof Write>;
export type GlobalWrite = z.infer<typeof GlobalWrite>;
export type HandoffFailure = z.infer<typeof HandoffFailure>;
export type Reason = z.infer<typeof Reason>;
export type Gate = z.infer<typeof Gate>;
export type Capabilities = z.infer<typeof Capabilities>;
export type Capability = z.infer<typeof Capability>;
export type SlimBindingInfo = z.infer<typeof SlimBindingInfo>;
export type TreeNode = z.infer<typeof TreeNode>;
export type Tree = z.infer<typeof Tree>;
export type RoleMapping = z.infer<typeof RoleMapping>;
export type PresetDefinition = z.infer<typeof PresetDefinition>;
export type GlobalSettings = z.infer<typeof GlobalSettings>;
export type QuotaSourceEntry = z.infer<typeof QuotaSourceEntry>;
export type TeamCondition = z.infer<typeof TeamCondition>;
export type TeamRule = z.infer<typeof TeamRule>;
export type OrchestratorRule = z.infer<typeof OrchestratorRule>;
export type OrchestratorConfig = z.infer<typeof OrchestratorConfig>;
export type RuleSet = z.infer<typeof RuleSet>;
export type EditorDocument = z.infer<typeof EditorDocument>;
export type CatalogModel = z.infer<typeof CatalogModel>;
export type Catalog = z.infer<typeof Catalog>;
export type BackupEntry = z.infer<typeof BackupEntry>;
export type BackupSnapshot = z.infer<typeof BackupSnapshot>;
export type PlanAction = z.infer<typeof PlanAction>;
export type NodePlan = z.infer<typeof NodePlan>;
export type RuleTrace = z.infer<typeof RuleTrace>;
export type Evaluation = z.infer<typeof Evaluation>;
export type RoutingEventKind = z.infer<typeof RoutingEventKind>;
export type RoutingEvent = z.infer<typeof RoutingEvent>;
export type HistoryPage = z.infer<typeof HistoryPage>;
export type TurnEvent = z.infer<typeof TurnEvent>;
export type HealthSummary = z.infer<typeof HealthSummary>;
export type QuickHandoffHint = z.infer<typeof QuickHandoffHint>;
export type OperationPhase = z.infer<typeof OperationPhase>;
export type Operation = z.infer<typeof Operation>;
export type Summary = z.infer<typeof Summary>;
export type PanelSnapshot = z.infer<typeof PanelSnapshot>;
export type NodeOutcome = z.infer<typeof NodeOutcome>;
export type MutationResult = z.infer<typeof MutationResult>;
export type LaunchOptions = z.infer<typeof LaunchOptions>;
export type LaunchResult = z.infer<typeof LaunchResult>;
export type Draft = z.infer<typeof Draft>;
export type Target = z.infer<typeof Target>;
