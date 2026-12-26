import type { Action, Block, Decision, Notice, PanelStateModel, Result, Status } from "./model.ts";
import { consistent, proves, validate } from "./validate.ts";

interface Target { server: string; directory: string; sessionID: string }

// ServerInfo.key is opaque (contributed key or address), never a URL to
// resolve here. Pass accepted keys verbatim, never wildcard or userinfo.
function serverKey(key: string) {
  const address = key.replace(/^https?:\/\//i, "");
  return !address.includes("://") && !address.includes("//")
    && /^(?:[a-z0-9][a-z0-9._:-]*|\[[a-f0-9:.]+\](?::\d+)?)(?:\/[a-z0-9._~%/-]*)?$/i.test(address);
}

function identity(ctx: WindowContext, props: PanelProps): Target | undefined {
  try {
    if ((ctx.contract !== "1.22" && ctx.contract !== "1.23") || props.active !== true) return;
    const { App, Sessions, Server } = ctx.services;
    if (typeof Server.RpcAsync !== "function") return;
    const route = App.Route();
    if (route.kind !== "session") return;
    const { directory, sessionId: sessionID } = route;
    // Desktop 2.6.6 calls its own server "sidecar" on the route only.
    const server = route.server === "sidecar" ? "local" : route.server;
    if (!server || !directory || !sessionID || sessionID.length > 256
      || [server, directory, sessionID].some(s => typeof s !== "string" || s.trim() !== s || /[\x00-\x1f\x7f]/.test(s))
      || !serverKey(server) || /[\s*]/.test(sessionID)
      || props.sessionId !== sessionID || props.directory !== directory) return;
    const session = Sessions.Routed();
    if (session?.id === sessionID && session.serverId === server && session.directory === directory) {
      return { server, directory, sessionID };
    }
  } catch {
    // Optional services may also throw when a capability is unavailable.
  }
}

function same(a: Target, b?: Target) {
  return a.server === b?.server && a.directory === b.directory && a.sessionID === b.sessionID;
}

const timeout = 30;
const methods = { refresh: "status", preview: "preview", on: "auto", off: "auto", apply: "applyOnce" };
const gestures: Action[] = ["preview", "on", "off", "apply"];
const prefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let sequence = 0;

/**
 * Every gesture that is not offered, with the reason it is withheld. Reasons
 * come only from verified status: nothing is offered before a status is
 * verified, while a write is unconfirmed, while the policy is invalid, the
 * setting is changing or the session does not classify. A stale team
 * reading cannot authorize any write, including an Auto change.
 */
function reasons(status: Status | undefined, fence?: Notice | "no session"): Partial<Record<Action, Block>> {
  const blocked: Partial<Record<Action, Block>> = {};
  let common: Block | undefined = fence;
  if (!common) {
    if (!status) common = "unverified";
    else if (!status.policy) common = "invalid configuration";
    else if (status.decision.reason === "setting pending") common = "setting pending";
    else if (status.evidence.session === "invalid") common = "invalid session";
  }
  if (common) {
    for (const action of gestures) blocked[action] = common;
  } else if (status) {
    const { apply } = status.evidence;
    if (apply.eligible === false) {
      blocked.apply = apply.reason === "invalid" ? "invalid configuration" : apply.reason;
      if (status.policy?.version === 3 && apply.reason === "stale") blocked.on = blocked.off = "stale";
    }
  }
  return blocked;
}

/**
 * Whether a preview outcome contradicts the verified status it was previewed
 * from. A contradiction drops that status in the caller (the outcome is kept
 * and a refresh must re-verify); a merely stale or unavailable snapshot does
 * not by itself contradict an outcome that matches what it showed.
 */
function contradictsPreview(status: Status | undefined, d: Decision, enabled: boolean) {
  if (!status || !status.policy || enabled !== status.enabled) return true;
  const { evidence: ev, policy } = status;
  const block = ev.apply.eligible === false ? ev.apply.reason : undefined;
  const boundName = ev.slim.status === "bound" ? ev.slim.presetName : undefined;
  const maps = boundName != null && Object.values(policy.presets).some(group => group.slim === boundName);
  if (d.result === "hold") {
    switch (d.reason) {
      case "child unbound": return !(ev.session === "child" && ev.slim.status === "unbound");
      case "child bound": return !(ev.session === "child" && ev.slim.status === "bound" && !maps);
      case "quota unavailable":
      case "condition unknown":
      case "earlier unknown":
      case "observed":
      case "invalid time":
      case "no matching rule":
        return !(ev.target === null && ev.hold === d.reason && block === "no target");
      case "invalid session": return ev.session !== "invalid";
      default: return true;
    }
  }
  if (d.result === "failed") {
    if (d.reason === "evidence mismatch") return block !== "evidence mismatch";
    if (d.reason === "preset unavailable") return ev.slim.status !== "unavailable";
    return true;
  }
  if (!ev.target || d.preset !== ev.target.preset || d.reason !== ev.target.reason) return true;
  if (block === "unbound child" || block === "child bound" || block === "evidence mismatch" || block === "invalid") return true;
  const proven = boundName === ev.target.slim && !!ev.roles?.length && ev.roles.every(r => r.status === "match");
  return proven ? d.result !== "unchanged" : d.result !== "selected";
}

// Validated JSON only. Object field order is not part of the policy;
// array order (notably rule priority) is.
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const fields = Object.entries(a);
  return fields.length === Object.keys(b).length && fields.every(([k, v]) =>
    Object.prototype.hasOwnProperty.call(b, k) && equal(v, (b as Record<string, unknown>)[k]));
}

const noSession = (): PanelStateModel => ({ available: false, blocked: reasons(undefined, "no session") });

const detailed = (reply: Status | Result): reply is Status => "policy" in reply;

export function createController(ctx: WindowContext, invalidate: () => void) {
  let revision = 0;
  let target: Target | undefined;
  let state: PanelStateModel = noSession();
  // A reset revokes handlers, not a write already sent to the server.
  let writing = false;

  function reset() {
    revision++;
    target = undefined;
    state = noSession();
  }

  async function rpc(to: Target, action: "refresh"): Promise<Status>;
  async function rpc(to: Target, action: Action): Promise<Result>;
  async function rpc({ server, directory, sessionID }: Target, action: Action): Promise<Status | Result> {
    const requestID = `${prefix}-${++sequence}`;
    const auto = action === "on" || action === "off";
    // The only inputs the methods accept: scope, correlation and the setting.
    const input = { sessionID, requestID, ...(auto ? { enabled: action === "on" } : {}) };
    const write = auto || action === "apply";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error()), timeout * 1000);
      });
      const result = ctx.services.Server.RpcAsync<unknown>("trophilot.v1", methods[action], input,
        { server, directory, timeout });
      if (write) writing = true;
      const response = await Promise.race([result.finally(() => { if (write) writing = false; }), deadline]);
      return validate(response, action, sessionID, requestID);
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(props: PanelProps, to: Target, action: Action) {
    const token = ++revision;
    function current() {
      if (token !== revision) return false;
      if (same(to, identity(ctx, props))) return true;
      reset();
      return false;
    }
    const read = action === "refresh";
    const write = !read && action !== "preview";
    // A write sent earlier may still land; nothing is offered over it.
    const racing = writing;
    const before = state;
    target = to;
    state = { available: true, pending: action, status: before.status, blocked: reasons(before.status, before.notice) };
    const request: Promise<Status | Result> = rpc(to, action);
    invalidate();
    let status: Status | undefined;
    let failure: Decision | undefined;
    try {
      const result = await request;
      if (!current()) return;
      const d = result.decision;
      if (read) {
        if (!detailed(result)) throw Error();
        status = result;
      } else {
        const policy = before.status?.policy;
        if (!policy || result.recent.some(item => !consistent(item, policy))) throw Error();
        failure = d.result === "hold" || d.result === "failed" ? d : undefined;
        if (failure && !consistent(d, policy)) {
          failure = undefined;
          throw Error();
        }
        status = write ? undefined : before.status;
        if (write) {
          // A write is confirmed only by a fresh status that agrees with the reply.
          const fresh = await rpc(to, "refresh");
          if (!current()) return;
          status = fresh;
          // A pending or stale fresh status raced a concurrent write and may
          // still show the obsolete setting; it confirms nothing, for any write.
          const stale = fresh.evidence.apply.eligible === false && fresh.evidence.apply.reason === "stale";
          if (!fresh.policy || !equal(policy, fresh.policy) || fresh.evidence.session !== before.status?.evidence.session
            || fresh.decision.reason === "setting pending" || stale || failure || fresh.enabled !== result.enabled) throw Error();
          // Team writes are remembered first in the immediate reply and
          // must still be current in the independent same-session readback.
          if (policy.version === 3 && (!equal(result.recent[0], d) || !equal(fresh.recent[0], d))) throw Error();
          if (action === "apply") {
            if (result.enabled !== before.status?.enabled || (d.result !== "applied" && d.result !== "unchanged")
              || !d.preset || !consistent(d, fresh.policy)
              || fresh.evidence.target?.reason !== d.reason || !proves(fresh, d.preset)
              || !equal(fresh.recent[0], d)) throw Error();
          }
        } else if (!consistent(d, status?.policy ?? null)) throw Error();
        else if (contradictsPreview(before.status, d, result.enabled)) {
          // Preserve the outcome, drop the contradicted status in the catch
          // below: nothing is offered until a refresh re-verifies. No extra RPC.
          failure = d;
          throw Error();
        }
      }
      state = { available: true, blocked: reasons(status, racing ? "unconfirmed" : undefined), status,
        outcome: read ? undefined : d, uncertain: racing || undefined };
    } catch {
      if (!current()) return;
      const notice: Notice = write || racing ? "unconfirmed" : "unverified";
      state = { available: true, blocked: reasons(status, notice), status: write ? status : undefined, outcome: failure,
        uncertain: write || racing || undefined, notice };
    }
    invalidate();
  }

  function snapshot(props: PanelProps) {
    const to = identity(ctx, props);
    if (target && (!to || !same(target, to))) reset();
    const token = revision;
    const view: PanelStateModel = target ? state : { available: !!to, blocked: reasons(undefined, to ? undefined : "no session") };
    return {
      state: view,
      act(action: Action) {
        if (!to || token !== revision || !view.available || view.pending || typeof action !== "string"
          || !Object.prototype.hasOwnProperty.call(methods, action)
          || (action !== "refresh" && (view.blocked[action] !== undefined || writing))) return;
        if (!same(to, identity(ctx, props))) {
          reset();
          return;
        }
        void run(props, to, action);
      },
    };
  }

  function focus(props: PanelProps) {
    snapshot(props).act("refresh");
  }

  return { focus, reset, snapshot };
}

import type {
  Capability,
  GlobalSettings,
  PresetDefinition,
  SessionPolicy,
  ModelRef,
  BackupSnapshot,
  Evaluation,
  Draft,
  ID,
  Input,
  MethodName,
  Mutation,
  MutationResult,
  NodePlan,
  Tree,
  TreeNode,
  Operation,
  Output,
  Params,
  Reason,
  Revisions,
} from "./model.ts";
import { identify, sameScope, type WindowScope } from "./scope.ts";
import { WindowStore, ownerKey, type Review, type Page, type WindowState } from "./store.ts";
import { RpcClient } from "./rpc.ts";
import { dirty, sameRevision, matchesReceipt } from "./drafts.ts";
import { active } from "./derive.ts";
import { validInput } from "./contracts.ts";

type WriteMethod = { [M in MethodName]: Input<M> extends Mutation ? M : never }[MethodName];
type ReadMethod = Exclude<MethodName, WriteMethod | "operationCancel">;
const gates: Record<WriteMethod, Capability> = {
  rootAuto: "automaticRouting",
  sessionPolicySet: "automaticRouting",
  rootApplyOnce: "presetBind",
  presetApply: "presetBind",
  presetSave: "configurationWrite",
  presetDuplicate: "configurationWrite",
  presetDelete: "configurationWrite",
  rulesSave: "configurationWrite",
  orchestratorSave: "configurationWrite",
  settingsSave: "globalSettingsWrite",
  backupRestore: "backups",
  launchPreset: "launcher",
  handoffStart: "stepHandoff",
  quickHandoff: "childHandoff",
};
const kinds: Partial<Record<WriteMethod, Draft["kind"]>> = {
  presetSave: "preset",
  rulesSave: "rules",
  orchestratorSave: "orchestrator",
  settingsSave: "settings",
};
interface OpIntent {
  originNodeKey: ID;
  projectedNodeKey: ID;
  targetKind: "current" | "root" | "node";
  expectedRootSessionID: string;
  targetSessionID: ID | null;
  expectedRole: TreeNode["role"];
  expectedModel: ModelRef | null;
  tree: Revisions["tree"];
}
type ReviewedNode = OpIntent & NodePlan & { isRoot: boolean; isCurrent: boolean };
function captureTarget(tree: Tree, revision: Revisions["tree"], node: TreeNode, model: ModelRef | null): OpIntent {
  return {
    originNodeKey: node.nodeKey,
    projectedNodeKey: node.nodeKey,
    targetKind: node.root ? "root" : node.current ? "current" : "node",
    expectedRootSessionID: tree.rootSessionID,
    targetSessionID: node.root ? tree.rootSessionID : node.current ? tree.currentSessionID : null,
    expectedRole: node.role,
    expectedModel: model && { ...model },
    tree: revision,
  };
}
interface WriteIntent {
  expected?: Revisions;
  enabled?: boolean;
  policy?: SessionPolicy;
  preset?: PresetDefinition;
  name?: string;
  newName?: string;
  sourceName?: string;
  applyNow?: boolean;
  model?: ModelRef;
  target?: Input<"handoffStart">["target"];
  backupID?: string;
  value?: unknown;
}
interface Fence {
  operationID: string;
  method: WriteMethod | "operationCancel";
  sent: boolean;
  contradictory?: boolean;
  intent?: WriteIntent;
  sessionID?: string;
  receipt?: Revisions;
  result?: MutationResult;
  binding?: string;
  plan?: ReviewedNode[];
  tracked?: Operation[];
  duplicate?: PresetDefinition;
  backup?: BackupSnapshot["entries"][number];
  before?: Revisions;
}

export class WindowController {
  readonly store: WindowStore;
  readonly rpc: RpcClient;
  private disposed = false;
  private epoch = 0;
  private tickets = new Map<string, number>();
  private gesture = 0;
  private authoritySeq = 0;
  private discoverySeq = 0;
  private readRevisions = new Map<ReadMethod, Revisions>();
  private fences: Map<string, Fence>;
  private intents = new Map<string, OpIntent>();
  private projection?: WindowController;
  private scopeKey(root = this.state.snapshot?.tree.rootSessionID) {
    const scope = this.state.scope;
    return scope && (!scope.sessionID || root) ? ownerKey(scope, root) : "";
  }
  private get fence() {
    return this.fences.get(this.scopeKey());
  }
  private fenceState(key = this.scopeKey()) {
    const f = this.fences.get(key);
    return {
      pendingWrite: f?.sent ? { method: f.method, operationID: f.operationID } : undefined,
      uncertain: f && !f.sent ? f.operationID : undefined,
      uncertainMethod: f && !f.sent ? f.method : undefined,
    };
  }
  readonly cleanup = new Set<() => void>();
  readonly ctx: WindowContext;
  readonly ui: UiLibrary;
  private parent?: WindowController;
  constructor(ctx: WindowContext, ui: UiLibrary, parent?: WindowController) {
    this.ctx = ctx;
    this.ui = ui;
    this.parent = parent;
    this.store = new WindowStore(parent?.store);
    this.fences = parent?.fences ?? new Map();
    this.rpc = new RpcClient(ctx, !!parent);
    this.route();
  }
  private identify() {
    const s = identify(this.ctx);
    return s && this.parent ? { server: s.server, directory: s.directory } : s;
  }
  global(): WindowController {
    if (this.parent || !this.state.scope?.sessionID || this.disposed) return this;
    if (!this.projection) {
      const g = (this.projection = new WindowController(this.ctx, this.ui, this));
      g.patch({ uiPrefs: this.state.uiPrefs, visible: this.state.visible });
      this.cleanup.add(
        g.store.subscribe(() => {
          this.patch(dirty(g.state.uiPrefs, this.state.uiPrefs) ? { uiPrefs: g.state.uiPrefs } : {});
        }),
      );
      this.cleanup.add(() => g.dispose());
    }
    return this.projection;
  }
  globalCapabilities() {
    return this.global().read("capabilities", {});
  }
  globalEditorRead() {
    return this.global().read("editorRead", {});
  }
  globalBackupSnapshot() {
    return this.global().read("backupSnapshot", {});
  }
  globalSettingsSave(value: GlobalSettings, expected?: Revisions) {
    return this.global().write("settingsSave", { value }, expected);
  }
  globalBackupRestore(backupID: string, expected?: Revisions) {
    return this.global().write("backupRestore", { backupID }, expected);
  }
  hasDirtyDraftsForWorkspace(): boolean {
    const s = this.state.scope;
    return !s || this.store.dirtyWorkspace(s);
  }
  async reconcileGlobal(): Promise<boolean> {
    const g = this.global(),
      f = g.fence,
      { generation } = g.state;
    if (!f || f.sent || !g.current(generation)) return false;
    const [editor, backups, options] = await Promise.all([
      g.globalEditorRead(),
      g.globalBackupSnapshot(),
      g.read("launchOptions", {}),
    ]);
    if (!editor || !backups || !options || !g.current(generation) || g.fence !== f) return false;
    const fresh = g.state.revisions,
      b = f.backup;
    if (
      !fresh ||
      !f.before ||
      (!f.receipt && sameRevision(fresh, f.before)) ||
      (f.receipt && !matchesReceipt(f.method, fresh, f.receipt)) ||
      editor !== g.state.editor ||
      backups !== g.state.backups ||
      options !== g.state.launchOptions ||
      !matchesReceipt("backupRestore", g.readRevisions.get("backupSnapshot"), fresh) ||
      !matchesReceipt("settingsSave", g.readRevisions.get("launchOptions"), fresh)
    )
      return false;
    const settings = f.method === "settingsSave" && f.intent?.value;
    const verified = settings
      ? !!fresh.trophilot && fresh.trophilot !== f.before.trophilot && !dirty(editor.settings, settings)
      : b &&
        (b.target === "dual"
          ? !!f.receipt?.trophilot && !!f.receipt.slim
          : backups.entries.some((entry) => !dirty(entry, b)) && fresh[b.target] === b.revision);
    if (!verified) return false;
    g.fences.delete(g.scopeKey());
    g.patch({ ...g.fenceState(), error: undefined });
    if (settings && !dirty(g.state.drafts.settings?.value, settings)) g.discard("settings");
    return true;
  }
  get manualRecovery() {
    const f = this.fence;
    return f?.backup?.target === "dual" && !f.sent && !(f.receipt?.trophilot && f.receipt.slim);
  }
  get state() {
    return this.store.state;
  }
  patch(patch: Partial<WindowState>) {
    if (this.disposed) return;
    const review = this.state.review;
    if (
      review?.fingerprint &&
      !this.state.pendingWrite &&
      !("review" in patch) &&
      review.fingerprint !== this.planFingerprint({ ...this.state, ...patch })
    ) {
      // Invalidation is sticky: even A -> B -> A must fetch a new evaluation.
      patch = { ...patch, review: { ...review, fingerprint: "" }, evaluation: undefined };
    }
    if ((patch.page && patch.page !== this.state.page) || (patch.rulesTab && patch.rulesTab !== this.state.rulesTab)) {
      this.tickets.set("dryRun", (this.tickets.get("dryRun") ?? 0) + 1);
      patch = { ...patch, evaluation: undefined };
    }
    this.store.update(this.state.generation, patch);
    if (
      this.projection &&
      (patch.uiPrefs || "visible" in patch) &&
      (dirty(this.projection.state.uiPrefs, this.state.uiPrefs) || this.projection.state.visible !== this.state.visible)
    )
      this.projection.patch({ uiPrefs: this.state.uiPrefs, visible: this.state.visible });
  }
  current(generation: number) {
    return (
      !this.disposed &&
      generation === this.state.generation &&
      !!this.state.scope &&
      sameScope(this.state.scope, this.identify()) &&
      (!this.parent || !!this.parent.state.scope?.sessionID)
    );
  }
  guard<T extends unknown[]>(fn: (...args: T) => unknown) {
    const { generation, revisions } = this.state;
    const token = this.gesture;
    return (...args: T) => {
      if (
        token === this.gesture &&
        this.current(generation) &&
        this.state.visible &&
        (this.state.revisions === revisions || sameRevision(this.state.revisions, revisions))
      )
        fn(...args);
    };
  }
  revoke() {
    this.gesture++;
  }
  captureGesture() {
    const token = this.gesture;
    return () => token === this.gesture && this.state.visible && !this.disposed;
  }
  route() {
    if (this.disposed) return;
    this.epoch++;
    this.tickets.clear();
    this.readRevisions.clear();
    const old = this.state.activeDialog;
    this.store.route(this.identify());
    this.projection?.route();
    if (old && this.ctx.services.Dialog.IsOpen(old)) this.ctx.services.Dialog.Close();
    if (this.fence) this.patch(this.fenceState());
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.rpc.dispose();
    this.store.dispose();
    for (const fn of this.cleanup) {
      try {
        fn();
      } catch {
        /* Continue revoking remaining hooks. */
      }
    }
    this.cleanup.clear();
  }
  open(page: Page) {
    if (this.disposed) return;
    this.patch({ page });
    if (this.ctx.services.Popover.IsOpen("home")) this.ctx.services.Popover.Close();
    this.ctx.services.Layout.OpenPanel("presets");
  }
  dialog(id: string) {
    this.patch({ activeDialog: id });
    this.ctx.services.Dialog.Open(id);
  }
  close() {
    const id = this.state.activeDialog;
    this.patch({ activeDialog: undefined, picker: undefined, review: undefined });
    if (id && this.ctx.services.Dialog.IsOpen(id)) this.ctx.services.Dialog.Close();
  }
  draft(draft: Draft) {
    const { drafts, bases, revisions, presetBase, editor, pendingWrite } = this.state;
    if (pendingWrite || !revisions) return;
    this.patch({
      drafts: { ...drafts, [draft.kind]: draft },
      bases: { ...bases, [draft.kind]: bases[draft.kind] ?? revisions },
      evaluation: undefined,
      presetBase:
        draft.kind === "preset"
          ? (presetBase ?? editor?.presets.find((p) => p.name === draft.previousName))
          : presetBase,
    });
  }
  discard(kind: Draft["kind"]) {
    const drafts = { ...this.state.drafts },
      bases = { ...this.state.bases };
    delete drafts[kind];
    delete bases[kind];
    this.patch({
      drafts,
      bases,
      conflictState: undefined,
      error: undefined,
      evaluation: undefined,
      ...(kind === "preset" ? { presetBase: undefined } : {}),
    });
  }
  async refresh() {
    const { scope, visible, generation } = this.state;
    if (!visible || !scope) return;
    if (scope.sessionID) await this.read("panelSnapshot", {});
    else
      await Promise.all([this.read("capabilities", {}), this.read("editorRead", {}), this.read("launchOptions", {})]);
    if (this.current(generation) && this.state.uncertain && scope.sessionID) await this.reconcile(this.state.uncertain);
  }
  private identity(expected: OpIntent, tree = this.state.snapshot?.tree, revision = this.state.revisions?.tree) {
    if (!tree?.complete || !revision || tree.rootSessionID !== expected.expectedRootSessionID) return;
    // Away from the targeted child, only a previously attested key identifies it.
    const projected = tree.nodes.some((n) => n.nodeKey === expected.projectedNodeKey)
      ? expected.projectedNodeKey
      : expected.originNodeKey;
    const node = tree.nodes.find((n) => {
      switch (expected.targetKind) {
        case "root":
          return n.root && n.nodeKey === tree.rootKey;
        case "current":
          return tree.currentSessionID === expected.targetSessionID
            ? n.current && n.nodeKey === tree.currentKey
            : !n.root && !n.current && n.nodeKey === projected;
        case "node":
          return n.nodeKey === expected.originNodeKey && !n.root;
      }
    });
    if (!node?.roleProven || node.role !== expected.expectedRole) return;
    if (node.nodeKey !== expected.originNodeKey && (!expected.tree || revision === expected.tree)) return;
    return node;
  }
  private destination(expected: OpIntent) {
    const node = this.identity(expected);
    return node && expected.expectedModel && !dirty(node.model, expected.expectedModel) ? node : undefined;
  }
  private matchesIntent(op: Operation, key = this.scopeKey()) {
    const id = JSON.stringify([key, op.operationID]);
    const expected = this.intents.get(id);
    if (!expected || dirty(expected.expectedModel, op.target)) return false;
    const node = this.identity(expected);
    if (!node || (op.nodeKey !== expected.originNodeKey && op.nodeKey !== expected.projectedNodeKey)) return false;
    // Job status may retain the original key, but that key cannot now name a sibling.
    return node.nodeKey === op.nodeKey || !this.state.snapshot?.tree.nodes.some((n) => n.nodeKey === op.nodeKey);
  }
  private projectOperations(owner: string, tree: Tree, revision: Revisions["tree"], operations: Operation[]) {
    const projections = new Map<string, OpIntent>();
    for (const op of operations) {
      const id = JSON.stringify([owner, op.operationID]);
      const expected = this.intents.get(id);
      const node = expected
        ? this.identity(expected, tree, revision)
        : tree.nodes.find((n) => n.nodeKey === op.nodeKey);
      if (
        !revision ||
        !node?.roleProven ||
        node.nodeKey !== op.nodeKey ||
        projections.has(id) ||
        (expected && dirty(expected.expectedModel, op.target))
      )
        return op;
      projections.set(
        id,
        expected ? { ...expected, projectedNodeKey: node.nodeKey } : captureTarget(tree, revision, node, op.target),
      );
    }
    for (const [id, projection] of projections) this.intents.set(id, projection);
  }
  private settled(op: Operation) {
    if (active(op) || op.phase === "blocked" || op.phase === "cancelled") return true;
    const intent = this.intents.get(JSON.stringify([this.scopeKey(), op.operationID]));
    return !!intent && !!this.destination(intent);
  }
  private contradiction(operationID: string, method: MethodName, key = this.scopeKey()) {
    const fence = this.fences.get(key);
    if (fence) {
      if (!fence.tracked?.some((o) => o.operationID === operationID)) fence.contradictory = true;
    } else
      this.fences.set(key, {
        operationID,
        method: method === "operationCancel" ? method : "handoffStart",
        sent: false,
        contradictory: true,
      });
    this.patch({
      ...this.fenceState(key),
      error: "READBACK_MISMATCH",
      revisions: undefined,
      operations: this.state.operations.filter((o) => o.operationID !== operationID || active(o)),
    });
  }
  // Terminal evidence belongs to the displayed receipt, not the current tree's node keys.
  private receiptEvidence(op: Operation) {
    return !active(op) && this.state.mutation?.outcomes.some(o => o.operationID === op.operationID);
  }
  private operation(op: Operation) {
    const intent = this.intents.get(JSON.stringify([this.scopeKey(), op.operationID]));
    if (intent && op.nodeKey !== intent.projectedNodeKey && this.identity(intent)?.nodeKey === intent.projectedNodeKey)
      op = { ...op, nodeKey: intent.projectedNodeKey };
    const prior = this.state.operations.find((o) => o.operationID === op.operationID);
    if (prior && (prior.updatedAt > op.updatedAt || (!active(prior) && active(op)))) return;
    const rest = this.state.operations.filter((o) => o.operationID !== op.operationID);
    this.patch({ operations: [op, ...rest].filter((o, i) => i < 100 || this.receiptEvidence(o)) });
  }
  async read<M extends ReadMethod>(method: M, args: Params<M>): Promise<Output<M> | undefined> {
    const { generation, scope, drafts } = this.state;
    if (
      !scope ||
      !this.current(generation) ||
      Object.prototype.hasOwnProperty.call(gates, method) ||
      String(method) === "operationCancel"
    )
      return;
    const key = "operationID" in args ? `op:${args.operationID}` : method;
    const authority = method === "indicator" || method === "panelSnapshot" ? ++this.authoritySeq : undefined;
    const discovery =
      !scope.sessionID && ["capabilities", "editorRead", "launchOptions"].includes(method)
        ? this.discoverySeq
        : undefined;
    const ticket = (this.tickets.get(key) ?? 0) + 1,
      epoch = this.epoch;
    this.tickets.set(key, ticket);
    const current = () =>
      this.current(generation) &&
      epoch === this.epoch &&
      (authority === undefined || authority === this.authoritySeq) &&
      (discovery === undefined || discovery === this.discoverySeq) &&
      ticket === this.tickets.get(key) &&
      (method !== "dryRun" || drafts === this.state.drafts);
    try {
      const reply = await this.rpc.call(scope, method, args);
      if (!current()) return;
      if (!reply.ok) {
        this.failure(method, reply.error.code);
        return;
      }
      const data = reply.data,
        revisions = reply.revisions;
      if (!scope.sessionID) this.readRevisions.set(method, revisions);
      const as = <K extends ReadMethod>(name: K) => {
        if ((method as ReadMethod) !== name) throw Error();
        return data as Output<K>;
      };
      switch (method) {
        case "panelSnapshot": {
          const snapshot = as("panelSnapshot");
          const { summary, editor, tree, activeOperations } = snapshot;
          const owner = this.scopeKey(tree.rootSessionID);
          const inconsistent = this.projectOperations(owner, tree, revisions.tree, activeOperations);
          if (inconsistent) {
            this.contradiction(inconsistent.operationID, method, owner);
            return;
          }
          const priorOps = owner === this.scopeKey() ? [...this.state.operations] : [];
          const tracked = this.fences.get(owner)?.tracked ?? [];
          for (const op of tracked) if (!priorOps.some((o) => o.operationID === op.operationID)) priorOps.push(op);
          const previous = priorOps.filter(
            (o) =>
              (this.receiptEvidence(o) ||
                tracked.some((t) => t.operationID === o.operationID) ||
                tree.nodes.some((n) => n.nodeKey === o.nodeKey)) &&
              !activeOperations.some((a) => a.operationID === o.operationID),
          );
          const latest = activeOperations.map((op) => {
            const prior = priorOps.find((o) => o.operationID === op.operationID);
            return prior && (prior.updatedAt > op.updatedAt || !active(prior)) ? { ...prior, nodeKey: op.nodeKey } : op;
          });
          this.patch({
            ...this.fenceState(owner),
            snapshot,
            summary,
            tree,
            editor: editor ?? undefined,
            revisions,
            capabilities: summary.capabilities,
            ...(revisions.catalog !== this.state.revisions?.catalog ? { catalog: undefined } : {}),
            operations: [...latest, ...previous].filter((o, i) => i < 128 || this.receiptEvidence(o)),
            error: this.state.conflictState ? "REVISION_CONFLICT" : undefined,
          });
          break;
        }
        case "indicator": {
          const summary = as("indicator");
          const tree = this.state.snapshot?.tree;
          if (
            !tree ||
            !sameRevision(revisions, this.state.revisions) ||
            summary.rootSessionID !== tree.rootSessionID ||
            summary.rootKey !== tree.rootKey ||
            summary.current.nodeKey !== tree.currentKey ||
            dirty(summary.current, this.state.snapshot?.summary.current) ||
            dirty(summary.root, this.state.snapshot?.summary.root) ||
            dirty(summary.quickHandoff, this.state.snapshot?.summary.quickHandoff) ||
            dirty(summary.capabilities, this.state.snapshot?.summary.capabilities) ||
            summary.sessionPolicy !== this.state.snapshot?.summary.sessionPolicy ||
            !tree.nodes.some((n) => n.current && n.nodeKey === summary.current.nodeKey)
          ) {
            this.patch({ capabilities: undefined, revisions: undefined });
            void this.refresh();
            return;
          }
          this.patch({ summary, capabilities: summary.capabilities });
          break;
        }
        case "capabilities":
          this.patch({ capabilities: as("capabilities") });
          break;
        case "editorRead":
          if (!scope.sessionID) this.patch({ editor: as("editorRead"), revisions, error: undefined });
          break;
        case "sessionTree":
          if (sameRevision(revisions, this.state.revisions)) this.patch({ tree: as("sessionTree") });
          break;
        case "modelCatalog": {
          const catalog = as("modelCatalog");
          if (revisions.catalog !== this.state.revisions?.catalog) {
            this.patch({ error: "CATALOG_CHANGED", catalog: undefined });
            return;
          }
          const prior = "cursor" in args && args.cursor ? (this.state.catalog?.models ?? []) : [];
          this.patch({ catalog: { ...catalog, models: [...prior, ...catalog.models] } });
          break;
        }
        case "backupSnapshot":
          this.patch({ backups: as("backupSnapshot") });
          break;
        case "history":
          this.patch({ history: as("history") });
          break;
        case "turnEvents":
          this.patch({ turnEvents: as("turnEvents").events });
          break;
        case "launchOptions":
          this.patch({ launchOptions: as("launchOptions") });
          break;
        case "dryRun": {
          if (!sameRevision(revisions, this.state.revisions)) {
            this.patch({ error: "REVISION_CONFLICT", evaluation: undefined });
            return;
          }
          const { draft } = args as Params<"dryRun">;
          const evaluationKind = !draft
            ? this.state.rulesTab
            : draft.kind === "rules"
              ? "team"
              : draft.kind === "orchestrator"
                ? "orchestrator"
                : draft.kind === "settings"
                  ? undefined
                  : "preset";
          this.patch({ evaluation: as("dryRun"), evaluationKind });
          break;
        }
        case "operationStatus":
        case "operationReconcile": {
          const op = method === "operationStatus" ? as("operationStatus") : as("operationReconcile");
          if (!active(op) && (op.phase === "adopted" || op.phase === "confirmed")) {
            const owner = this.scopeKey();
            const panel = await this.read("panelSnapshot", {});
            if (!current() || !panel || owner !== this.scopeKey()) return;
          }
          if (!this.matchesIntent(op) || !this.settled(op)) {
            this.contradiction(op.operationID, method);
            return;
          }
          this.operation(op);
          break;
        }
      }
      return data;
    } catch (error) {
      if (
        current() &&
        error instanceof Error &&
        error.message === "INVALID_INPUT" &&
        "operationID" in args &&
        typeof args.operationID === "string"
      )
        this.contradiction(args.operationID, method);
      else if (current()) this.failure(method, "HOST_UNSUPPORTED");
    }
  }
  private failure(method: ReadMethod, error: Reason) {
    const discovery = ["capabilities", "launchOptions", "editorRead"].includes(method);
    if (discovery) this.discoverySeq++;
    this.patch({
      error,
      ...(method === "panelSnapshot" || discovery
        ? { revisions: undefined, capabilities: undefined, launchOptions: undefined }
        : {}),
      ...(method === "dryRun" ? { evaluation: undefined } : {}),
    });
  }
  planFingerprint(state = this.state) {
    const { snapshot, revisions, capabilities, tree } = state;
    return JSON.stringify([revisions, snapshot?.tree.nodes, tree?.nodes, capabilities]);
  }
  private planAllowed(e: Evaluation) {
    const { snapshot, capabilities: g } = this.state;
    if (!snapshot?.tree.complete || !g || new Set(e.plan.map((p) => p.nodeKey)).size !== e.plan.length) return false;
    return e.plan.every((p) => {
      const n = snapshot.tree.nodes.find((node) => node.nodeKey === p.nodeKey);
      if (!n || p.activity !== n.activity || p.role !== n.role || dirty(p.current, n.model)) return false;
      if (
        p.action !== "none" &&
        (n.pendingOperationID || this.state.operations.some((o) => active(o) && o.nodeKey === n.nodeKey))
      )
        return false;
      if (p.action === "handoff" && n.activity === "idle" && !g.idleSwitch.available) return false;
      if (p.action === "switch-idle") return !!p.target && n.roleProven && g.idleSwitch.available;
      if (p.action === "handoff")
        return (
          !!p.target &&
          n.roleProven &&
          n.handoff.available &&
          !n.pendingOperationID &&
          g.stepHandoff.available &&
          g[n.root ? "orchestratorHandoff" : "childHandoff"].available
        );
      return p.action !== "bind" || g.presetBind.available;
    });
  }
  canConfirm(r: Review) {
    const { evaluation: e, action, draft } = r;
    const { snapshot, revisions, editor } = this.state;
    if (
      this.state.review !== r ||
      r.fingerprint !== this.planFingerprint() ||
      !e ||
      this.state.evaluation !== e ||
      !sameRevision(r.expected, revisions) ||
      !this.allowed(action === "apply" ? "presetApply" : "presetSave")
    )
      return false;
    if (
      action === "apply"
        ? dirty(
            editor?.presets.find((p) => p.name === draft.preset.name),
            draft.preset,
          )
        : draft !== this.state.drafts.preset
    )
      return false;
    if (action === "only") return true;
    return (
      !!snapshot &&
      !!this.state.capabilities?.presetBind.available &&
      e.authorized &&
      e.targetPreset === draft.preset.name &&
      e.plan.length === snapshot.tree.nodes.length &&
      new Set(e.plan.map((n) => n.nodeKey)).size === e.plan.length &&
      e.plan.every((n) => n.preset === draft.preset.name) &&
      this.planAllowed(e)
    );
  }
  allowed(method: WriteMethod | "operationCancel") {
    const { scope, capabilities, snapshot, revisions, summary, operations } = this.state;
    if (
      !this.state.visible ||
      this.fence ||
      !scope ||
      !revisions ||
      !capabilities ||
      !this.current(this.state.generation) ||
      !capabilities[method === "operationCancel" ? "stepHandoff" : gates[method]]?.available
    )
      return false;
    if (
      scope.sessionID &&
      (!summary ||
        !snapshot?.tree.complete ||
        !this.state.tree?.complete ||
        this.state.tree.rootSessionID !== snapshot.tree.rootSessionID ||
        this.state.tree.rootKey !== snapshot.tree.rootKey ||
        this.state.tree.currentKey !== snapshot.tree.currentKey ||
        !capabilities.treeRead.available ||
        summary.rootSessionID !== snapshot.tree.rootSessionID ||
        summary.currentSessionID !== scope.sessionID ||
        summary.current.nodeKey !== snapshot.tree.currentKey ||
        summary.rootKey !== snapshot.tree.rootKey)
    )
      return false;
    if (method === "backupRestore") return !this.hasDirtyDraftsForWorkspace();
    if (method === "launchPreset") return !scope.sessionID && !!this.state.launchOptions?.canCreate;
    if (method === "settingsSave") return true;
    if (!scope.sessionID || !summary) return false;
    if (
      (method === "handoffStart" || method === "quickHandoff") &&
      (summary.sessionPolicy === "locked" || summary.quickHandoff.reason === "SESSION_LOCKED")
    )
      return false;
    if ((method === "rulesSave" || method === "orchestratorSave") && !capabilities.automaticRouting.available)
      return false;
    if (method === "rootApplyOnce") {
      const evaluation = snapshot?.evaluation;
      return (
        !!evaluation?.authorized &&
        evaluation.plan.every((p) => p.preset === null || p.preset === evaluation.targetPreset) &&
        this.planAllowed(evaluation)
      );
    }
    if (method === "quickHandoff")
      return (
        !summary.current.root &&
        (summary.current.activity !== "idle" || capabilities.idleSwitch.available) &&
        summary.current.roleProven &&
        !!summary.current.role &&
        summary.current.handoff.available &&
        capabilities.stepHandoff.available &&
        !!summary.quickHandoff.target &&
        summary.quickHandoff.eligible &&
        !summary.current.pendingOperationID &&
        !operations.some((o) => o.nodeKey === summary.current.nodeKey && active(o))
      );
    return true;
  }
  private async conflict(kind?: Draft["kind"]) {
    const { generation } = this.state;
    this.patch({ conflictState: kind, error: "REVISION_CONFLICT", revisions: undefined });
    await this.refresh();
    if (!this.current(generation)) return;
    this.patch({ error: "REVISION_CONFLICT" });
    if (kind === "preset" && this.state.drafts.preset) {
      this.close();
      this.dialog("revision-conflict");
    }
  }
  async preview(draft: Draft) {
    let draftID: string;
    try {
      draftID = this.rpc.id();
    } catch {
      this.patch({ error: "HOST_UNSUPPORTED" });
      return;
    }
    const evaluation = await this.read("dryRun", {
      draft,
      draftID,
      trigger: "manual",
    });
    if (!evaluation && this.state.error === "REVISION_CONFLICT" && this.state.drafts[draft.kind] === draft)
      await this.conflict(draft.kind);
    return evaluation;
  }
  async write<M extends WriteMethod>(
    method: M,
    args: Params<M>,
    expected = this.state.revisions,
  ): Promise<Output<M> | undefined> {
    const { generation, scope, revisions, bases, summary, editor, capabilities } = this.state;
    if (!scope || !this.current(generation) || !this.allowed(method) || !expected) return;
    const kind = kinds[method];
    if (!sameRevision(expected, revisions) || (kind && bases[kind] && !sameRevision(bases[kind], expected))) {
      await this.conflict(kind);
      return;
    }
    if (method === "presetApply" || (method === "presetSave" && (!("applyNow" in args) || args.applyNow !== false))) {
      const r = this.state.review;
      if (!r || !this.canConfirm(r)) return;
      if (method === "presetApply") {
        const input = args as Params<"presetApply">;
        if (r.action !== "apply" || input.name !== r.draft.preset.name || input.target?.kind !== "root") return;
      } else {
        const input = args as Params<"presetSave">;
        if (r.action !== "save" || dirty(input.preset, r.draft.preset) || input.previousName !== r.draft.previousName)
          return;
      }
    }
    if (method === "orchestratorSave" || method === "settingsSave") {
      const value = (args as Params<"orchestratorSave"> | Params<"settingsSave">).value;
      const modes =
        "orchestratorMode" in value
          ? [value.orchestratorMode]
          : [value.mode, ...value.rules.flatMap((r) => (r.then.type === "select" ? [r.then.mode] : []))];
      if (modes.includes("idle-and-new") && !capabilities?.idleSwitch.available) return;
      if (
        modes.includes("active-handoff") &&
        !(capabilities?.stepHandoff.available && capabilities.orchestratorHandoff.available)
      )
        return;
    }
    if (
      method === "backupRestore" &&
      !this.state.backups?.entries.some((b) => "backupID" in args && b.id === args.backupID)
    )
      return;
    if (
      method === "launchPreset" &&
      !this.state.launchOptions?.presets.some((p) => "presetName" in args && p.name === args.presetName)
    )
      return;
    if (method === "presetDelete" && "name" in args) {
      const preset = editor?.presets.find((p) => p.name === args.name);
      if (!preset || preset.referencedByRules?.length) return;
    }
    if (method === "quickHandoff" && (!("model" in args) || dirty(args.model, summary?.quickHandoff.target))) return;
    if (method === "handoffStart" && "target" in args) {
      const target = args.target as Input<"handoffStart">["target"];
      const node = this.state.snapshot?.tree.nodes.find((n) =>
        target.kind === "root" ? n.root : target.kind === "current" ? n.current : n.nodeKey === target.nodeKey,
      );
      if (
        !node?.roleProven ||
        (node.activity === "idle" && !capabilities?.idleSwitch.available) ||
        !node.handoff.available ||
        node.pendingOperationID ||
        !capabilities?.[node.root ? "orchestratorHandoff" : "childHandoff"].available ||
        this.state.operations.some((o) => o.nodeKey === node.nodeKey && active(o))
      )
        return;
    }
    let operationID: string;
    try {
      operationID = this.rpc.id();
    } catch {
      this.patch({ error: "HOST_UNSUPPORTED" });
      return;
    }
    return this.send(method, { ...args, expected, operationID }, scope, operationID, kind) as Promise<
      Output<M> | undefined
    >;
  }
  canCancel(operationID: string) {
    const { operations, snapshot, capabilities } = this.state;
    const op = operations.find((o) => o.operationID === operationID && o.canCancel && active(o));
    const node = snapshot?.tree.nodes.find((n) => n.nodeKey === op?.nodeKey);
    return (
      this.allowed("operationCancel") &&
      !!op &&
      !!node &&
      this.matchesIntent(op) &&
      !!capabilities?.[node.root ? "orchestratorHandoff" : "childHandoff"].available
    );
  }
  async cancel(operationID: string) {
    const { scope } = this.state;
    if (!scope || !this.canCancel(operationID)) return;
    await this.send("operationCancel", { operationID }, scope, operationID);
  }
  private async send(
    method: WriteMethod | "operationCancel",
    args: object,
    scope: WindowScope,
    operationID: string,
    kind?: Draft["kind"],
  ) {
    const { generation } = this.state;
    let requestID: string;
    try {
      requestID = this.rpc.id();
    } catch {
      this.patch({ error: "HOST_UNSUPPORTED" });
      return;
    }
    if (!validInput(method, { ...args, ...(scope.sessionID ? { sessionID: scope.sessionID } : {}), requestID })) {
      this.patch({ error: "INVALID_INPUT" });
      return;
    }
    const key = this.scopeKey();
    if (!key || !this.allowed(method)) return;
    // Capture immutable wire values, never infer intent from the response.
    const intent = JSON.parse(JSON.stringify(args)) as WriteIntent;
    const reviewed = this.state.review;
    const applying = method === "presetApply" || (method === "presetSave" && intent.applyNow !== false);
    const evaluation = applying
      ? reviewed?.evaluation
      : method === "rootApplyOnce"
        ? this.state.snapshot?.evaluation
        : undefined;
    const binding = applying
      ? reviewed?.draft.preset.slim
      : this.state.editor?.presets.find((p) => p.name === evaluation?.targetPreset)?.slim;
    const tree = this.state.snapshot?.tree;
    const plan: ReviewedNode[] = [];
    if (evaluation && tree) {
      for (const p of evaluation.plan) {
        const node = tree.nodes.find((n) => n.nodeKey === p.nodeKey);
        if (!node) return;
        plan.push({
          ...p,
          current: p.current && { ...p.current },
          target: p.target && { ...p.target },
          ...captureTarget(tree, intent.expected!.tree, node, p.target),
          isCurrent: node.current,
          isRoot: node.root,
        });
      }
      if (method === "rootApplyOnce") {
        const root = plan.find((p) => p.isRoot);
        if (
          !root ||
          !(root.target || binding) ||
          (evaluation.targetPreset && !binding) ||
          (evaluation.targetModel && dirty(root.target, evaluation.targetModel))
        )
          return;
      }
    }
    const source = this.state.editor?.presets.find((p) => p.name === intent.sourceName);
    const backup = this.state.backups?.entries.find((b) => b.id === intent.backupID);
    if (method === "presetDuplicate" && (!source || this.state.editor?.presets.some((p) => p.name === intent.newName)))
      return;
    if (intent.model) {
      const node = this.state.snapshot?.tree.nodes.find((n) =>
        intent.target?.kind === "node"
          ? n.nodeKey === intent.target.nodeKey
          : intent.target?.kind === "root"
            ? n.root
            : n.current,
      );
      if (!node || !tree) return;
      this.intents.set(
        JSON.stringify([key, operationID]),
        captureTarget(tree, intent.expected!.tree, node, intent.model),
      );
    }
    const fence: Fence = {
      operationID,
      method,
      sent: true,
      intent,
      binding,
      sessionID: scope.sessionID,
      plan,
      duplicate: source && JSON.parse(JSON.stringify({ ...source, slim: intent.newName, name: intent.newName })),
      before: intent.expected,
      backup: backup && { ...backup },
    };
    this.epoch++;
    this.revoke();
    this.fences.set(key, fence);
    this.patch({ pendingWrite: { operationID, method }, error: undefined, mutation: undefined });
    let malformed = false;
    const reply = await this.rpc.call(scope, method, args, requestID).catch((error) => {
      malformed = error instanceof Error && error.message === "INVALID_INPUT";
      return undefined;
    });
    const uncertain = (error: Reason) => {
      fence.sent = false;
      if (this.fence === fence) this.patch({ ...this.fenceState(), error });
      if (this.parent?.fence === fence) this.parent.patch({ ...this.parent.fenceState(), error });
      if (this.projection?.fence === fence) this.projection.patch({ ...this.projection.fenceState(), error });
    };
    if (reply?.ok) {
      fence.receipt = { ...reply.revisions };
      // A route may have changed in flight. Preserve child obligations under the original owner,
      // but never publish them to a different window scope.
      if ("outcomes" in reply.data && !this.recordOutcomes(key, fence, reply.data)) {
        fence.contradictory = true;
        uncertain("READBACK_MISMATCH");
        return;
      }
    }
    if (!this.current(generation) || this.fence !== fence) {
      uncertain("READBACK_MISMATCH");
      return;
    }
    this.epoch++;
    if (!reply || (!reply.ok && ["committed", "uncertain"].includes(reply.error.effect))) {
      if (malformed && (applying || method === "rootApplyOnce")) fence.contradictory = true;
      uncertain(malformed ? "READBACK_MISMATCH" : reply && !reply.ok ? reply.error.code : "TIMEOUT");
      if (!malformed && scope.sessionID && intent.model) await this.reconcile(operationID);
      return;
    }
    if (!reply.ok) {
      this.fences.delete(key);
      this.patch({ pendingWrite: undefined, error: reply.error.code });
      if (reply.error.code === "REVISION_CONFLICT") await this.conflict(kind);
      return;
    }
    const result = reply.data;
    this.patch({ revisions: undefined });
    await this.refresh();
    if (this.current(generation) && this.fence === fence && fence.tracked?.length) {
      if (!(await this.checkTracked(fence, generation))) {
        uncertain("READBACK_MISMATCH");
        return;
      }
    }
    if (
      !this.current(generation) ||
      this.fence !== fence ||
      !this.provesEffect(fence) ||
      ("phase" in result && (!this.matchesIntent(result, key) || !this.settled(result))) ||
      ("state" in result && result.state !== "blocked" && (result.state !== "verified" || !result.sessionID))
    ) {
      uncertain("READBACK_MISMATCH");
      return;
    }
    if ("phase" in result) {
      this.operation(result);
      if (result.phase === "uncertain") {
        uncertain("READBACK_MISMATCH");
        return;
      }
    }
    this.fences.delete(key);
    this.patch({ pendingWrite: undefined, mutation: fence.result });
    if (kind && fence.result?.persistence === "committed") this.discard(kind);
    return result;
  }
  private recordOutcomes(key: string, fence: Fence, result: MutationResult) {
    const pending = new Map<string, { expected: ReviewedNode; op: Operation }>();
    for (const outcome of result.outcomes) {
      const expected = fence.plan?.find((p) => p.nodeKey === outcome.nodeKey);
      const tracking = outcome.result === "pending" || outcome.result === "uncertain";
      if (!expected) return false;
      if (result.reconciliation === "complete" && !["applied", "unchanged"].includes(outcome.result)) return false;
      if (
        (tracking || outcome.result === "applied") &&
        (!expected.eligible || expected.reason !== null || expected.action === "none")
      )
        return false;
      if (!tracking) continue;
      const { operationID } = outcome;
      const id = JSON.stringify([key, operationID]);
      if (!expected.target || !operationID || pending.has(id) || this.intents.has(id)) return false;
      pending.set(id, {
        expected,
        op: {
          operationID,
          nodeKey: expected.nodeKey,
          role: expected.role,
          from: expected.current,
          target: expected.expectedModel,
          phase: "uncertain",
          reason: outcome.reason,
          switchVerified: false,
          executionVerified: false,
          updatedAt: 0,
          canCancel: false,
        },
      });
    }
    if (result.reconciliation === "pending" && !pending.size) return false;
    fence.result = result;
    fence.tracked = [];
    for (const [id, { expected, op }] of pending) {
      this.intents.set(id, expected);
      fence.tracked.push(op);
    }
    if (this.fence === fence && fence.tracked.length)
      this.patch({ operations: [...fence.tracked, ...this.state.operations] });
    return true;
  }
  tracks(operationID: string) {
    return !!this.fence?.tracked?.some((o) => o.operationID === operationID);
  }
  private async checkTracked(f: Fence, generation: number) {
    // Serialize terminal proofs: each status may itself request a new authoritative panel.
    let verified = true;
    for (const child of f.tracked ?? []) {
      if (!this.current(generation) || this.fence !== f) return false;
      const op = await this.read("operationStatus", { operationID: child.operationID });
      if (!op || active(op)) verified = false;
    }
    return verified && this.current(generation) && this.fence === f;
  }
  // This proof is shared by the immediate readback and later read-only recovery.
  // A lost receipt never authorizes a replay or inferring success from a new revision alone.
  private provesEffect(f: Fence) {
    const { summary, editor, revisions, snapshot } = this.state;
    const { intent, receipt, result, method, binding } = f;
    if (!intent || !revisions || f.contradictory || (receipt && !matchesReceipt(method, revisions, receipt)))
      return false;
    if (f.sessionID && (!snapshot?.tree.complete || summary?.currentSessionID !== f.sessionID)) return false;
    if (method === "rootApplyOnce" && receipt && receipt.tree !== revisions.tree && revisions.tree === f.before?.tree)
      return false;
    if (f.backup?.target === "dual" && !(receipt?.trophilot && receipt.slim)) return false;
    if (intent.enabled !== undefined && intent.enabled !== summary?.auto) return false;
    if (intent.policy !== undefined && intent.policy !== summary?.sessionPolicy) return false;
    if (intent.preset && !editor?.presets.some((p) => !dirty(p, intent.preset))) return false;
    if (
      method === "presetDelete" &&
      (!editor ||
        editor.presets.some((p) => p.name === intent.name) ||
        (!receipt &&
          !(
            (revisions.trophilot && revisions.trophilot !== f.before?.trophilot) ||
            (revisions.slim && revisions.slim !== f.before?.slim)
          )))
    )
      return false;
    const duplicate = f.duplicate;
    if (
      duplicate &&
      !editor?.presets.some(
        (p) => p.name === duplicate.name && p.slim === duplicate.slim && !dirty(p.roles, duplicate.roles),
      )
    )
      return false;
    if (
      intent.value &&
      dirty(
        intent.value,
        method === "rulesSave" ? editor?.team : method === "settingsSave" ? editor?.settings : editor?.orchestrator,
      )
    )
      return false;
    const bound = (node?: TreeNode) => node?.binding.status === "bound" && node.binding.presetName === binding;
    if (binding && result?.reconciliation !== "blocked" && !bound(summary?.root)) return false;
    for (const expected of f.plan ?? []) {
      const outcome = result?.outcomes.find((o) => o.nodeKey === expected.nodeKey);
      if (outcome?.result === "unchanged" && !expected.eligible && expected.action === "none") {
        const node = this.identity(expected);
        if (!node || dirty(node.model, expected.current)) return false;
        continue;
      }
      if (outcome?.result === "uncertain" || outcome?.result === "pending") {
        const op = this.state.operations.find((o) => o.operationID === outcome.operationID);
        if (!op || active(op) || !this.matchesIntent(op) || !this.settled(op)) return false;
        if (op.phase === "cancelled" || op.phase === "blocked") continue;
      }
      if (expected.isRoot) {
        if (outcome?.result === "blocked" || outcome?.result === "failed" || result?.reconciliation === "blocked")
          continue;
        const root = this.identity(expected);
        if (!root || (expected.target && !this.destination(expected)) || (!expected.target && !bound(root)))
          return false;
        continue;
      }
      if (
        outcome?.result === "applied" ||
        outcome?.result === "unchanged" ||
        outcome?.result === "pending" ||
        outcome?.result === "uncertain" ||
        (!outcome && binding && expected.target && (!result || result.reconciliation === "complete"))
      ) {
        const node = this.destination(expected);
        if (!node || (binding && !bound(node))) return false;
      }
    }
    return true;
  }
  async reconcile(operationID: string) {
    const f = this.fence;
    if (f?.sent || !this.state.scope?.sessionID || (f && f.operationID !== operationID && !this.tracks(operationID)))
      return;
    const { generation } = this.state;
    if (f && !["operationCancel", "handoffStart", "quickHandoff"].includes(f.method)) {
      if (
        ![
          "sessionPolicySet",
          "rootAuto",
          "presetSave",
          "presetApply",
          "rootApplyOnce",
          "presetDuplicate",
          "presetDelete",
          "rulesSave",
          "orchestratorSave",
          "settingsSave",
        ].includes(f.method)
      )
        return;
      if (f.contradictory || f.sessionID !== this.state.scope.sessionID) return;
      const panel = await this.read("panelSnapshot", {});
      if (
        !panel ||
        !this.current(generation) ||
        f !== this.fence ||
        !(await this.checkTracked(f, generation)) ||
        !this.provesEffect(f)
      )
        return;
      this.fences.delete(this.scopeKey());
      this.patch({ ...this.fenceState(), error: undefined, mutation: f.result });
      const kind = kinds[f.method as WriteMethod];
      if (kind) {
        const draft = this.state.drafts[kind];
        if (
          draft &&
          draft.kind !== "presets" &&
          !dirty(draft.kind === "preset" ? draft.preset : draft.value, f.intent?.preset ?? f.intent?.value)
        )
          this.discard(kind);
      }
      return;
    }
    if (f) f.contradictory = false;
    const op =
      (await this.read("operationReconcile", { operationID })) ??
      (this.current(generation) && !this.fence?.contradictory && this.state.uncertain === operationID
        ? await this.read("operationStatus", { operationID })
        : undefined);
    if (
      !this.current(generation) ||
      !op ||
      !f ||
      this.fence !== f ||
      f.contradictory ||
      this.state.uncertain !== operationID ||
      active(op) ||
      !this.settled(op)
    )
      return;
    this.fences.delete(this.scopeKey());
    this.patch({ ...this.fenceState(), error: op.reason ?? undefined });
    if (op.phase === "blocked" || op.phase === "cancelled") await this.refresh();
  }
}
