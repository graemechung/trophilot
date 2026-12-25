import * as fs from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { ReadFailure, revision } from "./catalog";
import { edit, jsonDocument } from "./config-document";
import { ID, PresetDefinition, type EditorDocument } from "./phase6-contract";
import { markHydrated } from "./slim";

const unsafe = (): never => { throw new ReadFailure("UNSAFE_TARGET"); };
export function trustedDirectory(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || fs.realpathSync(path) !== path) unsafe();
  for (let p = path; ; p = dirname(p)) {
    const s = fs.lstatSync(p);
    const stickyRoot = s.uid === 0 && (s.mode & 0o1000) && p !== path;
    if (!s.isDirectory() || (s.uid !== process.getuid?.() && (p === path || s.uid !== 0)) ||
        ((s.mode & 0o022) && !stickyRoot)) unsafe();
    if (p === dirname(p)) return;
  }
}

export function inspectFile(path: string, roots?: string[], max = 524288) {
  try {
    trustedDirectory(dirname(path));
    const link = fs.lstatSync(path);
    let target = path;
    let pointer: string | undefined;
    if (link.isSymbolicLink()) {
      if (!roots || link.uid !== process.getuid?.()) return unsafe();
      pointer = fs.readlinkSync(path);
      target = fs.realpathSync(path);
      if (!roots.some(root => {
        const tail = relative(root, target);
        return isAbsolute(root) && tail && tail !== ".." && !tail.startsWith("../") && !isAbsolute(tail);
      })) return unsafe();
      trustedDirectory(dirname(target));
    }
    const before = fs.lstatSync(target);
    if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 ||
        before.mode & (roots ? 0o002 : 0o022) || before.size < 1 || before.size > max) return unsafe();
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const data = Buffer.alloc(before.size + 1);
      if (fs.readSync(fd, data, 0, data.length, 0) !== before.size) return unsafe();
      const after = fs.fstatSync(fd);
      if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeMs !== after.ctimeMs ||
          after.size !== before.size || fs.realpathSync(path) !== target) return unsafe();
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, before.size));
      const identity = revision([target, pointer, link.ino, link.dev, link.ctimeMs, after.ino, after.dev,
        after.mtimeMs, after.ctimeMs, after.mode, text]);
      return { path, target, pointer, dev: after.dev, ino: after.ino, mode: after.mode & 0o777, text, revision: identity };
    } finally { fs.closeSync(fd); }
  } catch { return unsafe(); }
}
export type CheckedFile = ReturnType<typeof inspectFile>;
const invalid = (): never => { throw new ReadFailure("CONFIG_INVALID"); };
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseMapping(role: unknown) {
  if (!object(role) || "models" in role) return invalid();
  const chain = Array.isArray(role.model) ? role.model : [{ id: role.model, variant: role.variant }];
  const models = chain.map(entry => {
    if (!object(entry) || typeof entry.id !== "string") return invalid();
    const split = entry.id.indexOf("/");
    if (split < 1 || (entry.variant !== undefined && typeof entry.variant !== "string")) return invalid();
    return { providerID: entry.id.slice(0, split), id: entry.id.slice(split + 1),
      ...(entry.variant !== undefined ? { variant: entry.variant } : {}) };
  });
  return { models, ...(role.readonly === true ? { readonly: true } : {}) };
}

type Roles = PresetDefinition["roles"];
export function resolveSlimPresets(text: string) {
  const { presets = {} } = jsonDocument(text);
  if (!object(presets)) return invalid();
  const resolved = new Map<string, Roles>();
  const visiting = new Set<string>();
  function visit(name: string): Roles {
    const known = resolved.get(name);
    if (known) return known;
    if (visiting.has(name) || visiting.size >= 64 || !ID.safeParse(name).success ||
        !Object.hasOwn(presets, name)) return invalid();
    visiting.add(name);
    const preset = presets[name];
    if (!object(preset)) return invalid();
    const agents = "extends" in preset ? preset.agents : preset;
    if (!object(agents) || ("extends" in preset && typeof preset.extends !== "string")) return invalid();
    const roles = typeof preset.extends === "string" ? { ...visit(preset.extends) } : {};
    for (const [role, value] of Object.entries(agents)) {
      if (!ID.safeParse(role).success) return invalid();
      roles[role] = parseMapping(value);
    }
    const result = PresetDefinition.safeParse({ name, slim: name, roles });
    if (!result.success) return invalid();
    visiting.delete(name);
    resolved.set(name, result.data.roles);
    return result.data.roles;
  }
  for (const name of Object.keys(presets)) visit(name);
  return resolved;
}

export function readSlimConfig(path: string, roots = [homedir()]) {
  const file = inspectFile(path, roots);
  return { ...file, presets: resolveSlimPresets(file.text) };
}

export function readSlimPresets(path: string, roots = [homedir()]) {
  return readSlimConfig(path, roots).presets;
}

export function hydrateEditor(doc: EditorDocument, presets: Map<string, Roles>) {
  for (const preset of doc.presets) {
    const resolved = presets.get(preset.slim);
    if (!resolved) continue;
    const roles = { ...resolved };
    for (const [role, proof] of Object.entries(preset.roles)) {
      const mapping = resolved[role];
      const expected = proof.models[0], actual = mapping?.models[0];
      if (!actual || actual.providerID !== expected.providerID || actual.id !== expected.id ||
          actual.variant !== expected.variant) throw new ReadFailure("EVIDENCE_MISMATCH");
      roles[role] = { ...proof, ...mapping };
    }
    markHydrated(preset);
    preset.roles = roles;
  }
  return doc;
}

export function editSlim(text: string, old?: PresetDefinition, next?: PresetDefinition) {
  const presets = jsonDocument(text).presets ?? {};
  if (next && next.slim !== old?.slim && Object.hasOwn(presets, next.slim)) throw new ReadFailure("REVISION_CONFLICT");
  const current = old && presets[old.slim];
  if (current && (typeof current !== "object" || Array.isArray(current))) throw new ReadFailure("CONFIG_INVALID");
  const nested = current?.extends !== undefined;
  const agents = nested ? current.agents : current;
  const pathFor = (name: string, role: string) => ["presets", name, ...(nested ? ["agents"] : []), role];
  for (const [role, mapping] of Object.entries(old?.roles ?? {})) {
    if (mapping.readonly || agents?.[role]?.readonly) {
      if (next?.slim !== old?.slim || JSON.stringify(next?.roles[role]) !== JSON.stringify(mapping))
        throw new ReadFailure("UNAUTHORIZED");
    } else if (next && !Object.hasOwn(next.roles, role) && agents?.[role])
      text = edit(text, pathFor(old!.slim, role), undefined);
  }
  if (old && old.slim !== next?.slim && current) {
    if (Object.values(agents).some((r: any) => r?.readonly)) throw new ReadFailure("UNAUTHORIZED");
    if (next) text = edit(text, ["presets", next.slim], jsonDocument(text).presets[old.slim]);
    text = edit(text, ["presets", old.slim], undefined);
  }
  if (next) for (const [role, mapping] of Object.entries(next.roles)) {
    if (mapping.readonly || agents?.[role]?.readonly) {
      if (!old?.roles[role] || JSON.stringify(old.roles[role]) !== JSON.stringify(mapping)) throw new ReadFailure("UNAUTHORIZED");
      continue;
    }
    // Do not freeze inherited roles as local overrides on every save.
    if (nested && !agents[role] && JSON.stringify(old?.roles[role]) === JSON.stringify(mapping)) continue;
    const chain = mapping.models.map(m => ({ id: `${m.providerID}/${m.id}`, ...(m.variant ? { variant: m.variant } : {}) }));
    const array = chain.length > 1 || Array.isArray(agents?.[role]?.model);
    const fields = { model: array ? chain : chain[0].id, variant: array ? undefined : chain[0].variant };
    for (const [key, value] of Object.entries(fields)) {
      const path = [...pathFor(next.slim, role), key];
      if (value !== undefined || agents?.[role]?.[key] !== undefined) text = edit(text, path, value);
    }
  }
  const resolved = resolveSlimPresets(text);
  if (next && Object.keys(resolved.get(next.slim) ?? {}).some(role => !Object.hasOwn(next.roles, role)))
    throw new ReadFailure("CONFIG_INVALID"); // Cannot delete an inherited role via an override.
  return text;
}
