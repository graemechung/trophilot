import type { CatalogModel, Draft, EditorDocument, Evaluation, ModelRef, NodePlan, Phase6RpcMethods, PresetDefinition, Reason, Tree, TreeNode } from "./phase6-contract";
import { catalogIndex } from "./catalog";
import { selectRule } from "./orchestrator";
import { decidePreset, needsQuota, type Policy } from "./presets";
import { buildTeamFacts, teamNeedsQuota } from "./team";
import type { QuotaSnapshotSuccess } from "./quota";
import { loadedPreset, type SlimPresetState } from "./slim";

// A destination mapping can supply a target, never launch evidence.
export function childTarget(node: TreeNode, preset: PresetDefinition) {
  return node.roleProven && node.role && Object.hasOwn(preset.roles, node.role)
    ? preset.roles[node.role].models[0] : null;
}

function sameMapping(saved: PresetDefinition, proposed: PresetDefinition) {
  const roles = Object.keys(saved.roles);
  return roles.length === Object.keys(proposed.roles).length && roles.every(role => {
    const before = saved.roles[role].models;
    const after = proposed.roles[role]?.models;
    return before.length === after?.length && before.every((m,i) =>
      m.providerID === after[i].providerID && m.id === after[i].id && m.variant === after[i].variant);
  });
}

type Preview = Omit<Phase6RpcMethods["dryRun"]["input"], "sessionID" | "requestID">;

export function requiresQuota(policy?: Policy, draft?: Draft, editor?: EditorDocument): boolean {
  if (draft?.kind === "preset") return false;
  const rules = draft?.kind === "rules" || draft?.kind === "orchestrator" ? draft.value :
    editor?.team ?? editor?.orchestrator ?? (policy?.version === 3 ? policy : null);
  if (rules) return (!("enabled" in rules) || rules.enabled) && teamNeedsQuota(rules);
  return policy?.version === 2 && needsQuota(policy);
}

function effectiveModels(draft: Draft | undefined, preset: PresetDefinition | undefined, target: ModelRef | null): ModelRef[] {
  if (draft?.kind === "orchestrator") {
    const { rules, fallback } = draft.value;
    const models = rules.flatMap(rule => rule.then.type === "select" ? [rule.then.model] : []);
    return fallback ? [...models, fallback] : models;
  }
  if (target) return [target];
  const presets = draft?.kind === "presets" ? draft.presets : preset ? [preset] : [];
  return presets.flatMap(preset => Object.values(preset.roles).flatMap(role => role.models));
}

export function modelHold(models: ModelRef[], catalog?: CatalogModel[]): Reason | null {
  if (!models.length) return "INVALID_INPUT";
  const index = catalogIndex(catalog ?? []);
  if (!index) return "CATALOG_CHANGED";
  for (const ref of models) {
    const row = index.get(`${ref.providerID}/${ref.id}`);
    if (!row?.enabled) return "MODEL_UNAVAILABLE";
    if (ref.variant && !row.variants.includes(ref.variant)) return "VARIANT_UNSUPPORTED";
  }
  return null;
}

/** Policy authorization is advisory, distinct from host capabilities or a write receipt.
 * A client trigger (including "created") is never proof of a pre-execution boundary. */
export function dryRun(editor: EditorDocument, tree: Tree, input: Preview, at: number,
  policy?: Policy, quota?: QuotaSnapshotSuccess, verifiedNew = false, binding?: SlimPresetState,
  catalog?: CatalogModel[], locked?: ReadonlySet<string>, reloadBlocked?: (preset: PresetDefinition) => boolean): Evaluation {
  const { draft, draftID, trigger = "manual", target } = input;
  const settings = draft?.kind === "settings" ? draft.value : editor.settings;
  const facts = buildTeamFacts(settings, quota, at, { normalTask: "unknown" });
  const presets = draft?.kind === "presets" ? draft.presets :
    draft?.kind === "preset" ? [draft.preset] : editor.presets;
  const rules = draft?.kind === "orchestrator" || draft?.kind === "rules" ? draft.value : editor.team ?? editor.orchestrator;
  const decision = rules ? selectRule(rules, facts) : null;
  const legacy = !rules && policy?.version === 2 ? decidePreset({ ...policy, maxAgeMs: settings.maxAgeMs }, at, quota) : null;
  const manual = draft?.kind === "preset";
  const targetPreset = manual ? draft.preset.name : decision?.targetPreset ?? legacy?.preset ?? null;
  const targetModel = manual ? null : decision?.targetModel ?? null;
  const preset = presets.find(p => p.name === targetPreset);
  const mode = decision?.mode ?? settings.orchestratorMode;
  const key = target?.kind === "current" ? tree.currentKey : target?.kind === "node" ? target.nodeKey :
    target?.kind === "root" ? tree.rootKey : null;
  const nodes = tree.nodes.filter(node => key ? key === node.nodeKey : !targetModel || node.root);
  const root = tree.nodes.find(n => n.root);
  const bound = preset && root?.binding.status === "bound" && root.binding.presetName === preset.slim;
  // A draft is not what Slim should already be running. Require proof of
  // the saved mapping before treating a same-name edit as a new bind.
  const saved = editor.presets.find(p => p.slim === preset?.slim);
  const baseline = saved && saved.slim === preset?.slim ? saved : preset;
  const evidence = binding?.sessionID === tree.rootSessionID && binding;
  const source = evidence && editor.presets.find(p => p.slim === evidence.presetName);
  const mismatch = bound && baseline && (!evidence || !loadedPreset(evidence, baseline));
  const hold: Reason | null = !nodes.length ? "TREE_CHANGED" : !tree.complete ? "TREE_INCOMPLETE" :
    !quota?.ok && requiresQuota(policy, draft, editor) ? "QUOTA_UNAVAILABLE" :
    !manual && decision?.reason ? decision.reason : !manual && legacy && !legacy.preset ? "QUOTA_UNAVAILABLE" :
    !preset && !targetModel ? "NO_TARGET" : modelHold(effectiveModels(draft, preset, targetModel), catalog) ??
      (baseline && reloadBlocked?.(baseline) ? "SLIM_RELOAD_UNCONFIRMED" : mismatch ? "EVIDENCE_MISMATCH" : null);
  const plan = nodes.map((node): NodePlan => {
    const { nodeKey, role, activity, model: current } = node;
    const model = targetModel ?? (!node.root && role ? preset?.roles[role]?.models[0] : null) ?? null;
    const entry = (action: NodePlan["action"], reason: Reason | null): NodePlan => ({
      nodeKey, role, activity, action, current, target: model, preset: targetPreset, eligible: !reason, reason,
    });
    if (locked?.has(tree.rootKey) || locked?.has(nodeKey)) return entry("none", "SESSION_LOCKED");
    if (hold) return entry("none", hold);
    if (node.root && preset) {
      if (node.binding.status === "unavailable") return entry("none", "SLIM_UNAVAILABLE");
      if (bound && baseline && sameMapping(baseline, preset)) return entry("none", "UNCHANGED");
      return entry("bind", null);
    }
    if (!node.root && (!node.roleProven || !role || !source || !evidence ||
        !loadedPreset(evidence, source, { requiredRoles: [role] }) || (preset && !childTarget(node, preset))))
      return entry("none", "ROLE_UNPROVEN");
    if (!model) return entry("none", "NO_TARGET");
    if (current?.id === model.id && current.providerID === model.providerID && current.variant === model.variant)
      return entry("none", "UNCHANGED");
    if (verifiedNew && node.root) return entry("switch-idle", null);
    if (activity === "unknown") return entry("none", "ACTIVITY_UNKNOWN");
    // Explicit preset reconciliation migrates existing children regardless
    // of the automatic orchestrator's mode.
    if (activity === "idle" && (preset || mode !== "new-only")) return entry("switch-idle", null);
    if (activity === "busy" && (preset || mode === "active-handoff")) return entry("handoff", null);
    return entry("none", "MODE_EXCLUDED");
  });
  const wouldChange = plan.some(p => p.eligible);
  return {
    ...(draftID ? { draftID } : {}), trigger, at, winner: manual ? null : decision?.winner ?? null,
    authorized: !hold && wouldChange, reason: hold ?? (wouldChange ? null : plan[0]?.reason ?? "NO_TARGET"),
    targetPreset, targetModel, wouldChange,
    affectedRunningChildren: plan.filter(p => p.eligible && p.nodeKey !== tree.rootKey && p.activity === "busy").length,
    trace: manual ? [] : decision?.trace ?? [], plan,
  };
}
