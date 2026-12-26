import type {
  BackupSnapshot,
  Capabilities,
  Catalog,
  Draft,
  EditorDocument,
  Evaluation,
  HistoryPage,
  LaunchOptions,
  MethodName,
  ModelRef,
  MutationResult,
  Operation,
  PanelSnapshot,
  PresetDefinition,
  Reason,
  Revisions,
  Summary,
  Tree,
  TurnEvent,
} from "./model.ts";
import type { WindowScope } from "./scope.ts";

export type Page = "presets" | "rules" | "settings";
export type Prefs = {
  placement: "header" | "composer" | "titlebar" | "hidden";
  language: "auto" | "en" | "zh-Hans";
  refreshIntervalMs?: number;
};
export function refreshInterval(ms?: number) {
  return typeof ms === "number" && Number.isFinite(ms) ? Math.max(5_000, Math.min(300_000, Math.round(ms))) : 15_000;
}
export type Drafts = { [K in Draft["kind"]]?: Extract<Draft, { kind: K }> };
export interface Review {
  draft: Extract<Draft, { kind: "preset" }>;
  action: "save" | "only" | "apply";
  expected: Revisions;
  fingerprint: string;
  evaluation?: Evaluation;
}
export interface Picker {
  search: Editor;
  model?: ModelRef;
  choose: (model: ModelRef) => void;
}
export interface WindowState {
  scope?: WindowScope;
  generation: number;
  page: Page;
  rulesTab: "team" | "orchestrator";
  focusedRuleID?: string | null;
  summary?: Summary;
  snapshot?: PanelSnapshot;
  catalog?: Catalog;
  backups?: BackupSnapshot;
  history?: HistoryPage;
  turnEvents: TurnEvent[];
  launchOptions?: LaunchOptions;
  drafts: Drafts;
  evaluation?: Evaluation;
  evaluationKind?: "team" | "orchestrator" | "preset";
  operations: Operation[];
  pendingWrite?: { method: MethodName; operationID: string };
  uiPrefs: Prefs;
  activeDialog?: string;
  conflictState?: Draft["kind"];
  revisions?: Revisions;
  capabilities?: Capabilities;
  editor?: EditorDocument;
  tree?: Tree;
  error?: Reason;
  uncertain?: string;
  uncertainMethod?: MethodName;
  selected?: string;
  presetBase?: PresetDefinition;
  bases: Partial<Record<Draft["kind"], Revisions>>;
  picker?: Picker;
  review?: Review;
  mutation?: MutationResult;
  visible: boolean;
}
function initial(generation: number, scope?: WindowScope): WindowState {
  return {
    scope,
    generation,
    page: "presets",
    rulesTab: "team",
    turnEvents: [],
    drafts: {},
    operations: [],
    bases: {},
    visible: true,
    uiPrefs: { placement: "header", language: "auto", refreshIntervalMs: refreshInterval() },
  };
}
type DraftBundle = Pick<WindowState, "drafts" | "bases" | "presetBase" | "conflictState" | "selected">;
export const workspaceKey = (s: WindowScope) => JSON.stringify([s.server, s.directory]);
export const ownerKey = (s: WindowScope, root?: string) =>
  s.sessionID ? `session:${workspaceKey(s)}:${root ?? s.sessionID}` : `global:${workspaceKey(s)}`;
export class WindowStore {
  private bundles: Map<string, DraftBundle>;
  private parent?: WindowStore;
  constructor(parent?: WindowStore) {
    this.parent = parent;
    this.bundles = parent?.bundles ?? new Map();
  }
  private roots = new Map<string, string>();
  private owner?: string;
  dirtyWorkspace(s: WindowScope) {
    const workspace = workspaceKey(s);
    return [...this.bundles.keys()].some((k) => k === `global:${workspace}` || k.startsWith(`session:${workspace}:`));
  }
  private value = initial(0);
  private listeners = new Set<() => void>();
  get state(): Readonly<WindowState> {
    return this.value;
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  route(scope?: WindowScope) {
    const { generation, uiPrefs, visible } = this.value;
    this.owner = scope && ownerKey(scope, this.roots.get(ownerKey(scope)));
    this.value = {
      ...initial(generation + 1, scope),
      uiPrefs,
      visible,
      ...(this.owner && this.bundles.get(this.owner)),
    };
    this.notify();
  }
  update(generation: number, patch: Partial<Omit<WindowState, "generation" | "scope">>) {
    if (generation !== this.value.generation) return;
    const scope = this.value.scope;
    if (scope?.sessionID && patch.snapshot) {
      const root = patch.snapshot.tree.rootSessionID;
      this.roots.set(ownerKey(scope), root);
      const key = ownerKey(scope, root);
      if (key !== this.owner) {
        this.owner = key;
        this.value = {
          ...this.value,
          drafts: {},
          bases: {},
          presetBase: undefined,
          conflictState: undefined,
          selected: undefined,
          ...this.bundles.get(key),
        };
      }
    }
    this.value = { ...this.value, ...patch };
    if (this.owner && (patch.drafts || "conflictState" in patch)) {
      const { drafts, bases, presetBase, conflictState, selected } = this.value;
      if (Object.keys(drafts).length)
        this.bundles.set(this.owner, { drafts, bases, presetBase, conflictState, selected });
      else this.bundles.delete(this.owner);
    }
    if (patch.uiPrefs)
      this.value.uiPrefs = { ...patch.uiPrefs, refreshIntervalMs: refreshInterval(patch.uiPrefs.refreshIntervalMs) };
    if (!this.value.evaluation) this.value.evaluationKind = undefined;
    this.notify();
  }
  private notify() {
    for (const fn of this.listeners) fn();
  }
  dispose() {
    this.listeners.clear();
    if (!this.parent) this.bundles.clear();
    this.roots.clear();
    this.route();
  }
}
