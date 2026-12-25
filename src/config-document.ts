import { applyEdits, modify, parse, visit } from "jsonc-parser";
import { z } from "zod";
import { ReadFailure } from "./catalog";
import { EditorDocument, GlobalSettings, OrchestratorConfig, RuleSet, type Phase6RpcMethods } from "./phase6-contract";
import { editorRead } from "./panel";
import { parsePolicy, teamConfigSchema } from "./presets";

export function jsonDocument(text: string) {
  const stack: Set<string>[] = [];
  const reject = () => { throw new ReadFailure("CONFIG_INVALID"); };
  visit(text, {
    onObjectBegin() { if (stack.length >= 32) reject(); stack.push(new Set()); },
    onObjectEnd() { stack.pop(); },
    onArrayBegin() { if (stack.length >= 32) reject(); stack.push(new Set()); },
    onArrayEnd() { stack.pop(); },
    onObjectProperty(key) {
      const keys = stack.at(-1)!;
      if (keys.has(key) || ["__proto__", "constructor", "prototype"].includes(key)) reject();
      keys.add(key);
    },
    onError: reject,
  }, { allowTrailingComma: true });
  const data = parse(text, [], { allowTrailingComma: true });
  if (!data || typeof data !== "object" || Array.isArray(data)) reject();
  return data;
}

export function edit(text: string, path: (string | number)[], value: unknown) {
  return applyEdits(text, modify(text, path, value, {
    formattingOptions: { tabSize: 2, insertSpaces: true, eol: text.includes("\r\n") ? "\r\n" : "\n" },
  }));
}

// Edit just changed leaves in v4. Replacing an entire collection would also
// discard comments in every unchanged preset or rule.
function update(text: string, path: (string | number)[], before: unknown, after: unknown): string {
  if (JSON.stringify(before) === JSON.stringify(after)) return text;
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let i = before.length - 1; i >= after.length; i--) text = edit(text, [...path,i], undefined);
    for (let i = 0; i < after.length; i++)
      text = update(text, [...path,i], before[i], after[i]);
    return text;
  }
  if (before && after && typeof before === "object" && typeof after === "object" &&
      !Array.isArray(before) && !Array.isArray(after)) {
    const previous = before as Record<string, unknown>, next = after as Record<string, unknown>;
    for (const key of new Set([...Object.keys(previous), ...Object.keys(next)]))
      text = update(text, [...path,key], previous[key], next[key]);
    return text;
  }
  return edit(text, path, after);
}

const v4 = z.strictObject({
  version: z.literal(4), settings: GlobalSettings, presets: EditorDocument.shape.presets,
  team: RuleSet.nullable(), orchestrator: OrchestratorConfig.nullable(),
});

function validate(doc: EditorDocument) {
  const names = new Set(doc.presets.map(p => p.name));
  if (names.size !== doc.presets.length || new Set(doc.presets.map(p => p.slim)).size !== names.size)
    throw new ReadFailure("CONFIG_INVALID");
  if (doc.team) {
    for (const action of [doc.team.fallback, ...doc.team.rules.map(r => r.then)]) {
      if (action.type === "select" && !names.has(action.preset)) throw new ReadFailure("PRESET_IN_USE");
    }
  }
  return doc;
}

export function readDocument(text: string): EditorDocument {
  const data = jsonDocument(text);
  if (data.version !== 4) {
    const policy = parsePolicy(text);
    if (!policy) throw new ReadFailure("CONFIG_INVALID");
    return { ...editorRead(policy, 0), migrationRequired: policy.version === 2 };
  }
  const result = v4.safeParse(data);
  if (!result.success) throw new ReadFailure("CONFIG_INVALID");
  const { version, ...doc } = result.data;
  return validate({ ...doc, diskVersion: version, migrationRequired: false, quotaSources: [] });
}

/** Project only representable legacy team policies, never invent missing roles. */
export function legacyProjection(text: string) {
  const doc = readDocument(text);
  if (doc.diskVersion !== 4) return parsePolicy(text);
  if (!doc.team) return;
  const presets = Object.fromEntries(doc.presets.filter(p => ["default","opencode-go","zhipu"].includes(p.name))
    .map(p => [p.name, { slim: p.slim, roles: Object.fromEntries(["deep","designer","fixer"].map(role => {
      const first = p.roles[role]?.models[0];
      return [role, first && { model: `${first.providerID}/${first.id}`, variant: first.variant }];
    })) }]));
  return teamConfigSchema.safeParse({ version: 3, ...doc.team, presets, timeZone: doc.settings.timeZone,
    auto: doc.settings.autoDefault, maxAgeMs: doc.settings.maxAgeMs }).data;
}

type EditName = "presetSave" | "presetDelete" | "presetDuplicate" | "rulesSave" | "orchestratorSave" | "settingsSave";
export type Change = { [K in EditName]: { method: K; input: Phase6RpcMethods[K]["input"] } }[EditName];

export function editDocument(text: string, change: Change, hydrated?: EditorDocument) {
  const doc = readDocument(text);
  if (doc.diskVersion === 2) throw new ReadFailure("MIGRATION_REQUIRED");
  const { method, input } = change;
  const find = (name: string) => doc.presets.find(p => p.name === name);
  if (method === "presetSave") {
    const old = find(input.previousName ?? input.preset.name);
    if (input.previousName && !old) throw new ReadFailure("NO_TARGET");
    if (old) doc.presets.splice(doc.presets.indexOf(old), 1, input.preset);
    else doc.presets.push(input.preset);
  } else if (method === "presetDelete") {
    if (!find(input.name)) throw new ReadFailure("NO_TARGET");
    doc.presets = doc.presets.filter(p => p.name !== input.name);
  } else if (method === "presetDuplicate") {
    const source = (hydrated ?? doc).presets.find(p => p.name === input.sourceName);
    if (!source) throw new ReadFailure("NO_TARGET");
    doc.presets.push({ ...source, name: input.newName, slim: input.newName, referencedByRules: [] });
  } else if (method === "rulesSave") doc.team = input.value;
  else if (method === "settingsSave") doc.settings = input.value;
  else doc.orchestrator = input.value;
  validate(doc);
  if (doc.diskVersion === 3) {
    for (const key of ["rules", "fallback", "maxAgeMs", "timeZone", "auto"]) text = edit(text, [key], undefined);
    text = edit(text, ["version"], 4);
  }
  for (const key of ["presets", "team", "settings", "orchestrator"] as const) {
    text = update(text, [key], jsonDocument(text)[key], doc[key]);
  }
  return { text, doc: readDocument(text) };
}
