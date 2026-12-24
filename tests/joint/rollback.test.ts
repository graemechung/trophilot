import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import {
  readTrustedFile,
  restoreTrustedFile,
  trustedFileEntryNames,
  writeTrustedFile,
  type TrustedFileExpected,
  type TrustedFileFailure,
  type TrustedFileFailureReason,
  type TrustedFileHandover,
  type TrustedFileReadResult,
  type TrustedFileVersion,
  type TrustedFileWriteReceipt,
  type TrustedFileWriteResult,
} from "../../src/trusted-file";
import { handoffJournalFileName } from "../../src/handoff/journal";

/**
 * Joint rollback drill, offline only: a private synthetic config directory
 * under this worktree's `.local/joint-rollback-tests`, separate from the
 * handoff journal's file and directory. This file proves only the joint
 * sequence end to end through the real trusted-file API: handover -> backup
 * -> replace -> synthetic loader rejects the candidate -> restore ->
 * original reloaded, candidate retained in `.bak`, with main/backup version
 * conflicts and an unexited previous writer each refusing to write.
 * Residue/`uncertain` stop-write behaviour is already covered by the
 * underlying tests (see tests/trusted-file.test.ts, e.g. lines 1257-1272)
 * and is not repeated.
 */

const NAME = "config.json";
const { backup: BAK } = trustedFileEntryNames(NAME);

/* --------------------------- private scratch space --------------------------- */

const repoRoot = path.resolve(import.meta.dir, "../..");
const localRoot = path.join(repoRoot, ".local");
const scratchRoot = path.join(localRoot, "joint-rollback-tests");
const dirs: string[] = [];

function openScratchRoot(): void {
  const relative = path.relative(repoRoot, scratchRoot);
  if (path.isAbsolute(relative) || relative !== path.join(".local", "joint-rollback-tests")) {
    throw new Error("scratch directory must stay inside this worktree's .local");
  }
  if (fs.realpathSync(process.cwd()) !== fs.realpathSync(repoRoot)) {
    throw new Error(`run from the worktree root ${repoRoot}; the working directory is ${process.cwd()}`);
  }
  for (const dir of [localRoot, scratchRoot]) {
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${dir} must be a real directory`);
    } catch (error) {
      if ((error as { readonly code?: unknown }).code !== "ENOENT") throw error;
      fs.mkdirSync(dir, { mode: 0o700 });
    }
  }
  if ((fs.lstatSync(scratchRoot).mode & 0o077) !== 0) {
    throw new Error("joint rollback scratch directory must be owner-only");
  }
}

beforeAll(openScratchRoot);

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(scratchRoot, "case-"));
  dirs.push(dir);
  return dir;
}

function entries(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

/** Raw bytes of every entry, to prove a refused call wrote nothing. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of entries(dir)) out[name] = fs.readFileSync(path.join(dir, name)).toString("base64");
  return out;
}

/* --------------------------------- helpers --------------------------------- */

const HANDOVER: TrustedFileHandover = { previousWriterExited: true };

type PresentRead = Extract<Awaited<ReturnType<typeof readTrustedFile>>, { state: "present" }>;

async function readOk(dir: string, role: "main" | "backup" = "main"): Promise<PresentRead> {
  const result = await readTrustedFile({ directory: dir, name: NAME, role });
  if (!result.ok || result.state !== "present") throw new Error(`read failed: ${JSON.stringify(result)}`);
  return result;
}

function expectFailure(
  result: TrustedFileWriteResult | TrustedFileReadResult,
  reason: TrustedFileFailureReason,
): TrustedFileFailure {
  expect(result.ok).toBe(false);
  const failure = result as unknown as TrustedFileFailure;
  expect(failure.reason).toBe(reason);
  return failure;
}

async function writeOk(
  dir: string,
  content: Buffer,
  expected: TrustedFileExpected,
): Promise<TrustedFileWriteReceipt> {
  const result = await writeTrustedFile({
    directory: dir,
    name: NAME,
    content: new Uint8Array(content),
    expected,
    handover: HANDOVER,
  });
  if (!result.ok) throw new Error(`write failed: ${JSON.stringify(result)}`);
  return result;
}

function writeAttempt(
  dir: string,
  content: Buffer,
  version: TrustedFileVersion,
  handover?: TrustedFileHandover,
): Promise<TrustedFileWriteResult> {
  return writeTrustedFile({
    directory: dir,
    name: NAME,
    content: new Uint8Array(content),
    expected: { kind: "version", version },
    ...(handover !== undefined ? { handover } : {}),
  });
}

async function restoreOk(
  dir: string,
  current: TrustedFileVersion,
  backup: TrustedFileVersion,
): Promise<TrustedFileWriteReceipt> {
  const result = await restoreTrustedFile({
    directory: dir,
    name: NAME,
    expected: { current, backup },
    handover: HANDOVER,
  });
  if (!result.ok) throw new Error(`restore failed: ${JSON.stringify(result)}`);
  return result;
}

function rawEquals(dir: string, entry: string, expected: Buffer): void {
  expect(fs.readFileSync(path.join(dir, entry)).equals(expected)).toBe(true);
}

/* ------------------------------ synthetic loader ------------------------------ */

const syntheticConfigSchema = z.strictObject({
  format: z.literal("synthetic-config.v1"),
  setting: z.string().min(1),
});
type SyntheticConfig = z.infer<typeof syntheticConfigSchema>;

function configBytes(setting: string, format = "synthetic-config.v1"): Buffer {
  return Buffer.from(`${JSON.stringify({ format, setting })}\n`, "utf8");
}

/** Stand-in for a real config loader: accepts only the v1 synthetic format. */
function loadSyntheticConfig(bytes: Uint8Array): SyntheticConfig {
  return syntheticConfigSchema.parse(JSON.parse(new TextDecoder().decode(bytes)) as unknown);
}

/* ------------------------- previous writer (reused fixture) ------------------------- */

function spawnLegacyProcess(dir: string) {
  return Bun.spawn(
    [process.execPath, "run", path.join(repoRoot, "tests", "fixtures", "legacy-writer.ts"), dir, NAME, "unlocked", "60000"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
}

type FixtureProcess = ReturnType<typeof spawnLegacyProcess>;
const procs: FixtureProcess[] = [];

/**
 * Reuses tests/fixtures/legacy-writer.ts. A 60s interval keeps its writes out
 * of this drill (the active-writer rewriting case lives in
 * trusted-file.test.ts); what matters here is a genuinely live pid.
 */
function spawnLegacyWriter(dir: string): { proc: FixtureProcess; ready: Promise<number> } {
  const proc = spawnLegacyProcess(dir);
  procs.push(proc);
  const ready = (async (): Promise<number> => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value);
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        if (line.startsWith("ready ")) return Number(line.slice("ready ".length));
      }
    }
    throw new Error("legacy writer exited before reporting ready");
  })();
  return { proc, ready };
}

afterEach(async () => {
  for (const proc of procs) {
    try {
      proc.kill();
    } catch {
      // Already gone.
    }
    await proc.exited;
  }
  procs.length = 0;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

/* ----------------------------------- drill ----------------------------------- */

describe("joint rollback drill", () => {
  test("candidate rejected by the loader rolls back to the original and .bak retains the candidate", async () => {
    const dir = makeDir();

    // Private synthetic config, separate from the handoff journal.
    expect(NAME).not.toBe(handoffJournalFileName);
    expect(fs.existsSync(path.join(dir, handoffJournalFileName))).toBe(false);
    expect(path.dirname(dir)).toBe(scratchRoot);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

    const original = configBytes("original");
    const candidate = configBytes("candidate", "synthetic-config.v2");

    expect(await readTrustedFile({ directory: dir, name: NAME })).toEqual({ ok: true, state: "absent" });

    const created = await writeOk(dir, original, { kind: "absent" });
    expect(created).toMatchObject({ written: true, backup: "none", residue: [] });
    expect(entries(dir)).toEqual([NAME]);
    const originalRead = await readOk(dir);
    expect(Buffer.from(originalRead.content).equals(original)).toBe(true);
    expect(loadSyntheticConfig(originalRead.content)).toEqual({
      format: "synthetic-config.v1",
      setting: "original",
    });

    // Backup + replace: main holds the candidate, .bak the original bytes.
    const replaced = await writeOk(dir, candidate, { kind: "version", version: created.version });
    expect(replaced).toMatchObject({ written: true, backup: "created", residue: [] });
    expect(replaced.replaced).toEqual(created.version);
    const candidateRead = await readOk(dir);
    const backupRead = await readOk(dir, "backup");
    expect(candidateRead.version).toEqual(replaced.version);
    expect(Buffer.from(candidateRead.content).equals(candidate)).toBe(true);
    expect(Buffer.from(backupRead.content).equals(original)).toBe(true);

    // No residue from the write, then the synthetic loader reads back and rejects it.
    expect(entries(dir)).toEqual([NAME, BAK].sort());
    expect(() => loadSyntheticConfig(candidateRead.content)).toThrow();

    // A stale main version refuses the rollback and writes nothing.
    const beforeConflicts = snapshot(dir);
    const staleCurrent = expectFailure(
      await restoreTrustedFile({
        directory: dir,
        name: NAME,
        expected: { current: created.version, backup: backupRead.version },
        handover: HANDOVER,
      }),
      "version_mismatch",
    );
    expect(staleCurrent.found?.current).toEqual({ state: "present", version: candidateRead.version });
    expect(snapshot(dir)).toEqual(beforeConflicts);
    expect((await readOk(dir)).version).toEqual(candidateRead.version);
    expect((await readOk(dir, "backup")).version).toEqual(backupRead.version);

    // A stale backup version likewise refuses and writes nothing.
    const staleBackup = expectFailure(
      await restoreTrustedFile({
        directory: dir,
        name: NAME,
        expected: { current: candidateRead.version, backup: candidateRead.version },
        handover: HANDOVER,
      }),
      "version_mismatch",
    );
    expect(staleBackup.found?.backup).toEqual({ state: "present", version: backupRead.version });
    expect(snapshot(dir)).toEqual(beforeConflicts);
    expect((await readOk(dir)).version).toEqual(candidateRead.version);
    expect((await readOk(dir, "backup")).version).toEqual(backupRead.version);

    // Restore: the original is main again and loads; .bak retains the candidate.
    const restored = await restoreOk(dir, candidateRead.version, backupRead.version);
    expect(restored).toMatchObject({ written: true, backup: "replaced", residue: [] });
    expect(restored.replaced).toEqual(candidateRead.version);
    const reloaded = await readOk(dir);
    expect(Buffer.from(reloaded.content).equals(original)).toBe(true);
    expect(loadSyntheticConfig(reloaded.content)).toEqual({
      format: "synthetic-config.v1",
      setting: "original",
    });
    const retained = await readOk(dir, "backup");
    expect(Buffer.from(retained.content).equals(candidate)).toBe(true);
    expect(entries(dir)).toEqual([NAME, BAK].sort());
  });

  test("an unexited previous writer cannot replace the file; confirmed exit hands over", async () => {
    const dir = makeDir();
    const original = configBytes("before-handover");
    const after = configBytes("after-handover");
    const created = await writeOk(dir, original, { kind: "absent" });

    const { proc, ready } = spawnLegacyWriter(dir);
    const pid = await ready;
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(() => process.kill(pid, 0)).not.toThrow();

    const before = snapshot(dir);

    // No attestation at all.
    expectFailure(await writeAttempt(dir, after, created.version), "handover_missing");
    expect(snapshot(dir)).toEqual(before);

    // Attested, but the named previous writer is still alive.
    const alive = expectFailure(
      await writeAttempt(dir, after, created.version, { previousWriterExited: true, previousWriterPid: pid }),
      "previous_writer_alive",
    );
    expect(alive.detail).toBe("alive");
    expect(snapshot(dir)).toEqual(before);
    expect((await readOk(dir)).version).toEqual(created.version);

    // Confirmed exit, then the handover write lands with the original backed up.
    proc.stdin.write("stop\n");
    proc.stdin.flush();
    expect(await proc.exited).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();

    const settled = await readOk(dir);
    const taken = await writeAttempt(dir, after, settled.version, {
      previousWriterExited: true,
      previousWriterPid: pid,
    });
    if (!taken.ok) throw new Error(`handover write failed: ${JSON.stringify(taken)}`);
    expect(taken).toMatchObject({ written: true, backup: "created", residue: [] });
    rawEquals(dir, NAME, after);
    rawEquals(dir, BAK, original);
    expect(entries(dir)).toEqual([NAME, BAK].sort());
  });
});
