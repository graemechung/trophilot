import type { Plugin } from "@opencode/plugin";
import type {
  BackupSnapshot, Capabilities, EditorDocument, Evaluation, Gate, LaunchOptions,
  PanelSnapshot, RoutingEvent, Summary, Tree,
} from "./phase6-contract";
import type { Policy } from "./presets";
import { buildTeamFacts } from "./team";
import { quotaSources } from "./quota-sources";
import type { QuotaSnapshotSuccess } from "./quota";

export function capabilities(ctx: Pick<Plugin.Context, "session" | "model" | "provider">): Capabilities {
  const off: Gate = { available: false, reason: "HOST_UNSUPPORTED" };
  const boundary: Gate = { available: false, reason: "BOUNDARY_UNSUPPORTED" };
  return {
    treeRead: typeof ctx.session?.get === "function" && typeof ctx.session?.list === "function" ? { available: true } : off,
    catalogRead: typeof ctx.model?.list === "function" && typeof ctx.provider?.list === "function" ? { available: true } : off,
    configurationWrite: off, presetBind: off, idleSwitch: off, stepHandoff: boundary,
    childHandoff: boundary, orchestratorHandoff: boundary, automaticRouting: off,
    globalSettingsWrite: off, backups: off, launcher: off,
  };
}

export function editorRead(policy: Policy, at: number, quota?: QuotaSnapshotSuccess): EditorDocument {
  const settings: EditorDocument["settings"] = {
    autoDefault: policy.auto, orchestratorMode: "new-only", handoffCompression: false,
    handoffTimeoutMs: 30000, maxAgeMs: policy.maxAgeMs, timeZone: policy.version === 3 ? policy.timeZone : "UTC",
    refreshIntervalMs: 15000, historyEnabled: true, indicatorEnabled: true,
  };
  return {
    diskVersion: policy.version, migrationRequired: true, settings, orchestrator: null,
    team: policy.version === 3 ? { rules: policy.rules, fallback: policy.fallback } : null,
    presets: Object.entries(policy.presets).map(([name, preset]) => ({
      name, slim: preset.slim,
      roles: Object.fromEntries(Object.entries(preset.roles).map(([role, { model, variant }]) => {
        const [providerID, id] = model.split("/");
        return [role, { models: [{ providerID, id, variant }] }];
      })),
    })),
    quotaSources: quotaSources(buildTeamFacts(settings, quota, at, { normalTask: "unknown" })),
  };
}

export function backupSnapshot(): BackupSnapshot { return { entries: [] }; }
export function launchOptions(editor: EditorDocument | null): LaunchOptions {
  return { presets: editor?.presets.map(({ name, slim }) => ({ name, slim })) ?? [], canCreate: false, reason: "HOST_UNSUPPORTED" };
}

export interface PanelState {
  tree: Tree; auto: boolean; editor: EditorDocument | null; evaluation: Evaluation | null;
  capabilities: Capabilities; quotaRequired: boolean;
}
export function indicator({ tree, auto, editor, evaluation, capabilities, quotaRequired }: PanelState): Summary {
  const { rootSessionID, currentSessionID, rootKey, nodes } = tree;
  const children = nodes.filter(n => !n.root);
  const sources = editor?.quotaSources ?? [];
  return {
    rootSessionID, currentSessionID, rootKey, auto, capabilities, sessionPolicy: "inherit",
    current: nodes.find(n => n.current)!, root: nodes.find(n => n.root)!,
    orchestratorMode: editor?.orchestrator?.mode ?? null, targetPreset: evaluation?.targetPreset ?? null,
    targetModel: evaluation?.targetModel ?? null, hold: !editor ? "CONFIG_UNAVAILABLE" : evaluation?.reason ?? null,
    health: {
      configuration: editor ? "valid" : "unknown", rules: !evaluation ? "unknown" :
        evaluation.authorized || evaluation.reason === "UNCHANGED" ? "ready" : "held",
      quota: !quotaRequired ? "not-required" : sources.some(s => s.state === "stale") ? "stale" :
        sources.some(s => s.state === "ready") ? "fresh" : "unavailable",
      syncState: "unknown",
    },
    activeChildren: !tree.complete || children.some(n => n.activity === "unknown") ? null :
      children.filter(n => n.activity !== "idle").length,
    pending: 0, quickHandoff: { eligible: false, target: null, reason: "BOUNDARY_UNSUPPORTED" },
  };
}
export function panelSnapshot(state: PanelState, recent: RoutingEvent[]): PanelSnapshot {
  return { summary: indicator(state), tree: state.tree, editor: state.editor, evaluation: state.evaluation,
    activeOperations: [], recent };
}
