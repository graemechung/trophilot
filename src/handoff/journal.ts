import * as path from "node:path";
import { z } from "zod";
import {
  readTrustedFile,
  trustedFileHandoverSchema,
  trustedFileVersionSchema,
  writeTrustedFile,
  type TrustedFileExpected,
  type TrustedFileFailure,
  type TrustedFileFailureReason,
  type TrustedFileHandover,
  type TrustedFileResidue,
} from "../trusted-file";

/**
 * Trusted storage port for the handoff core (`trophilot/handoff` journal).
 *
 * One whole-graph JSON string, owned and interpreted by the core alone, is
 * kept as a single `trophilot/trusted-file` inside a directory the caller
 * names. This layer adds no meaning to the content: it only moves the string
 * in and out under a complete version, so that a write lands only when the
 * file still holds exactly what the caller last read.
 *
 * - `read` returns the stored string and an opaque `version` string, or
 *   `data: null` with the absent version when nothing is stored yet.
 * - `write` hands that version straight back. The version carries the file's
 *   identity, metadata and content digest, so a replace is refused after any
 *   other write, even one that left the same bytes in place.
 * - The explicit handover is bound once, when the journal is created, and
 *   presented on every write; the port never discovers or vouches for a
 *   writer itself.
 * - Nothing here waits for a lock, retries, cleans up or repairs. A refusal
 *   leaves the directory as it was; an uncertain write keeps its recovery
 *   copies and stops later writes, for a person to inspect.
 * - Failures throw `HandoffJournalError`, built from the port's own
 *   vocabulary: an operation, a reason and an effect, plus the OS error class
 *   and leftover roles when there are any. Never a path, the content, a
 *   digest, the state found on disk or a raw OS error.
 */

export const handoffJournalScheme = "trophilot/handoff.journal.v1" as const;

/** Scheme of the opaque `version` string `read` hands out and `write` takes back. */
export const handoffJournalVersionScheme = "trophilot/handoff.journal-version.v1" as const;

/**
 * The one managed file. The directory passed by the caller must hold this
 * file and nothing else but the entries trusted-file derives from its name.
 */
export const handoffJournalFileName = "handoff-journal.json" as const;

export interface Journal {
  /**
   * The stored graph under the version to hand back to `write`, without
   * taking the lock. `data` is `null` and `version` the absent version when
   * nothing has been stored yet.
   */
  read(): Promise<{ version: string; data: string | null }>;
  /**
   * Stores `data` only if the file still holds exactly `version`. Resolves
   * without writing when the file already holds `data` under that version.
   * Never waits for a lock, retries or repairs; a refusal throws.
   */
  write(version: string, data: string): Promise<void>;
}

export interface CreateHandoffJournalOptions {
  /** Absolute path of the caller-owned, owner-only directory that holds only this file. */
  readonly directory: string;
  /**
   * The caller's explicit statement that the previous writer was stopped and
   * confirmed exited. Bound once here and presented on every write; a known
   * `previousWriterPid` is checked against the live process table each time.
   */
  readonly handover: TrustedFileHandover;
}

export type HandoffJournalOperation = "create" | "read" | "write";

/** A trusted-file refusal reason, or one the port adds: `residue` for a write that committed but left scheme entries behind, `undecodable` for stored bytes that are not UTF-8. */
export type HandoffJournalFailureReason = TrustedFileFailureReason | "residue" | "undecodable";

/**
 * What a failure did to the file. `none`: the file was not modified. `written`:
 * the new content is confirmed on disk, but leftovers remain and later writes
 * are refused. `uncertain`: a replace was attempted and could not be confirmed;
 * recovery copies were kept and later writes are refused.
 */
export type HandoffJournalEffect = "none" | "written" | "uncertain";

/** The only error the port throws. Redacted: see the module note. */
export class HandoffJournalError extends Error {
  readonly operation: HandoffJournalOperation;
  readonly reason: HandoffJournalFailureReason;
  readonly effect: HandoffJournalEffect;
  /** Scheme entries a call left behind because it could not remove them. */
  readonly residue: readonly TrustedFileResidue[];
  /** OS error class only; never the path or message text it was raised with. */
  declare readonly code?: string;
  declare readonly syscall?: string;

  constructor(
    operation: HandoffJournalOperation,
    reason: HandoffJournalFailureReason,
    effect: HandoffJournalEffect,
    extra: {
      readonly residue?: readonly TrustedFileResidue[];
      readonly code?: string;
      readonly syscall?: string;
    } = {},
  ) {
    super(
      effect === "written"
        ? `handoff journal ${operation} completed but leftovers remain: ${reason}`
        : `handoff journal ${operation} did not complete: ${reason}`,
    );
    this.name = "HandoffJournalError";
    this.operation = operation;
    this.reason = reason;
    this.effect = effect;
    this.residue = extra.residue ?? [];
    if (extra.code !== undefined) this.code = extra.code;
    if (extra.syscall !== undefined) this.syscall = extra.syscall;
  }
}

const journalVersionSchema = z.discriminatedUnion("state", [
  z.strictObject({ scheme: z.literal(handoffJournalVersionScheme), state: z.literal("absent") }),
  z.strictObject({
    scheme: z.literal(handoffJournalVersionScheme),
    state: z.literal("present"),
    version: trustedFileVersionSchema,
  }),
]);

type JournalVersion = z.infer<typeof journalVersionSchema>;

const optionsSchema = z.strictObject({
  directory: z
    .string()
    .min(1)
    .refine((value) => path.isAbsolute(value), "must be absolute"),
  handover: trustedFileHandoverSchema,
});

const absentVersion = JSON.stringify({
  scheme: handoffJournalVersionScheme,
  state: "absent",
}) as string;

/** A code unit that is not part of a surrogate pair; `TextEncoder` would store it as U+FFFD. */
const unpairedSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function invalidWrite(): HandoffJournalError {
  return new HandoffJournalError("write", "invalid_input", "none");
}

/** Maps a trusted-file refusal to the port's error, dropping everything but reason, effect, residue and OS class. */
function refused(operation: "read" | "write", failure: TrustedFileFailure): HandoffJournalError {
  return new HandoffJournalError(operation, failure.reason, failure.effect, {
    ...(failure.residue !== undefined ? { residue: failure.residue } : {}),
    ...(failure.cause?.code !== undefined ? { code: failure.cause.code } : {}),
    ...(failure.cause?.syscall !== undefined ? { syscall: failure.cause.syscall } : {}),
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The trusted-file expectation a version string stands for; anything but a complete version is refused. */
function expectedFrom(version: unknown): TrustedFileExpected {
  const parsed = journalVersionSchema.safeParse(typeof version === "string" ? parseJson(version) : undefined);
  if (!parsed.success) throw invalidWrite();
  return parsed.data.state === "absent"
    ? { kind: "absent" }
    : { kind: "version", version: parsed.data.version };
}

function encode(data: unknown): Uint8Array {
  if (typeof data !== "string" || unpairedSurrogate.test(data)) throw invalidWrite();
  return new TextEncoder().encode(data);
}

// Preserve U+FEFF as data. Stripping a leading BOM hides noncanonical
// bytes and can turn startup's same-data check into a backup rotation.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decode(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new HandoffJournalError("read", "undecodable", "none");
  }
}

/**
 * Creates the journal over `options.directory`. Options are validated and
 * copied here, without touching the file system; the file itself appears only
 * on the first successful write.
 */
export function createHandoffJournal(options: CreateHandoffJournalOptions): Journal {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success) throw new HandoffJournalError("create", "invalid_input", "none");
  const { directory } = parsed.data;
  const handover: TrustedFileHandover = Object.freeze({ ...parsed.data.handover });

  return Object.freeze({
    async read(): Promise<{ version: string; data: string | null }> {
      const result = await readTrustedFile({ directory, name: handoffJournalFileName });
      if (!result.ok) throw refused("read", result);
      if (result.state === "absent") return { version: absentVersion, data: null };
      const present: JournalVersion = {
        scheme: handoffJournalVersionScheme,
        state: "present",
        version: result.version,
      };
      return { version: JSON.stringify(present), data: decode(result.content) };
    },

    async write(version: string, data: string): Promise<void> {
      // Both arguments are settled before anything touches the directory.
      const expected = expectedFrom(version);
      const content = encode(data);
      const result = await writeTrustedFile({
        directory,
        name: handoffJournalFileName,
        content,
        expected,
        handover,
      });
      if (!result.ok) throw refused("write", result);
      if (result.residue.length > 0) {
        throw new HandoffJournalError("write", "residue", "written", { residue: result.residue });
      }
    },
  });
}
