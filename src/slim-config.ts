import * as fs from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { ReadFailure, revision } from "./catalog";
import { edit, jsonDocument } from "./config-document";
import type { PresetDefinition } from "./phase6-contract";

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
export function readSlimConfig(path: string, roots = [homedir()]) {
  const file = inspectFile(path, roots);
  const { presets } = jsonDocument(file.text);
  if (presets !== undefined && (!presets || typeof presets !== "object" || Array.isArray(presets)))
    throw new ReadFailure("CONFIG_INVALID");
  return file;
}

export function editSlim(text: string, old?: PresetDefinition, next?: PresetDefinition) {
  const presets = jsonDocument(text).presets ?? {};
  if (next && next.slim !== old?.slim && Object.hasOwn(presets, next.slim)) throw new ReadFailure("REVISION_CONFLICT");
  const current = old && presets[old.slim];
  if (current && (typeof current !== "object" || Array.isArray(current))) throw new ReadFailure("CONFIG_INVALID");
  for (const [role, mapping] of Object.entries(old?.roles ?? {})) {
    if (mapping.readonly || current?.[role]?.readonly) {
      if (next?.slim !== old?.slim || JSON.stringify(next?.roles[role]) !== JSON.stringify(mapping))
        throw new ReadFailure("UNAUTHORIZED");
    } else if (next && !Object.hasOwn(next.roles, role)) text = edit(text, ["presets", old!.slim, role], undefined);
  }
  if (old && old.slim !== next?.slim && current) {
    if (Object.values(current).some((r: any) => r?.readonly)) throw new ReadFailure("UNAUTHORIZED");
    if (next) text = edit(text, ["presets", next.slim], jsonDocument(text).presets[old.slim]);
    text = edit(text, ["presets", old.slim], undefined);
  }
  if (next) for (const [role, mapping] of Object.entries(next.roles)) {
    if (mapping.readonly || current?.[role]?.readonly) {
      if (!old?.roles[role] || JSON.stringify(old.roles[role]) !== JSON.stringify(mapping)) throw new ReadFailure("UNAUTHORIZED");
      continue;
    }
    const chain = mapping.models.map(m => ({ model: `${m.providerID}/${m.id}`, ...(m.variant ? { variant: m.variant } : {}) }));
    const fields = { model: chain[0].model, variant: chain[0].variant, models: chain.length > 1 ? chain : undefined };
    for (const [key, value] of Object.entries(fields)) {
      const path = ["presets", next.slim, role, key];
      if (value !== undefined || current?.[role]?.[key] !== undefined) text = edit(text, path, value);
    }
  }
  jsonDocument(text);
  return text;
}
