import type { MethodName, PresetDefinition, Revisions } from "./model.ts";
// Receipts describe only the resources the specific handler actually read.
export function matchesReceipt(method: MethodName, fresh: Revisions | undefined, receipt: Revisions) {
  // Backend generation is a hash prefix, not the GUI route counter.
  if (!fresh) return false;
  switch (method) {
    case "rootAuto":
    case "sessionPolicySet":
      return !!receipt.tree && fresh.tree === receipt.tree;
    case "presetSave":
    case "presetDuplicate":
    case "presetDelete":
    case "rulesSave":
    case "orchestratorSave":
    case "settingsSave":
    case "backupRestore":
      return fresh.trophilot === receipt.trophilot && fresh.slim === receipt.slim;
    default:
      return true;
  }
}
export function sameRevision(a?: Revisions, b?: Revisions) {
  return (
    !!a &&
    !!b &&
    a.generation === b.generation &&
    a.slim === b.slim &&
    a.trophilot === b.trophilot &&
    a.catalog === b.catalog &&
    a.tree === b.tree
  );
}
export function dirty(a: unknown, b: unknown): boolean {
  if (a === b) return false;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return true;
  return (
    Object.keys(a).length !== Object.keys(b).length ||
    Object.entries(a).some(
      ([k, v]) => !Object.prototype.hasOwnProperty.call(b, k) || dirty(v, (b as Record<string, unknown>)[k]),
    )
  );
}
export function roleDiff(a: PresetDefinition, b: PresetDefinition) {
  return [...new Set([...Object.keys(a.roles), ...Object.keys(b.roles)])].filter((k) => dirty(a.roles[k], b.roles[k]));
}
// Three-way merge. Model chains are ordered and merge only as a unit.
export function rebase(
  base: PresetDefinition,
  saved: PresetDefinition,
  draft: PresetDefinition,
): PresetDefinition | undefined {
  const result = { ...saved, roles: { ...saved.roles } };
  for (const key of ["name", "slim"] as const) {
    if (base[key] === draft[key]) continue;
    if (base[key] !== saved[key] && draft[key] !== saved[key]) return;
    result[key] = draft[key];
  }
  for (const key of roleDiff(base, draft)) {
    if (
      saved.roles[key]?.readonly ||
      (dirty(base.roles[key], saved.roles[key]) && dirty(draft.roles[key], saved.roles[key]))
    )
      return;
    if (draft.roles[key]) result.roles[key] = draft.roles[key];
    else delete result.roles[key];
  }
  return result;
}
