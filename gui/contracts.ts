import type {
  Capability,
  Input,
  MethodName,
  OperationPhase,
  Output,
  Reason,
  Reply,
  Tree,
  Summary,
  PanelSnapshot,
} from "./model.ts";
import { dirty } from "./drafts.ts";

type Check = (v: unknown) => boolean;
type Fields = Record<string, Check>;
const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
function record(v: unknown): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  );
}
function enumerableStringKeysOnly(v: object): boolean {
  return (
    Object.getOwnPropertyNames(v).length === Object.keys(v).length &&
    (typeof Object.getOwnPropertySymbols === "function" ? Object.getOwnPropertySymbols(v).length === 0 : typeof Symbol !== "function")
  );
}
function shape(required: Fields, optional: Fields = {}): Check {
  return (v) =>
    record(v) &&
    enumerableStringKeysOnly(v) &&
    Object.keys(required).every((k) => own(v, k)) &&
    Object.keys(v).every((k) => (own(required, k) ? required[k](v[k]) : own(optional, k) && optional[k](v[k])));
}
const one =
  (...values: unknown[]): Check =>
  (v) =>
    values.includes(v);
const either =
  (...checks: Check[]): Check =>
  (v) =>
    checks.some((check) => check(v));
const nullable =
  (check: Check): Check =>
  (v) =>
    v === null || check(v);
const list =
  (check: Check, min = 0, max = 128): Check =>
  (v) =>
    Array.isArray(v) &&
    v.length >= min &&
    v.length <= max &&
    Object.keys(v).length === v.length &&
    v.every(check) &&
    Object.keys(v).every((k, i) => k === String(i));
const int =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  (v) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const count = int(),
  bool = one(true, false);
const label: Check = (v) =>
  typeof v === "string" &&
  v.length <= 256 &&
  v.length > 0 &&
  !/[\x00-\x1f\x7f-\x9f@]/.test(v) &&
  !/(?:Error:|TypeError:|RangeError:|\bat\s+\S+\s*\(|file:\/\/)/i.test(v);
const cursor: Check = (v) => typeof v === "string" && v.length > 0 && v.length <= 512;
const modelID: Check = (v) => typeof v === "string" && v.length <= 256 && /^[\w.:+-]+(?:\/[\w.:+-]+)*$/.test(v);
export const validID = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 256 &&
  /^[a-zA-Z0-9_][a-zA-Z0-9_.:+-]*$/.test(v) &&
  v !== "prototype" &&
  !own(Object.prototype, v);
const id = validID,
  maybe = nullable(id);
export const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
export const reasons = [
  "BOUNDARY_UNSUPPORTED",
  "ACTIVITY_UNKNOWN",
  "INBOX_UNKNOWN",
  "INPUT_PENDING",
  "MULTIPLE_TOOLS",
  "TOOL_UNTRACKED",
  "BOUNDARY_EXPIRED",
  "EXECUTION_CHANGED",
  "MODEL_CHANGED",
  "MODEL_UNAVAILABLE",
  "VARIANT_UNSUPPORTED",
  "ROLE_UNPROVEN",
  "OPERATION_CONFLICT",
  "JOURNAL_UNAVAILABLE",
  "SWITCH_UNCONFIRMED",
  "READBACK_MISMATCH",
  "CONTINUATION_UNCONFIRMED",
  "EXECUTION_UNCONFIRMED",
  "INVALID_INPUT",
  "UNAUTHORIZED",
  "CALLER_UNVERIFIED",
  "HOST_UNSUPPORTED",
  "SESSION_UNAVAILABLE",
  "INVALID_ANCESTRY",
  "SCOPE_MISMATCH",
  "TREE_INCOMPLETE",
  "TREE_CHANGED",
  "CONFIG_INVALID",
  "CONFIG_UNAVAILABLE",
  "REVISION_CONFLICT",
  "CATALOG_CHANGED",
  "UNSAFE_TARGET",
  "SYMLINK_CHANGED",
  "WRITER_BUSY",
  "RECOVERY_REQUIRED",
  "MIGRATION_REQUIRED",
  "PRESET_IN_USE",
  "BACKUP_UNAVAILABLE",
  "SLIM_UNAVAILABLE",
  "SLIM_RELOAD_UNCONFIRMED",
  "EVIDENCE_MISMATCH",
  "QUOTA_UNAVAILABLE",
  "CONDITION_UNKNOWN",
  "EARLIER_UNKNOWN",
  "NO_TARGET",
  "OBSERVE_ONLY",
  "AUTO_DISABLED",
  "SESSION_LOCKED",
  "MODE_EXCLUDED",
  "UNCHANGED",
  "DECISION_EXPIRED",
  "TIMEOUT",
  "CANCELLED",
  "DISPOSED",
  "INTERNAL",
] as const satisfies readonly Reason[];
export const phases = [
  "requested",
  "validated",
  "boundary_pending",
  "armed",
  "waiting_tool",
  "boundary_ready",
  "switch_pending",
  "switched",
  "idle_switch_pending",
  "continuation_pending",
  "awaiting_execution",
  "adopted",
  "confirmed",
  "blocked",
  "cancelled",
  "uncertain",
] as const satisfies readonly OperationPhase[];
export const capabilities = [
  "treeRead",
  "catalogRead",
  "configurationWrite",
  "presetBind",
  "idleSwitch",
  "stepHandoff",
  "childHandoff",
  "orchestratorHandoff",
  "automaticRouting",
  "globalSettingsWrite",
  "backups",
  "launcher",
] as const satisfies readonly Capability[];
const reason = one(...reasons),
  why = nullable(reason),
  phase = one(...phases);
const gate = either(shape({ available: one(true) }), shape({ available: one(false), reason }));
const gates = shape(Object.fromEntries(capabilities.map((k) => [k, gate])));
const revisions = shape({ trophilot: maybe, slim: maybe, catalog: maybe, tree: maybe, generation: count });
const model = shape({ providerID: id, id: modelID }, { variant: id }),
  ref = nullable(model);
const trigger = one("created", "prompt", "delegation", "idle", "minute", "quota", "catalog", "config", "manual");
const activity = one("busy", "idle", "retry", "unknown"),
  mode = one("new-only", "idle-and-new", "active-handoff");
const policy = one("inherit", "locked");
const node = shape({
  nodeKey: id,
  parentKey: maybe,
  role: maybe,
  roleProven: bool,
  current: bool,
  root: bool,
  activity,
  model: ref,
  binding: shape({ status: one("bound", "unbound", "unavailable"), presetName: maybe }),
  handoff: gate,
  pendingOperationID: nullable(uuid),
});
const tree = shape({
  rootSessionID: id,
  currentSessionID: id,
  rootKey: id,
  currentKey: id,
  complete: bool,
  nodes: list(node, 1),
});
const mapping = shape({ models: list(model, 1, 8) }, { readonly: bool, readonlyReason: reason });
const preset = shape(
  {
    name: id,
    slim: id,
    roles: (v) =>
      record(v) &&
      Object.keys(v).length > 0 &&
      Object.keys(v).length <= 32 &&
      enumerableStringKeysOnly(v) &&
      Object.keys(v).every((k) => id(k) && mapping(v[k])),
  },
  { referencedByRules: list(id, 0, 64) },
);
// Psychoscript may omit Intl or provide a formatter without IANA data.
// The backend always validates settings against its full timezone database.
function acceptsZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}
function hasZoneData(): boolean {
  return typeof Intl !== "undefined" && typeof Intl?.DateTimeFormat === "function" &&
    acceptsZone("UTC") && acceptsZone("Asia/Shanghai") && !acceptsZone("Trophilot/None");
}
const settings = shape({
  autoDefault: bool,
  orchestratorMode: mode,
  handoffCompression: bool,
  handoffTimeoutMs: int(1, 86400000),
  maxAgeMs: int(1, 86400000),
  timeZone: (v) =>
    typeof v === "string" && v.length > 0 && v.length <= 128 &&
    /^(?:UTC|GMT|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){1,2})$/.test(v) &&
    (!hasZoneData() || acceptsZone(v)),
  refreshIntervalMs: int(1, 86400000),
  historyEnabled: bool,
  indicatorEnabled: bool,
});
const quotaShape = shape({
  provider: id,
  period: id,
  label,
  state: one("ready", "stale", "unavailable"),
  supported: list(one("remaining", "pacing-surplus", "window-state", "reset-by"), 0, 4),
});
const quota: Check = (v) => {
  if (!quotaShape(v) || !record(v)) return false;
  const { provider, period, label } = v;
  // quotaSources emits the two validated IDs; only known pairs also have public display names.
  if (label === `${provider} · ${period}`) return true;
  const name = provider === "openai" ? "OpenAI" : provider === "zhipu" ? "Zhipu" : undefined;
  const window = period === "five_hour" ? "5h" : period === "week" ? "Weekly" : undefined;
  return !!name && !!window && label === `${name} · ${window}`;
};
const clock: Check = (v) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const identifier: Check = (v) => id(v) && v.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v);
function condition(v: unknown, depth = 1, seen = new Set<string>()): boolean {
  if (!record(v) || depth > 4 || !id(v.id) || seen.has(v.id)) return false;
  seen.add(v.id);
  const child: Check = (item) => condition(item, depth + 1, seen);
  const check = (fields: Fields) => shape({ id: identifier, type: id, ...fields })(v);
  const provider = one("openai", "zhipu");
  const source = shape({ provider, period: one("five_hour", "week") });
  const windowSource = shape({ provider, period: one("five_hour") });
  switch (v.type) {
    case "remaining":
    case "pacing-surplus":
      return check({ source, op: one("lt", "lte", "gt", "gte"), value: int(0, 100) });
    case "weekday":
      return check({ days: list(int(1, 7), 1, 7) }) && Array.isArray(v.days) && new Set(v.days).size === v.days.length;
    case "time-range":
      return check({ start: clock, end: either(clock, one("24:00")) }) && String(v.start) < String(v.end);
    case "normal-task":
      return check({ value: bool });
    case "window-state":
      return check({ source: windowSource, value: one("active", "inactive-confirmed", "unknown") });
    case "reset-by":
      return check({ source: windowSource, time: clock });
    case "all":
    case "any":
      return check({ children: list(child, 1, 8) });
    case "not":
      return check({ child });
    default:
      return false;
  }
}
const select = shape({ type: one("select"), preset: id });
const rules =
  (action: Check, ruleID: Check = id): Check =>
  (v) =>
    list(
      shape({ id: ruleID, enabled: bool, when: condition, then: either(action, shape({ type: one("observe") })) }),
      0,
      16,
    )(v) &&
    Array.isArray(v) &&
    new Set(v.map((r) => r.id)).size === v.length;
const team = shape({
  rules: rules(shape({ type: one("select"), preset: one("default", "opencode-go", "zhipu") }), identifier),
  fallback: select,
});
const orchestrator = shape({
  version: one(3),
  enabled: bool,
  mode,
  rules: rules(shape({ type: one("select"), model }, { mode })),
  fallback: ref,
});
const editor = shape({
  diskVersion: one(2, 3, 4),
  presets: list(preset, 0, 64),
  team: nullable(team),
  orchestrator: nullable(orchestrator),
  settings,
  quotaSources: list(quota, 0, 64),
  migrationRequired: bool,
});
const publicProviders = new Map([
  ["openai", "OpenAI"],
  ["anthropic", "Anthropic"],
  ["google", "Google"],
  ["zhipu", "Zhipu"],
  ["opencode-go", "OpenCode Go"],
  ["deepseek", "DeepSeek"],
  ["xai", "xAI"],
]);
const catalogRow = shape({
  providerID: id,
  providerLabel: label,
  id: modelID,
  name: label,
  enabled: bool,
  variants: list(id),
  defaultVariant: maybe,
});
const catalog = shape({
  models: list(
    (v) =>
      record(v) &&
      catalogRow(v) &&
      v.name === v.id &&
      typeof v.providerID === "string" &&
      v.providerLabel === (publicProviders.get(v.providerID) ?? v.providerID),
  ),
  complete: bool,
  nextCursor: nullable(cursor),
});
const backups = shape({
  entries: list(shape({ id, target: one("trophilot", "slim", "dual"), createdAt: count, revision: id })),
});
const plan = shape({
  nodeKey: id,
  role: maybe,
  activity,
  action: one("none", "bind", "switch-idle", "handoff"),
  current: ref,
  target: ref,
  preset: maybe,
  eligible: bool,
  reason: why,
});
const trace = shape({
  ruleID: id,
  outcome: one("true", "false", "unknown", "disabled"),
  unknownNodeIDs: list(id, 0, 16),
});
const evaluation = shape(
  {
    trigger,
    at: count,
    winner: maybe,
    authorized: bool,
    reason: why,
    targetPreset: maybe,
    targetModel: ref,
    wouldChange: bool,
    affectedRunningChildren: int(0, 128),
    trace: list(trace, 0, 64),
    plan: list(plan),
  },
  { draftID: id },
);
const kind = one("routing", "preset", "handoff", "settings");
const eventFields = { at: count, role: maybe, from: ref, to: ref, preset: maybe, reason: why };
const event = shape({
  ...eventFields,
  seq: count,
  kind,
  trigger,
  nodeKey: id,
  operationID: nullable(uuid),
  ruleID: maybe,
  result: one("held", "planned", "pending", "applied", "confirmed", "failed", "uncertain"),
});
const history = shape({ events: list(event), nextCursor: nullable(cursor), reset: bool });
const turns = shape({
  events: list(
    shape({
      ...eventFields,
      eventID: id,
      messageID: id,
      kind: one("preset", "model", "handoff"),
      confirmed: one(true),
    }),
  ),
});
const health = shape({
  configuration: one("valid", "invalid", "unknown"),
  rules: one("ready", "held", "unknown"),
  quota: one("fresh", "stale", "unavailable", "not-required"),
  syncState: one("synced", "drifted", "recovery-required", "unknown"),
});
const operation = shape({
  operationID: uuid,
  nodeKey: id,
  role: maybe,
  phase,
  from: ref,
  target: ref,
  switchVerified: bool,
  executionVerified: bool,
  reason: why,
  updatedAt: count,
  canCancel: bool,
});
const summary = shape({
  rootSessionID: id,
  currentSessionID: id,
  rootKey: id,
  current: node,
  root: node,
  auto: bool,
  sessionPolicy: policy,
  orchestratorMode: nullable(mode),
  targetPreset: maybe,
  targetModel: ref,
  hold: why,
  health,
  activeChildren: nullable(count),
  pending: count,
  quickHandoff: shape({ eligible: bool, target: ref, reason: why }),
  capabilities: gates,
});
const snapshot = shape({
  summary,
  tree,
  editor: nullable(editor),
  evaluation: nullable(evaluation),
  activeOperations: list(operation),
  recent: list(event),
});
const mutation = shape({
  operationID: uuid,
  persistence: one("not-requested", "committed"),
  reconciliation: one("complete", "pending", "partial", "blocked"),
  outcomes: list(
    shape({
      nodeKey: id,
      result: one("unchanged", "applied", "pending", "blocked", "failed", "uncertain"),
      reason: why,
      operationID: nullable(uuid),
    }),
  ),
});
const launch = shape({ presets: list(shape({ name: id, slim: id }), 0, 64), canCreate: bool, reason: why });
const launched = shape({
  operationID: uuid,
  sessionID: maybe,
  state: one("created", "verified", "blocked", "unconfirmed"),
  reason: why,
});
const draft = either(
  shape({ kind: one("preset"), preset }, { previousName: id }),
  shape({ kind: one("presets"), presets: list(preset, 0, 64) }),
  shape({ kind: one("rules"), value: team }),
  shape({ kind: one("orchestrator"), value: orchestrator }),
  shape({ kind: one("settings"), value: settings }),
);
const target = either(shape({ kind: one("root", "current") }), shape({ kind: one("node"), nodeKey: id }));
const sessionID: Check = (v) => id(v) && !/[\s*]/.test(v);
const global = { requestID: validID },
  scope = { ...global, sessionID },
  write = { ...scope, operationID: uuid, expected: revisions };
const readGlobal = (optional: Fields = {}) => shape(global, { sessionID, ...optional });
const writeGlobal = (fields: Fields, optional: Fields = {}) =>
  shape({ ...global, operationID: uuid, expected: revisions, ...fields }, { sessionID, ...optional });
const page = { cursor, limit: int(1, 128) },
  lifecycle = shape({ ...scope, operationID: uuid });
const methods: Record<MethodName, [Check, Check]> = {
  capabilities: [readGlobal(), gates],
  indicator: [shape(scope), summary],
  panelSnapshot: [shape(scope), snapshot],
  sessionTree: [shape(scope), tree],
  editorRead: [readGlobal(), editor],
  modelCatalog: [readGlobal(page), catalog],
  dryRun: [shape(scope, { draft, target, trigger, draftID: id }), evaluation],
  history: [shape(scope, { ...page, kind }), history],
  turnEvents: [shape({ ...scope, messageIDs: list(id) }), turns],
  backupSnapshot: [readGlobal(), backups],
  launchOptions: [readGlobal(), launch],
  rootAuto: [shape({ ...write, enabled: bool }), mutation],
  sessionPolicySet: [shape({ ...write, policy }), mutation],
  rootApplyOnce: [shape(write), mutation],
  presetSave: [shape({ ...write, preset }, { previousName: id, applyNow: bool }), mutation],
  presetDuplicate: [shape({ ...write, sourceName: id, newName: id }), mutation],
  presetDelete: [shape({ ...write, name: id }), mutation],
  presetApply: [shape({ ...write, name: id, target }), mutation],
  rulesSave: [shape({ ...write, value: team }), mutation],
  orchestratorSave: [shape({ ...write, value: orchestrator }), mutation],
  settingsSave: [writeGlobal({ value: settings }), mutation],
  backupRestore: [writeGlobal({ backupID: id }), mutation],
  launchPreset: [writeGlobal({ presetName: id }, { mode: policy }), launched],
  handoffStart: [shape({ ...write, target, model }), operation],
  quickHandoff: [shape({ ...write, model }), operation],
  operationStatus: [lifecycle, operation],
  operationCancel: [lifecycle, operation],
  operationReconcile: [lifecycle, operation],
};
export function validInput<M extends MethodName>(method: M, input: unknown): input is Input<M> {
  return own(methods, method) && methods[method][0](input);
}
function sameSummary(s: Summary, session?: string) {
  return (
    s.currentSessionID === session &&
    s.root.root &&
    s.root.parentKey === null &&
    s.current.current &&
    s.root.nodeKey === s.rootKey &&
    s.current.root === (session === s.rootSessionID) &&
    s.current.root === (s.rootKey === s.current.nodeKey) &&
    s.root.current === s.current.root &&
    (!s.current.root || !dirty(s.root, s.current))
  );
}
function sameTree(t: Tree, session?: string) {
  const parents = new Map(t.nodes.map((n) => [n.nodeKey, n.parentKey]));
  const verified = new Set([t.rootKey]);
  if (parents.get(t.rootKey) !== null) return false;
  if (t.complete)
    for (const node of t.nodes) {
      const path = new Set<string>();
      let key: string | null | undefined = node.nodeKey;
      while (key && !verified.has(key)) {
        if (path.has(key)) return false;
        path.add(key);
        key = parents.get(key);
      }
      if (!key) return false;
      for (const k of path) verified.add(k);
    }
  return (
    t.currentSessionID === session &&
    parents.size === t.nodes.length &&
    t.nodes.some((n) => n.root) &&
    t.nodes.some((n) => n.current) &&
    t.nodes.every((n) => n.root === (n.nodeKey === t.rootKey) && n.current === (n.nodeKey === t.currentKey)) &&
    (t.rootSessionID === session) === (t.rootKey === t.currentKey)
  );
}
function correlated(method: MethodName, data: unknown, input: Input<MethodName>) {
  if (!record(data)) return false;
  if ("operationID" in input && data.operationID !== input.operationID) return false;
  if (Array.isArray(data.outcomes) && new Set(data.outcomes.map((o) => o.nodeKey)).size !== data.outcomes.length)
    return false;
  if ("model" in input && dirty(input.model, data.target)) return false;
  if (
    method === "handoffStart" &&
    "target" in input &&
    input.target?.kind === "node" &&
    input.target.nodeKey !== data.nodeKey
  )
    return false;
  if (method === "indicator") return sameSummary(data as unknown as Summary, input.sessionID);
  if (method === "sessionTree") return sameTree(data as unknown as Tree, input.sessionID);
  if (method === "panelSnapshot") {
    const { tree: t, summary: s } = data as unknown as PanelSnapshot;
    return (
      sameTree(t, input.sessionID) &&
      sameSummary(s, input.sessionID) &&
      t.rootSessionID === s.rootSessionID &&
      t.rootKey === s.rootKey &&
      t.currentKey === s.current.nodeKey &&
      !dirty(
        s.current,
        t.nodes.find((n) => n.current),
      ) &&
      !dirty(
        s.root,
        t.nodes.find((n) => n.root),
      )
    );
  }
  if (method === "turnEvents" && "messageIDs" in input)
    return Array.isArray(data.events) && data.events.every((e) => input.messageIDs.includes(e.messageID));
  if (method === "dryRun" && "draftID" in input) return data.draftID === input.draftID;
  return true;
}
export function validateReply<M extends MethodName>(method: M, input: Input<M>, value: unknown): Reply<Output<M>> {
  const common = {
    requestID: one(input.requestID),
    revisions,
    ...(input.sessionID ? { sessionID: one(input.sessionID) } : {}),
  };
  const error = shape(
    { code: reason, retryable: bool, effect: one("none", "committed", "rolled-back", "uncertain") },
    { operationID: "operationID" in input ? one(input.operationID) : uuid },
  );
  if (
    !validInput(method, input) ||
    !record(value) ||
    !(value.ok === true
      ? shape({ ...common, ok: one(true), data: methods[method][1] })(value) && correlated(method, value.data, input)
      : shape({ ...common, ok: one(false), error })(value))
  )
    throw Error("INVALID_INPUT");
  return value as Reply<Output<M>>;
}
