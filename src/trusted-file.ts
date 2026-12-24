import * as fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import * as path from "node:path";
import { z } from "zod";

/**
 * Single-file storage for Trophilot's private state (`trophilot/trusted-file`).
 * It is an independent package subpath: the root entry and the scheduler do
 * not use it, and within this package only the handoff journal builds on it.
 *
 * One caller-owned, owner-only, stable directory holds exactly one managed
 * file plus the entries derived from its name:
 *
 * - `<name>`         the managed file
 * - `<name>.bak`     the previous version (the only extra entry in steady state)
 * - `<name>.tmp`     same-directory staging, removed again by the writer
 * - `<name>.lock`    cross-process exclusive lock, created with `O_EXCL`
 * - `<name>.journal` intent record, present only while a write is in flight
 * - `<name>.prev`    the older backup, displaced while `<name>.bak` is rewritten
 *
 * Anything else in the directory is refused: a leftover lock, staging file,
 * journal or displaced backup stops every write and restore and is left in
 * place for a person to inspect. Nothing here steals, breaks or cleans locks
 * or artifacts it did not create during the current call.
 *
 * Every write is: pre-flight without side effects → lock → re-check inside the
 * lock → stage and fsync → journal → backup → replace by rename → read back →
 * clean up → release. While only this call's own staging file and journal
 * exist, a failure removes them and leaves everything else untouched. That
 * cleanup can itself fail; the result is then `uncertain` as well: what could
 * not be removed stays and later writes are refused. From the first move of
 * existing material (for a creation, the first attempt at the managed file)
 * until the read-back confirms the new content, any failure is likewise
 * reported as `uncertain` and nothing else is deleted apart from this call's
 * own lock: the directory is left for a person to resolve. The one exception
 * is a creation that finds the managed file already present: nothing was
 * moved, so it is refused cleanly as long as its own artifacts can still be
 * removed. Once the read-back has confirmed the content, a cleanup failure
 * does not undo the write: it is reported as `residue` on the confirmed
 * receipt. The `recovery` map of an `uncertain` result reports only what
 * inspection could establish at that moment; any location may be `unknown`,
 * and no particular copy of the content, nor the journal, is promised to
 * exist.
 *
 * Limits, by design: this is not an atomic two-file transaction, it does not
 * defend against a same-privilege process swapping the directory underneath it,
 * and it does not guarantee recovery after power loss. The module also cannot
 * observe a previous writer that uses no lock of its own, so every write and
 * restore must carry an explicit handover statement; when the previous
 * writer's process id is known, the module verifies that it has exited. An
 * absent old lock, or an old lock scheme mutually exclusive with this one, is
 * not proof of that stop, and nothing here can stop an old writer from
 * starting again: only the caller's external handover can. Reads take no
 * lock, so two managed files are never observed as one consistent snapshot.
 * An `uncertain` effect means stop writing and let a person inspect the
 * directory. So does a non-empty `residue`, also on a confirmed receipt
 * (`ok: true`): the content is in place, but an entry this call could not
 * remove blocks later writes and restores until a person removes it. There is
 * no automatic repair tool.
 *
 * Nothing here throws for a refused or failed operation: callers get an
 * `ok`-discriminated result with a specific `reason`. Messages name roles, never
 * paths or content, and OS errors are reduced to their `code` and `syscall`.
 */

export const trustedFileScheme = "trophilot/trusted-file.v1" as const;

/** Hard ceiling for the managed file, its backup and any request limit. */
export const trustedFileMaxBytes = 1_048_576 as const;

/** Longest a call may wait for a lock held by another process. */
export const trustedFileMaxLockWaitMs = 10_000 as const;

const versionScheme = "trophilot/trusted-file.version.v1" as const;
const lockScheme = "trophilot/trusted-file.lock.v1" as const;
const journalScheme = "trophilot/trusted-file.journal.v1" as const;

const smallFileMaxBytes = 4096;
const lockPollMs = 25;
const privateDirectoryMask = 0o077n;
const fileNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const reservedSuffixes = [".bak", ".tmp", ".lock", ".journal", ".prev"] as const;

export type TrustedFileEntryRole =
  | "main"
  | "backup"
  | "staging"
  | "lock"
  | "journal"
  | "previousBackup";

const suffixByRole: Record<Exclude<TrustedFileEntryRole, "main">, string> = {
  backup: ".bak",
  staging: ".tmp",
  lock: ".lock",
  journal: ".journal",
  previousBackup: ".prev",
};

const traceRoles: ReadonlyArray<TrustedFileEntryRole> = [
  "staging",
  "journal",
  "previousBackup",
];

/** Every name this module may ever touch for one managed file. */
export function trustedFileEntryNames(
  name: string,
): Readonly<Record<TrustedFileEntryRole, string>> {
  return {
    main: name,
    backup: `${name}${suffixByRole.backup}`,
    staging: `${name}${suffixByRole.staging}`,
    lock: `${name}${suffixByRole.lock}`,
    journal: `${name}${suffixByRole.journal}`,
    previousBackup: `${name}${suffixByRole.previousBackup}`,
  };
}

/**
 * Managed file names are short, portable and never end in a reserved suffix,
 * in any letter case, so no derived name can collide with another managed
 * file's derived names even on case-insensitive filesystems.
 */
export function isTrustedFileName(name: string): boolean {
  if (!fileNamePattern.test(name)) return false;
  const lowered = name.toLowerCase();
  return !reservedSuffixes.some((suffix) => lowered.endsWith(suffix));
}

/**
 * Observed identity, metadata and content digest of one file. Two reads yield
 * the same version only when device, inode, size, mode, modification time and
 * content are all unchanged.
 */
export const trustedFileVersionSchema = z.strictObject({
  scheme: z.literal(versionScheme),
  identity: z.strictObject({
    dev: z.string().regex(/^\d+$/),
    ino: z.string().regex(/^\d+$/),
  }),
  metadata: z.strictObject({
    size: z.number().int().nonnegative(),
    mode: z.number().int().nonnegative(),
    mtimeNs: z.string().regex(/^\d+$/),
  }),
  content: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});

export type TrustedFileVersion = z.infer<typeof trustedFileVersionSchema>;

export type TrustedFileState =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly version: TrustedFileVersion };

/**
 * The caller's statement that it is the only writer. `previousWriterExited`
 * records that the previous writer was stopped from outside and its exit was
 * confirmed; `previousWriterPid`, when known, lets the module verify the exit
 * itself and refuse while that process is still alive or cannot be probed.
 */
export const trustedFileHandoverSchema = z.strictObject({
  previousWriterExited: z.literal(true),
  previousWriterPid: z.number().int().positive().optional(),
});

export type TrustedFileHandover = z.infer<typeof trustedFileHandoverSchema>;

export type TrustedFileExpected =
  | { readonly kind: "absent" }
  | { readonly kind: "version"; readonly version: TrustedFileVersion };

export interface ReadTrustedFileRequest {
  readonly directory: string;
  readonly name: string;
  /** Which derived file to read; defaults to the managed file itself. */
  readonly role?: "main" | "backup";
  readonly maxBytes?: number;
}

interface WriteRequestCommon {
  readonly directory: string;
  readonly name: string;
  readonly handover?: TrustedFileHandover;
  readonly maxBytes?: number;
  readonly lockWaitMs?: number;
}

export interface WriteTrustedFileRequest extends WriteRequestCommon {
  readonly content: Uint8Array;
  /** Creation requires the file to be absent; replacement requires the version read. */
  readonly expected: TrustedFileExpected;
}

export interface RestoreTrustedFileRequest extends WriteRequestCommon {
  /** Both versions must match when the lock is held: the file and the backup. */
  readonly expected: {
    readonly current: TrustedFileVersion;
    readonly backup: TrustedFileVersion;
  };
}

export type TrustedFileFailureReason =
  | "invalid_input"
  | "handover_missing"
  | "previous_writer_alive"
  | "unsafe_directory"
  | "unknown_entry"
  | "recovery_required"
  | "lock_held"
  | "not_regular"
  | "too_large"
  | "unstable"
  | "version_mismatch"
  | "backup_missing"
  | "directory_changed"
  | "io_error"
  | "uncertain";

/** Scheme entries a call left behind because it could not remove them. */
export type TrustedFileResidue = "lock" | "journal" | "staging" | "previousBackup";

/**
 * Best-effort record of where each copy of the data could be found after an
 * `uncertain` result: derived from what could be inspected at that moment,
 * so a location this module could not determine is `unknown`, never a guess.
 */
export interface TrustedFileRecovery {
  /** `main` when the replace never happened and the file still holds the original. */
  readonly original: "main" | "backup" | "none" | "unknown";
  readonly next: "main" | "staging" | "unknown";
  readonly previousBackup: "previous" | "none" | "unknown";
  /** `unknown` when the journal itself could not be inspected. */
  readonly journal: boolean | "unknown";
}

export interface TrustedFileFailure {
  readonly ok: false;
  readonly reason: TrustedFileFailureReason;
  readonly message: string;
  /**
   * `none`: the managed file was not modified. `uncertain`: the outcome
   * could not be confirmed: a replace or creation was attempted but not
   * verified, the write failed after existing material began to move, its
   * own pre-move cleanup failed, or a defect interrupted the critical
   * section. Nothing else is deleted by that call apart from its own lock,
   * further writes are refused, and where each copy of the content ended up
   * is reported best-effort in `recovery`, possibly `unknown`.
   */
  readonly effect: "none" | "uncertain";
  readonly detail?: string;
  /** OS error class only; never the path or message text it was raised with. */
  readonly cause?: { readonly code?: string; readonly syscall?: string };
  readonly found?: {
    readonly current?: TrustedFileState;
    readonly backup?: TrustedFileState;
  };
  readonly recovery?: TrustedFileRecovery;
  readonly residue?: readonly TrustedFileResidue[];
}

export type TrustedFileReadResult =
  | { readonly ok: true; readonly state: "absent" }
  | {
      readonly ok: true;
      readonly state: "present";
      readonly content: Uint8Array;
      readonly version: TrustedFileVersion;
    }
  | TrustedFileFailure;

export interface TrustedFileWriteReceipt {
  readonly ok: true;
  /** `false` when the file already held exactly the requested content. */
  readonly written: boolean;
  readonly version: TrustedFileVersion;
  /** The version that occupied the file before this call replaced it. */
  readonly replaced?: TrustedFileVersion;
  readonly backup: "none" | "created" | "replaced" | "retained";
  /**
   * Entries this call could not remove after the content was confirmed. The
   * write stands, but each one blocks later writes and restores until a
   * person removes it.
   */
  readonly residue: readonly TrustedFileResidue[];
}

export type TrustedFileWriteResult = TrustedFileWriteReceipt | TrustedFileFailure;
export type TrustedFileRestoreResult = TrustedFileWriteResult;

const directorySchema = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value), "must be absolute");

const nameSchema = z
  .string()
  .refine(isTrustedFileName, "must be a trusted file name");

const maxBytesSchema = z.number().int().positive().max(trustedFileMaxBytes);

const lockWaitMsSchema = z.number().int().min(0).max(trustedFileMaxLockWaitMs);

const expectedSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("version"), version: trustedFileVersionSchema }),
]);

export const readTrustedFileRequestSchema = z.strictObject({
  directory: directorySchema,
  name: nameSchema,
  role: z.enum(["main", "backup"]).optional(),
  maxBytes: maxBytesSchema.optional(),
});

export const writeTrustedFileRequestSchema = z.strictObject({
  directory: directorySchema,
  name: nameSchema,
  content: z.instanceof(Uint8Array),
  expected: expectedSchema,
  handover: trustedFileHandoverSchema.optional(),
  maxBytes: maxBytesSchema.optional(),
  lockWaitMs: lockWaitMsSchema.optional(),
});

export const restoreTrustedFileRequestSchema = z.strictObject({
  directory: directorySchema,
  name: nameSchema,
  expected: z.strictObject({
    current: trustedFileVersionSchema,
    backup: trustedFileVersionSchema,
  }),
  handover: trustedFileHandoverSchema.optional(),
  maxBytes: maxBytesSchema.optional(),
  lockWaitMs: lockWaitMsSchema.optional(),
});

interface FailureExtra {
  readonly detail?: string;
  readonly cause?: { readonly code?: string; readonly syscall?: string };
  readonly found?: { readonly current?: TrustedFileState; readonly backup?: TrustedFileState };
  readonly recovery?: TrustedFileRecovery;
  readonly residue?: readonly TrustedFileResidue[];
  readonly effect?: "none" | "uncertain";
}

function failure(
  reason: TrustedFileFailureReason,
  message: string,
  extra?: FailureExtra,
): TrustedFileFailure {
  return {
    ok: false,
    reason,
    message,
    effect: extra?.effect ?? "none",
    ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    ...(extra?.cause !== undefined ? { cause: extra.cause } : {}),
    ...(extra?.found !== undefined ? { found: extra.found } : {}),
    ...(extra?.recovery !== undefined ? { recovery: extra.recovery } : {}),
    ...(extra?.residue !== undefined && extra.residue.length > 0
      ? { residue: extra.residue }
      : {}),
  };
}

function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid value";
  const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue.message}`;
}

/** Internal control-flow carrier for a refusal decided inside a helper. */
class Refused extends Error {
  readonly refusal: TrustedFileFailure;

  constructor(refusal: TrustedFileFailure) {
    super(refusal.reason);
    this.refusal = refusal;
  }
}

function refuse(reason: TrustedFileFailureReason, message: string, extra?: FailureExtra): never {
  throw new Refused(failure(reason, message, extra));
}

function lstatBig(entryPath: string) {
  return fs.lstatSync(entryPath, { bigint: true });
}

function fstatBig(fd: number) {
  return fs.fstatSync(fd, { bigint: true });
}

type BigStats = ReturnType<typeof lstatBig>;

type EntryKind = "file" | "directory" | "symlink" | "other";

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === code
  );
}

function sanitizedCause(error: unknown): { code?: string; syscall?: string } {
  const record =
    typeof error === "object" && error !== null
      ? (error as { readonly code?: unknown; readonly syscall?: unknown })
      : {};
  const cause: { code?: string; syscall?: string } = {};
  if (typeof record.code === "string") cause.code = record.code;
  if (typeof record.syscall === "string") cause.syscall = record.syscall;
  return cause;
}

function toFailure(error: unknown, doing: string): TrustedFileFailure {
  if (error instanceof Refused) return error.refusal;
  if (isErrno(error, "ELOOP")) {
    return failure("not_regular", `${doing} refused a symbolic link`, {
      detail: "symlink",
      cause: sanitizedCause(error),
    });
  }
  return failure("io_error", `${doing} failed`, { cause: sanitizedCause(error) });
}

function kindOf(stats: BigStats, followLinks: boolean): EntryKind {
  if (!followLinks && stats.isSymbolicLink()) return "symlink";
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  return "other";
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function versionOf(stats: BigStats, bytes: Uint8Array): TrustedFileVersion {
  return {
    scheme: versionScheme,
    identity: { dev: String(stats.dev), ino: String(stats.ino) },
    metadata: {
      size: Number(stats.size),
      mode: Number(stats.mode & 0o7777n),
      mtimeNs: String(stats.mtimeNs),
    },
    content: { sha256: sha256(bytes) },
  };
}

function sameVersion(a: TrustedFileVersion, b: TrustedFileVersion): boolean {
  return (
    a.identity.dev === b.identity.dev &&
    a.identity.ino === b.identity.ino &&
    a.metadata.size === b.metadata.size &&
    a.metadata.mode === b.metadata.mode &&
    a.metadata.mtimeNs === b.metadata.mtimeNs &&
    a.content.sha256 === b.content.sha256
  );
}

function sameState(a: TrustedFileState, b: TrustedFileState): boolean {
  if (a.state !== b.state) return false;
  if (a.state === "absent" || b.state === "absent") return true;
  return sameVersion(a.version, b.version);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

/** Reads exactly `size` bytes and confirms nothing more is available. */
function readBoundedBytes(fd: number, size: bigint): Uint8Array {
  const length = Number(size);
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const read = fs.readSync(fd, buffer, filled, length - filled, null);
    if (read === 0) break;
    filled += read;
  }
  if (filled < length || fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, null) !== 0) {
    refuse("unstable", "file changed size while it was being read");
  }
  return new Uint8Array(buffer.buffer, buffer.byteOffset, length);
}

/**
 * Opens without following links, then reads exactly the size reported by the
 * open descriptor, confirming the descriptor's own metadata is unchanged.
 */
function readOpened(
  entryPath: string,
  maxBytes: number,
  expectedIdentity: { readonly dev: bigint; readonly ino: bigint },
  doing: string,
): { bytes: Uint8Array; stats: BigStats } {
  let fd: number;
  try {
    fd = fs.openSync(entryPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      refuse("unstable", `${doing} disappeared while it was being read`);
    }
    if (isErrno(error, "ELOOP")) {
      refuse("not_regular", `${doing} is a symbolic link`, { detail: "symlink" });
    }
    throw error;
  }
  try {
    const before = fstatBig(fd);
    const kind = kindOf(before, true);
    if (kind !== "file") {
      refuse("not_regular", `${doing} is not a regular file`, { detail: kind });
    }
    if (before.nlink !== 1n) {
      refuse("not_regular", `${doing} is hard-linked elsewhere`, { detail: "hardlink" });
    }
    if (before.size > BigInt(maxBytes)) {
      refuse("too_large", `${doing} exceeds the byte limit`);
    }
    if (expectedIdentity.dev !== before.dev || expectedIdentity.ino !== before.ino) {
      refuse("unstable", `${doing} was replaced while it was being read`);
    }
    const bytes = readBoundedBytes(fd, before.size);
    const after = fstatBig(fd);
    if (
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.mode !== before.mode ||
      after.mtimeNs !== before.mtimeNs
    ) {
      refuse("unstable", `${doing} changed while it was being read`);
    }
    return { bytes, stats: after };
  } finally {
    fs.closeSync(fd);
  }
}

type Inspection =
  | { readonly state: "absent" }
  | {
      readonly state: "present";
      readonly version: TrustedFileVersion;
      readonly bytes: Uint8Array;
    };

/** Bounded, verified read of one scheme entry; refuses links and non-regular files. */
function inspect(entryPath: string, maxBytes: number, role: TrustedFileEntryRole): Inspection {
  let stats: BigStats;
  try {
    stats = lstatBig(entryPath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { state: "absent" };
    throw error;
  }
  const kind = kindOf(stats, false);
  if (kind !== "file") {
    refuse("not_regular", `${role} is not a regular file`, { detail: kind });
  }
  if (stats.nlink !== 1n) {
    refuse("not_regular", `${role} is hard-linked elsewhere`, { detail: "hardlink" });
  }
  if (stats.size > BigInt(maxBytes)) {
    refuse("too_large", `${role} exceeds the byte limit`);
  }
  const { bytes, stats: opened } = readOpened(entryPath, maxBytes, stats, role);
  return { state: "present", version: versionOf(opened, bytes), bytes };
}

function stateOf(inspection: Inspection): TrustedFileState {
  return inspection.state === "absent"
    ? { state: "absent" }
    : { state: "present", version: inspection.version };
}

interface ResolvedDirectory {
  readonly base: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Accepts only a directory the caller names directly: the given path must not
 * itself be a symbolic link (ancestors may be, as `/var` is on macOS), must be
 * a directory owned by the current user and readable by nobody else. The
 * canonical path is used from here on and its identity is re-checked under the
 * lock.
 */
function resolveDirectory(directory: string): ResolvedDirectory {
  let given: BigStats;
  try {
    given = lstatBig(directory);
  } catch (error) {
    return refuse("unsafe_directory", "trusted directory cannot be inspected", {
      cause: sanitizedCause(error),
    });
  }
  const givenKind = kindOf(given, false);
  if (givenKind === "symlink") {
    return refuse("unsafe_directory", "trusted directory must not be named through a symbolic link", {
      detail: "symlink",
    });
  }
  if (givenKind !== "directory") {
    return refuse("unsafe_directory", "trusted directory is not a directory", {
      detail: givenKind,
    });
  }
  let base: string;
  try {
    base = fs.realpathSync(directory);
  } catch (error) {
    return refuse("unsafe_directory", "trusted directory cannot be resolved", {
      cause: sanitizedCause(error),
    });
  }
  let stats: BigStats;
  try {
    stats = lstatBig(base);
  } catch (error) {
    return refuse("unsafe_directory", "trusted directory cannot be inspected", {
      cause: sanitizedCause(error),
    });
  }
  const kind = kindOf(stats, false);
  if (kind !== "directory") {
    return refuse("unsafe_directory", "trusted directory is not a directory", { detail: kind });
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (typeof uid === "number" && stats.uid !== BigInt(uid)) {
    return refuse("unsafe_directory", "trusted directory is not owned by the current user", {
      detail: "not owner",
    });
  }
  if ((stats.mode & privateDirectoryMask) !== 0n) {
    return refuse("unsafe_directory", "trusted directory is not owner-only", {
      detail: "not private",
    });
  }
  return { base, dev: stats.dev, ino: stats.ino };
}

type DirectoryScan =
  | { readonly ok: true; readonly present: ReadonlySet<TrustedFileEntryRole> }
  | { readonly ok: false; readonly failure: TrustedFileFailure };

/** Strict whitelist: only this file's own entries, all of them plain files. */
function scanDirectory(
  base: string,
  names: Readonly<Record<TrustedFileEntryRole, string>>,
): DirectoryScan {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (error) {
    return { ok: false, failure: toFailure(error, "directory listing") };
  }
  const present = new Set<TrustedFileEntryRole>();
  for (const entry of entries) {
    const role = Object.keys(names).find((candidate) => entry.name === names[candidate as TrustedFileEntryRole]) as
      | TrustedFileEntryRole
      | undefined;
    if (role === undefined) {
      const kind = entry.isSymbolicLink()
        ? "symlink"
        : entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : "other";
      return {
        ok: false,
        failure: failure(
          "unknown_entry",
          "trusted directory holds an entry that is not part of this file",
          { detail: kind },
        ),
      };
    }
    if (!entry.isFile()) {
      return {
        ok: false,
        failure: failure("not_regular", `${role} is not a regular file`, {
          detail: entry.isSymbolicLink() ? "symlink" : "not a file",
        }),
      };
    }
    present.add(role);
  }
  return { ok: true, present };
}

/**
 * `locked` is true once this call holds the lock. Before that, a lock held by
 * someone else explains in-flight artifacts, so only artifacts without any
 * lock are reported as recovery traces.
 */
function scanPolicy(
  present: ReadonlySet<TrustedFileEntryRole>,
  locked: boolean,
): TrustedFileFailure | undefined {
  const traces = traceRoles.filter((role) => present.has(role));
  if (traces.length > 0 && (locked || !present.has("lock"))) {
    return failure(
      "recovery_required",
      "trusted directory holds leftovers of an unfinished write; all writes are stopped until a person inspects it",
      { detail: traces.join(",") },
    );
  }
  if (!present.has("main") && present.has("backup")) {
    return failure(
      "recovery_required",
      "trusted directory holds a backup without its file; all writes are stopped until a person inspects it",
      { detail: "backup-without-main" },
    );
  }
  return undefined;
}

function previousWriterStatus(pid: number): "alive" | "exited" | "unknown" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return isErrno(error, "ESRCH") ? "exited" : "unknown";
  }
}

function checkHandover(
  handover: TrustedFileHandover | undefined,
): TrustedFileFailure | undefined {
  if (handover === undefined) {
    return failure(
      "handover_missing",
      "write refused: the caller must state that the previous writer was stopped and confirmed exited",
    );
  }
  if (handover.previousWriterPid !== undefined) {
    const status = previousWriterStatus(handover.previousWriterPid);
    if (status !== "exited") {
      return failure(
        "previous_writer_alive",
        status === "alive"
          ? "write refused: the previous writer process is still running"
          : "write refused: the previous writer process cannot be confirmed exited",
        { detail: status },
      );
    }
  }
  return undefined;
}

interface LockRecord {
  readonly scheme: typeof lockScheme;
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: string;
}

interface JournalRecord {
  readonly scheme: typeof journalScheme;
  readonly state: "intent" | "uncertain";
  readonly pid: number;
  readonly startedAt: string;
  readonly operation: "create" | "replace" | "restore";
  readonly original: string | null;
  readonly next: string;
  readonly previousBackup: string | null;
  readonly detail?: string;
}

function encodeRecord(record: LockRecord | JournalRecord): Uint8Array {
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

function readSmallFile(entryPath: string): string {
  const fd = fs.openSync(entryPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stats = fstatBig(fd);
    if (stats.size > BigInt(smallFileMaxBytes)) {
      throw Object.assign(new Error("oversized"), { code: "EFBIG" });
    }
    return Buffer.from(readBoundedBytes(fd, stats.size)).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** `O_EXCL` creation is the only way a lock is taken; an existing one is never touched. */
function tryLock(lockPath: string, token: string): "acquired" | "held" | TrustedFileFailure {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (isErrno(error, "EEXIST")) return "held";
    return toFailure(error, "lock creation");
  }
  try {
    const record: LockRecord = {
      scheme: lockScheme,
      pid: process.pid,
      token,
      acquiredAt: new Date().toISOString(),
    };
    writeAll(fd, encodeRecord(record));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    return "acquired";
  } catch (error) {
    const refused = toFailure(error, "lock creation");
    try {
      fs.closeSync(fd);
    } catch {
      // The descriptor is dropped either way.
    }
    // Created by this call with O_EXCL moments ago, so removing it releases nobody else's lock.
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Reported through the lock check on the caller's next attempt.
    }
    return refused;
  }
}

async function acquireLock(
  lockPath: string,
  token: string,
  waitMs: number,
): Promise<"acquired" | TrustedFileFailure> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const attempt = tryLock(lockPath, token);
    if (attempt === "acquired") return "acquired";
    if (attempt !== "held") return attempt;
    if (Date.now() >= deadline) {
      return failure(
        "lock_held",
        "write refused: another process holds the lock; it is never stolen or broken",
      );
    }
    await delay(lockPollMs);
  }
}

/** Removes the lock only when it is still the one this call created. */
function releaseLock(lockPath: string, token: string): boolean {
  try {
    const stats = lstatBig(lockPath);
    if (kindOf(stats, false) !== "file") return false;
    const record = JSON.parse(readSmallFile(lockPath)) as Partial<LockRecord>;
    if (record.token !== token) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function syncDirectory(base: string): void {
  try {
    const fd = fs.openSync(base, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Durability across power loss is explicitly not guaranteed.
  }
}

interface CommitPaths {
  readonly main: string;
  readonly backup: string;
  readonly staging: string;
  readonly lock: string;
  readonly journal: string;
  readonly previousBackup: string;
}

/** What this call has put on disk so far; each flag is set before its step runs. */
interface Progress {
  staged: boolean;
  journaled: boolean;
}

interface CommitSession {
  readonly progress: Progress;
  /** The managed file as re-checked inside the lock, once known. */
  current: Inspection | undefined;
}

interface CommitPlan {
  readonly operation: "create" | "replace" | "restore";
  readonly directory: ResolvedDirectory;
  readonly names: Readonly<Record<TrustedFileEntryRole, string>>;
  readonly maxBytes: number;
  readonly lockWaitMs: number;
  readonly expectedCurrent: TrustedFileState;
  readonly expectedBackup: TrustedFileVersion | undefined;
  readonly bytes: Uint8Array;
}

function commitPaths(plan: CommitPlan): CommitPaths {
  const { base } = plan.directory;
  const { names } = plan;
  return {
    main: path.join(base, names.main),
    backup: path.join(base, names.backup),
    staging: path.join(base, names.staging),
    lock: path.join(base, names.lock),
    journal: path.join(base, names.journal),
    previousBackup: path.join(base, names.previousBackup),
  };
}

function compareExpected(
  current: TrustedFileState,
  backup: Inspection | undefined,
  plan: CommitPlan,
): TrustedFileFailure | undefined {
  // A restore always expects a backup; an absent one is `undefined` here.
  const expectsBackup = plan.expectedBackup !== undefined;
  const found = {
    current,
    ...(expectsBackup
      ? { backup: backup !== undefined && backup.state === "present" ? stateOf(backup) : { state: "absent" as const } }
      : {}),
  };
  if (!sameState(current, plan.expectedCurrent)) {
    return failure(
      "version_mismatch",
      "file no longer holds the version the caller read; re-read before writing",
      { found },
    );
  }
  if (expectsBackup) {
    if (backup === undefined || backup.state === "absent") {
      return failure("backup_missing", "backup is missing; nothing to restore", { found });
    }
    if (!sameVersion(backup.version, plan.expectedBackup as TrustedFileVersion)) {
      return failure(
        "version_mismatch",
        "backup no longer holds the version the caller read; re-read before restoring",
        { found },
      );
    }
  }
  return undefined;
}

/** Non-throwing presence probe: `unknown` when the entry cannot be inspected at all. */
function presence(entryPath: string): "present" | "absent" | "unknown" {
  try {
    lstatBig(entryPath);
    return "present";
  } catch (error) {
    return isErrno(error, "ENOENT") ? "absent" : "unknown";
  }
}

/** Content digest of one entry, or undefined when it cannot be read as a plain file within the limit. */
function digestQuietly(
  entryPath: string,
  maxBytes: number,
  role: TrustedFileEntryRole,
): string | undefined {
  try {
    const inspection = inspect(entryPath, maxBytes, role);
    return inspection.state === "present" ? inspection.version.content.sha256 : undefined;
  } catch {
    return undefined;
  }
}

/** Creates `entryPath` exclusively and syncs it. Callers record the attempt before calling. */
function writeExclusive(entryPath: string, bytes: Uint8Array): void {
  const fd = fs.openSync(entryPath, "wx", 0o600);
  try {
    writeAll(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Removes only the artifacts this call created under reserved names, and only
 * while no existing material has been moved. Returns what could not be removed.
 */
function removeOwnArtifacts(paths: CommitPaths, progress: Progress): TrustedFileResidue[] {
  const residue: TrustedFileResidue[] = [];
  if (progress.journaled) {
    try {
      fs.unlinkSync(paths.journal);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) residue.push("journal");
    }
  }
  if (progress.staged) {
    try {
      fs.unlinkSync(paths.staging);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) residue.push("staging");
    }
  }
  return residue;
}

/**
 * Builds the `uncertain` result without throwing or deleting anything. Both
 * of its side effects are best-effort and may fail or leave incomplete
 * content behind: the staged copy of the new content is recreated if it is
 * gone, and an existing journal is marked `uncertain`. The recovery map is
 * then derived only from what inspection can establish at that moment.
 * Every probe degrades to "unknown", never to an exception, so an inspection
 * failure can never turn this into a "nothing happened" result.
 */
function uncertainReport(
  plan: CommitPlan,
  paths: CommitPaths,
  session: CommitSession,
  error: unknown,
  doing: string,
  detail?: string,
): TrustedFileFailure {
  if (presence(paths.staging) !== "present") {
    try {
      writeExclusive(paths.staging, plan.bytes);
    } catch {
      // The content is still in the caller's hands; reported as unknown below.
    }
  }
  if (presence(paths.journal) === "present") {
    try {
      const intent = JSON.parse(readSmallFile(paths.journal)) as Partial<JournalRecord>;
      const record: JournalRecord = {
        scheme: journalScheme,
        state: "uncertain",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        operation: plan.operation,
        original: typeof intent.original === "string" ? intent.original : null,
        next: sha256(plan.bytes),
        previousBackup:
          typeof intent.previousBackup === "string" ? intent.previousBackup : null,
        detail: doing,
      };
      const fd = fs.openSync(paths.journal, "r+");
      try {
        fs.ftruncateSync(fd, 0);
        writeAll(fd, encodeRecord(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // The intent record already blocks writes; its exact state is secondary.
    }
  }
  const nextSha = sha256(plan.bytes);
  const originalSha =
    session.current !== undefined && session.current.state === "present"
      ? session.current.version.content.sha256
      : undefined;
  const mainHash = digestQuietly(paths.main, plan.maxBytes, "main");
  const backupHash = digestQuietly(paths.backup, plan.maxBytes, "backup");
  const stagingHash = digestQuietly(paths.staging, plan.maxBytes, "staging");
  const previous = presence(paths.previousBackup);
  const journal = presence(paths.journal);
  const recovery: TrustedFileRecovery = {
    original:
      session.current === undefined
        ? "unknown"
        : originalSha === undefined
          ? "none"
          : mainHash === originalSha
            ? "main"
            : backupHash === originalSha
              ? "backup"
              : "unknown",
    next:
      mainHash === nextSha ? "main" : stagingHash === nextSha ? "staging" : "unknown",
    // The older backup's whereabouts follow `.prev` alone: after a rotation and
    // a copy, `.bak` exists again as a copy of the original, so its presence
    // says nothing about whether the older backup was moved.
    previousBackup: previous === "present" ? "previous" : previous === "absent" ? "none" : "unknown",
    journal: journal === "present" ? true : journal === "absent" ? false : "unknown",
  };
  return failure(
    "uncertain",
    `${doing} could not be confirmed; the write may be partially committed. Recovery copies were kept, later writes are refused, and a person must inspect the directory`,
    {
      effect: "uncertain",
      detail,
      cause: sanitizedCause(error),
      recovery,
    },
  );
}

function attachResidue(
  result: TrustedFileWriteResult,
  residue: readonly TrustedFileResidue[],
): TrustedFileWriteResult {
  if (residue.length === 0) return result;
  return { ...result, residue };
}

function commitLocked(
  plan: CommitPlan,
  token: string,
  session: CommitSession,
  paths: CommitPaths,
): TrustedFileWriteResult {
  const { base } = plan.directory;
  const { names } = plan;
  const { progress } = session;
  const nextSha = sha256(plan.bytes);
  const finishWith = (result: TrustedFileWriteResult): TrustedFileWriteResult => {
    const residue: TrustedFileResidue[] = [];
    if (!releaseLock(paths.lock, token)) residue.push("lock");
    return attachResidue(result, residue);
  };
  /** Nothing is deleted on this path; only this call's own lock is released. */
  const uncertain = (error: unknown, why: string, detail?: string): TrustedFileWriteResult => {
    const residue: TrustedFileResidue[] = [];
    if (!releaseLock(paths.lock, token)) residue.push("lock");
    return attachResidue(uncertainReport(plan, paths, session, error, why, detail), residue);
  };

  // Re-check everything inside the lock before creating any artifact.
  let current: Inspection;
  let existingBackup: Inspection | undefined;
  let doing = "directory re-check";
  try {
    const scan = scanDirectory(base, names);
    if (!scan.ok) return finishWith(scan.failure);
    const policy = scanPolicy(scan.present, true);
    if (policy) return finishWith(policy);
    doing = "directory identity re-check";
    const now = lstatBig(base);
    if (now.dev !== plan.directory.dev || now.ino !== plan.directory.ino) {
      return finishWith(
        failure("directory_changed", "trusted directory changed while the lock was being taken"),
      );
    }
    doing = "locked re-check";
    current = inspect(paths.main, plan.maxBytes, "main");
    session.current = current;
    // An existing backup is inspected for every operation: it must be a plain
    // file within the limit before this call may move it out of the way.
    existingBackup =
      scan.present.has("backup")
        ? inspect(paths.backup, plan.maxBytes, "backup")
        : undefined;
    const mismatch = compareExpected(
      stateOf(current),
      plan.operation === "restore" ? existingBackup : undefined,
      plan,
    );
    if (mismatch) return finishWith(mismatch);
  } catch (error) {
    return finishWith(toFailure(error, doing));
  }

  if (current.state === "present" && current.version.content.sha256 === nextSha) {
    return finishWith({
      ok: true,
      written: false,
      version: current.version,
      backup: existingBackup !== undefined ? "retained" : "none",
      residue: [],
    });
  }

  // Phase A: only this call's own artifacts exist. A failure removes them.
  try {
    doing = "staging";
    progress.staged = true;
    writeExclusive(paths.staging, plan.bytes);
    doing = "staging verification";
    const staged = inspect(paths.staging, plan.maxBytes, "staging");
    if (staged.state === "absent" || staged.version.content.sha256 !== nextSha) {
      refuse("unstable", "staged content did not read back as written");
    }
    doing = "journal creation";
    progress.journaled = true;
    const journal: JournalRecord = {
      scheme: journalScheme,
      state: "intent",
      pid: process.pid,
      startedAt: new Date().toISOString(),
      operation: plan.operation,
      original: current.state === "present" ? current.version.content.sha256 : null,
      next: nextSha,
      previousBackup:
        existingBackup !== undefined && existingBackup.state === "present"
          ? existingBackup.version.content.sha256
          : null,
    };
    writeExclusive(paths.journal, encodeRecord(journal));
  } catch (error) {
    const refused = toFailure(error, doing);
    const residue = removeOwnArtifacts(paths, progress);
    if (residue.length > 0) {
      // Even the pre-move cleanup could not finish: keep everything and stop.
      return uncertain(
        error,
        doing,
        `the write did not start, but this call's own ${residue.join(", ")} could not be removed`,
      );
    }
    if (!releaseLock(paths.lock, token)) residue.push("lock");
    return attachResidue(refused, residue);
  }

  // Phase B: existing material is moved from here on. Any failure leaves the
  // directory exactly as it is, journal and staging included, and is reported
  // as uncertain; this call never deletes its way back out of phase B.
  try {
    if (existingBackup !== undefined) {
      doing = "backup rotation";
      fs.renameSync(paths.backup, paths.previousBackup);
    }
    if (current.state === "present") {
      doing = "backup copy";
      fs.copyFileSync(paths.main, paths.backup, fs.constants.COPYFILE_EXCL);
      const fd = fs.openSync(paths.backup, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      doing = "backup verification";
      const copied = inspect(paths.backup, plan.maxBytes, "backup");
      if (
        copied.state === "absent" ||
        copied.version.content.sha256 !== current.version.content.sha256
      ) {
        refuse("unstable", "backup did not read back as the original");
      }
    }
  } catch (error) {
    return uncertain(error, doing);
  }

  doing = current.state === "present" ? "replace" : "create";
  try {
    if (current.state === "present") {
      fs.renameSync(paths.staging, paths.main);
      progress.staged = false;
    } else {
      fs.copyFileSync(paths.staging, paths.main, fs.constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if (current.state === "absent" && isErrno(error, "EEXIST")) {
      // A creation never reaches phase B, so nothing was moved: this call's own
      // artifacts can still be removed and the stale "absent" reported cleanly.
      const residue = removeOwnArtifacts(paths, progress);
      if (residue.length > 0) return uncertain(error, doing);
      let found: TrustedFileState | undefined;
      try {
        found = stateOf(inspect(paths.main, plan.maxBytes, "main"));
      } catch {
        found = undefined;
      }
      if (!releaseLock(paths.lock, token)) residue.push("lock");
      return attachResidue(
        failure(
          "version_mismatch",
          "file appeared while the lock was being held; it was not created by this call",
          { found: found !== undefined ? { current: found } : undefined },
        ),
        residue,
      );
    }
    return uncertain(error, doing);
  }
  let committed: Inspection;
  try {
    syncDirectory(base);
    doing = "read-back";
    committed = inspect(paths.main, plan.maxBytes, "main");
    if (committed.state === "absent" || committed.version.content.sha256 !== nextSha) {
      throw new Refused(failure("uncertain", "replaced file did not read back as written"));
    }
  } catch (error) {
    return uncertain(error, doing);
  }

  // Confirmed: leftovers here are reported, never hidden.
  const residue: TrustedFileResidue[] = [];
  if (existingBackup !== undefined) {
    try {
      fs.unlinkSync(paths.previousBackup);
    } catch {
      residue.push("previousBackup");
    }
  }
  if (current.state === "absent") {
    try {
      fs.unlinkSync(paths.staging);
    } catch {
      residue.push("staging");
    }
  }
  try {
    fs.unlinkSync(paths.journal);
  } catch {
    residue.push("journal");
  }
  if (!releaseLock(paths.lock, token)) residue.push("lock");
  return {
    ok: true,
    written: true,
    version: committed.version,
    ...(current.state === "present" ? { replaced: current.version } : {}),
    backup:
      current.state === "absent" ? "none" : existingBackup !== undefined ? "replaced" : "created",
    residue,
  };
}

async function commit(plan: CommitPlan): Promise<TrustedFileWriteResult> {
  const token = randomBytes(16).toString("hex");
  const paths = commitPaths(plan);
  const acquired = await acquireLock(paths.lock, token, plan.lockWaitMs);
  if (acquired !== "acquired") return acquired;
  const session: CommitSession = {
    progress: { staged: false, journaled: false },
    current: undefined,
  };
  try {
    return commitLocked(plan, token, session, paths);
  } catch (error) {
    // A defect inside the critical section leaves an outcome this call cannot
    // vouch for. It is reported as uncertain, never as "nothing happened", and
    // this call's own lock is still released.
    const residue: TrustedFileResidue[] = [];
    if (!releaseLock(paths.lock, token)) residue.push("lock");
    return attachResidue(uncertainReport(plan, paths, session, error, "commit"), residue);
  }
}

interface PreparedCommit {
  readonly operation: CommitPlan["operation"];
  readonly bytes: Uint8Array | undefined;
  readonly expectedCurrent: TrustedFileState;
  readonly expectedBackup: TrustedFileVersion | undefined;
}

/**
 * Shared write path: validate, handover, directory, whitelist and stale-version
 * checks all run before the lock exists, then `commit` repeats the version
 * checks inside the lock.
 */
async function runCommit<R extends WriteRequestCommon>(
  request: R,
  schema: { safeParse(value: unknown): z.ZodSafeParseResult<R> },
  prepare: (data: R) => PreparedCommit,
): Promise<TrustedFileWriteResult> {
  const parsed = schema.safeParse(request);
  if (!parsed.success) {
    return failure("invalid_input", `Invalid trusted file request: ${describeIssues(parsed.error)}`);
  }
  const data = parsed.data;
  const handover = checkHandover(data.handover);
  if (handover) return handover;
  const maxBytes = data.maxBytes ?? trustedFileMaxBytes;
  const lockWaitMs = data.lockWaitMs ?? 0;
  const planned = prepare(data);
  if (planned.bytes !== undefined && planned.bytes.byteLength > maxBytes) {
    return failure("too_large", "content exceeds the byte limit");
  }
  try {
    const directory = resolveDirectory(data.directory);
    const names = trustedFileEntryNames(data.name);
    const scanned = scanDirectory(directory.base, names);
    if (!scanned.ok) return scanned.failure;
    const policy = scanPolicy(scanned.present, false);
    if (policy) return policy;
    const current = inspect(path.join(directory.base, names.main), maxBytes, "main");
    // Inspect an existing backup for every operation, so a link or an
    // oversized backup is refused before any lock exists, not while being moved.
    const existingBackup = scanned.present.has("backup")
      ? inspect(path.join(directory.base, names.backup), maxBytes, "backup")
      : undefined;
    const backup = planned.operation === "restore" ? existingBackup : undefined;
    const bytes =
      planned.bytes ??
      (backup !== undefined && backup.state === "present" ? backup.bytes : new Uint8Array(0));
    const plan: CommitPlan = {
      operation: planned.operation,
      directory,
      names,
      maxBytes,
      lockWaitMs,
      expectedCurrent: planned.expectedCurrent,
      expectedBackup: planned.expectedBackup,
      bytes: new Uint8Array(bytes),
    };
    const mismatch = compareExpected(stateOf(current), backup, plan);
    if (mismatch) return mismatch;
    return await commit(plan);
  } catch (error) {
    return toFailure(error, "pre-flight");
  }
}

/** Reads the managed file or its backup without taking the lock. */
export async function readTrustedFile(
  request: ReadTrustedFileRequest,
): Promise<TrustedFileReadResult> {
  const parsed = readTrustedFileRequestSchema.safeParse(request);
  if (!parsed.success) {
    return failure("invalid_input", `Invalid trusted file read request: ${describeIssues(parsed.error)}`);
  }
  const { directory, name, role = "main" } = parsed.data;
  const maxBytes = parsed.data.maxBytes ?? trustedFileMaxBytes;
  try {
    const resolved = resolveDirectory(directory);
    const inspection = inspect(
      path.join(resolved.base, trustedFileEntryNames(name)[role]),
      maxBytes,
      role,
    );
    if (inspection.state === "absent") return { ok: true, state: "absent" };
    return { ok: true, state: "present", content: inspection.bytes, version: inspection.version };
  } catch (error) {
    return toFailure(error, role);
  }
}

/**
 * Creates the file (`expected.kind === "absent"`) or replaces a version the
 * caller has read. The version is checked even when the content is identical;
 * identical content with the current version is reported without writing.
 */
export async function writeTrustedFile(
  request: WriteTrustedFileRequest,
): Promise<TrustedFileWriteResult> {
  return runCommit(request, writeTrustedFileRequestSchema, (data) => ({
    operation: data.expected.kind === "absent" ? "create" : "replace",
    bytes: new Uint8Array(data.content),
    expectedCurrent:
      data.expected.kind === "absent"
        ? { state: "absent" }
        : { state: "present", version: data.expected.version },
    expectedBackup: undefined,
  }));
}

/** Puts the backup back, swapping it with the current file so the call is reversible. */
export async function restoreTrustedFile(
  request: RestoreTrustedFileRequest,
): Promise<TrustedFileRestoreResult> {
  return runCommit(request, restoreTrustedFileRequestSchema, (data) => ({
    operation: "restore" as const,
    bytes: undefined,
    expectedCurrent: { state: "present", version: data.expected.current },
    expectedBackup: data.expected.backup,
  }));
}
