import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parsePolicy, type Policy } from "./presets";
import { legacyProjection } from "./config-document";
import { createHash } from "node:crypto";

export const configRoot = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config");

/** Identifies only the validated setup snapshot, never a disk write precondition. */
export function policyRevision(policy?: Policy) {
  return policy ? createHash("sha256").update(JSON.stringify(policy)).digest("hex") : null;
}

/**
 * Setup-time snapshot only. Never search the project, accept plugin options
 * as policy, create directories or repair permissions. The host environment
 * and ancestors of the user config root are trusted; same-user replacement
 * and changes after setup are outside this boundary. A team policy (version
 * 3) is read by the same gates; nothing else about the read changes.
 */
export function loadPresetConfig(root?: string): Policy | undefined {
  try {
    root ??= configRoot();
    const uid = process.getuid?.();
    if (uid === undefined || !isAbsolute(root) || root.split("/").includes("..") ||
        !constants.O_NOFOLLOW) return;
    // lstat("link/") follows a directory symlink. Inspect the entry itself.
    root = resolve(root);
    const directory = join(root, "trophilot");
    for (const entry of [root, directory]) {
      const stat = lstatSync(entry);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022)) return;
    }
    const file = join(directory, "trophilot.jsonc");
    if (!lstatSync(file).isFile()) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) ||
          stat.nlink !== 1 || stat.size < 1 || stat.size > 65536) return;
      const data = Buffer.alloc(stat.size + 1);
      if (readSync(fd, data, 0, data.length, 0) !== stat.size) return;
      const after = fstatSync(fd);
      if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) return;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, stat.size));
      return parsePolicy(text) ?? legacyProjection(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
