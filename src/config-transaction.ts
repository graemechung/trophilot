import * as fs from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { ReadFailure, revision } from "./catalog";
import { editDocument, jsonDocument, readDocument, type Change } from "./config-document";
import { editSlim, hydrateEditor, inspectFile, readSlimConfig, resolveSlimPresets, trustedDirectory, type CheckedFile } from "./slim-config";
import type { BackupSnapshot, Revisions } from "./phase6-contract";

export interface ConfigPaths {
  root: string;
  allowedSymlinkRoots?: string[];
}
export class TransactionFailure extends ReadFailure {
  constructor(readonly effect: "rolled-back" | "uncertain") {
    super(effect === "rolled-back" ? "CONFIG_UNAVAILABLE" : "RECOVERY_REQUIRED");
  }
}
function flush(dir: string) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function exclusive(path: string, text: string) {
  const fd = fs.openSync(path, "wx", 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  flush(dirname(path));
}
function present(path: string) {
  try { fs.lstatSync(path); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
}
const latched = new Set<string>();
export function recoveryPending(root: string) {
  const marker = join(root, "trophilot", ".dual-recovery");
  return latched.has(marker) || present(marker);
}
type Identity = Pick<CheckedFile, "dev" | "ino">;
function matches(file: CheckedFile, staged: Identity) {
  return file.dev === staged.dev && file.ino === staged.ino;
}
function replace(file: CheckedFile, text: string, verify: () => void, renamed: (identity: Identity) => void) {
  const tmp = join(dirname(file.target), `.trophilot-${crypto.randomUUID()}`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    const staged = fs.fstatSync(fd);
    verify();
    const current = fs.lstatSync(tmp);
    if (current.dev !== staged.dev || current.ino !== staged.ino || current.nlink !== 1 ||
        current.ctimeMs !== staged.ctimeMs) throw new ReadFailure("UNSAFE_TARGET");
    fs.renameSync(tmp, file.target);
    renamed(staged);
    fs.fchmodSync(fd, file.mode);
    fs.fsyncSync(fd);
    flush(dirname(file.target));
  } finally { fs.closeSync(fd); if (present(tmp)) fs.unlinkSync(tmp); }
}

export function configStore({ root, allowedSymlinkRoots = [homedir()] }: ConfigPaths) {
  const dir = join(root, "trophilot");
  const main = join(dir, "trophilot.jsonc");
  const slim = join(root, "opencode", "oh-my-opencode-slim.json");
  const marker = join(dir, ".dual-recovery");
  const backups = join(dir, ".backups");
  function read() {
    const a = inspectFile(main, undefined, 65536);
    const b = readSlimConfig(slim, allowedSymlinkRoots);
    if (a.target === b.target || b.target === marker || b.target.startsWith(`${backups}/`))
      throw new ReadFailure("UNSAFE_TARGET");
    return { a, b, editor: hydrateEditor(readDocument(a.text), b.presets), recovery: recoveryPending(root) };
  }
  function backup(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new ReadFailure("BACKUP_UNAVAILABLE");
    trustedDirectory(backups);
    if (fs.statSync(backups).mode & 0o077) throw new ReadFailure("UNSAFE_TARGET");
    const file = inspectFile(join(backups, id), undefined, 4_000_000);
    if (file.mode & 0o077 || revision(file.text) !== id) throw new ReadFailure("BACKUP_UNAVAILABLE");
    const data: { a: string; b: string; createdAt: number; target: string } = JSON.parse(file.text);
    readDocument(data.a);
    jsonDocument(data.b);
    return data;
  }
  function snapshot(): BackupSnapshot {
    trustedDirectory(dir);
    if (!present(backups)) return { entries: [] };
    trustedDirectory(backups);
    return { entries: fs.readdirSync(backups).map(id => ({
      id, target: "dual" as const, revision: id, createdAt: backup(id).createdAt,
    })).sort((a,b) => b.createdAt - a.createdAt).slice(0,128) };
  }
  function commit(expected: Revisions, change: Change | { method: "backupRestore"; input: { backupID: string } },
    afterSlim?: () => void, fault?: (stage: "slim-readback" | "marker-sync" | "unlock") => void) {
    const initial = read();
    if (initial.recovery) throw new ReadFailure("RECOVERY_REQUIRED");
    const locks: string[] = [];
    try {
      for (const target of [main, initial.b.target].sort()) {
        const lock = `${target}.trophilot-lock`;
        try { exclusive(lock, crypto.randomUUID()); }
        catch { throw new ReadFailure("WRITER_BUSY"); }
        locks.push(lock);
      }
      const { a, b, editor, recovery } = read();
      if (recovery) throw new ReadFailure("RECOVERY_REQUIRED");
      if (a.revision !== expected.trophilot || b.revision !== expected.slim || initial.b.target !== b.target)
        throw new ReadFailure("REVISION_CONFLICT");
      if (editor.diskVersion === 2) throw new ReadFailure("MIGRATION_REQUIRED");
      let left: string, right = b.text;
      if (change.method === "backupRestore") {
        const prior = backup(change.input.backupID);
        if (prior.target !== revision(b.target)) throw new ReadFailure("SYMLINK_CHANGED");
        left = prior.a;
        right = prior.b;
      } else {
        const result = editDocument(a.text, change, editor);
        left = result.text;
        const { method, input } = change;
        if (method === "presetSave" || method === "presetDuplicate" || method === "presetDelete") {
          const old = method === "presetDelete" ? input.name : method === "presetSave" ? input.previousName ?? input.preset.name : null;
          const next = method === "presetDuplicate" ? input.newName : method === "presetSave" ? input.preset.name : null;
          right = editSlim(right, editor.presets.find(p => p.name === old), result.doc.presets.find(p => p.name === next));
        }
      }
      if (Buffer.byteLength(left) > 65536 || Buffer.byteLength(right) > 524288) throw new ReadFailure("CONFIG_INVALID");
      hydrateEditor(readDocument(left), resolveSlimPresets(right));
      if (!present(backups)) { fs.mkdirSync(backups, { mode: 0o700 }); flush(dir); }
      trustedDirectory(backups);
      if (fs.statSync(backups).mode & 0o077) throw new ReadFailure("UNSAFE_TARGET");
      const record = JSON.stringify({ a: a.text, b: b.text, createdAt: Date.now(), target: revision(b.target) });
      const id = revision(record);
      exclusive(join(backups, id), record);
      backup(id);
      const verify = (file: CheckedFile) => {
        const current = file.path === main ? inspectFile(main, undefined, 65536) : readSlimConfig(slim, allowedSymlinkRoots);
        if (current.revision !== file.revision) throw new ReadFailure("REVISION_CONFLICT");
      };
      const uncertain = (): never => {
        latched.add(marker);
        try { if (!present(marker)) exclusive(marker, id); } catch { /* retain process latch */ }
        throw new TransactionFailure("uncertain");
      };
      try { exclusive(marker, id); }
      catch { return uncertain(); }
      const clear = () => {
        try {
          flush(dirname(b.target));
          flush(dir);
          fs.unlinkSync(marker);
          fault?.("marker-sync");
          flush(dir);
        } catch { uncertain(); }
      };
      let committed: CheckedFile | undefined;
      let first: Identity | undefined, second: Identity | undefined;
      try {
        if (right !== b.text) {
          replace(b, right, () => { verify(a); verify(b); }, staged => { first = staged; });
          fault?.("slim-readback");
          const checked = readSlimConfig(slim, allowedSymlinkRoots);
          if (!first || !matches(checked, first) || checked.text !== right || checked.target !== b.target ||
              checked.pointer !== b.pointer) throw new Error();
          committed = checked;
          afterSlim?.();
        }
        replace(a, left, () => { verify(committed ?? b); verify(a); }, staged => { second = staged; });
        const result = read();
        if (!second || !matches(result.a, second) || result.a.text !== left ||
            result.b.revision !== (committed ?? b).revision) throw new Error();
        clear();
        return { ...result, recovery: false };
      } catch (error) {
        if (!first && !second) { clear(); throw error; }
        if (committed && first && !second) {
          try {
            const prior = backup(id);
            const staged = first;
            let restored: Identity | undefined;
            replace(committed, prior.b, () => {
              verify(committed!);
              if (!matches(readSlimConfig(slim, allowedSymlinkRoots), staged)) throw new Error();
            }, inode => { restored = inode; });
            const check = readSlimConfig(slim, allowedSymlinkRoots);
            if (!restored || !matches(check, restored) || check.text !== prior.b) throw new Error();
            clear();
          } catch { return uncertain(); }
          throw new TransactionFailure("rolled-back");
        }
        return uncertain();
      }
    } finally {
      for (const lock of locks.reverse()) {
        try { fault?.("unlock"); fs.unlinkSync(lock); }
        catch { /* A stale lock blocks new writers; never mask the transaction outcome. */ }
      }
    }
  }
  return { read, snapshot, commit };
}
