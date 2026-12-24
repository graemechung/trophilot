import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type * as TrustedFile from "../src/trusted-file";

/**
 * Offline only, and inside this worktree only: every directory is created
 * fresh under the repo's own `.local` (never the system temp dir), every
 * "other process" is a fixture child, and every fault is injected from this
 * file by wrapping `node:fs` before the module under test is imported.
 * Nothing touches a real configuration, session, credential or quota.
 */

/* ---------------- test-side fault injection over node:fs ---------------- */

interface Fault {
  /** `node:fs` function name. */
  readonly fn: string;
  /** Basename of a path argument, or of the path an fd argument was opened with. */
  readonly touching?: string;
  /** Throw an error with this code before calling through. */
  readonly throwCode?: string;
  readonly syscall?: string;
  /** Run after calling through; may throw to simulate "applied but reported failed". */
  readonly after?: (args: readonly unknown[]) => void;
  /** Replace the result: receives the arguments and a function that calls through. */
  readonly instead?: (args: readonly unknown[], call: () => unknown) => unknown;
  readonly times?: number;
}

interface ArmedFault extends Fault {
  left: number;
}

interface Call {
  readonly fn: string;
  readonly files: string[];
}

const injection = {
  armed: [] as ArmedFault[],
  calls: [] as Call[],
  fds: new Map<number, string>(),
};

function arm(fault: Fault): void {
  injection.armed.push({ ...fault, left: fault.times ?? Number.POSITIVE_INFINITY });
}

function disarm(): void {
  injection.armed = [];
}

function resetTrace(): void {
  injection.calls = [];
}

function callsTouching(file: string): Call[] {
  return injection.calls.filter((call) => call.files.includes(file));
}

const mutating = new Set(["writeSync", "renameSync", "copyFileSync", "unlinkSync", "fsyncSync", "ftruncateSync", "mkdirSync", "linkSync"]);

/** Calls that create, change or remove a file; reads are excluded. */
function writesTouching(file: string): Call[] {
  return callsTouching(file).filter((call) => mutating.has(call.fn));
}

function consume(fault: ArmedFault): void {
  fault.left -= 1;
  if (fault.left <= 0) injection.armed = injection.armed.filter((f) => f !== fault);
}

function injectedError(code: string, syscall: string): Error {
  return Object.assign(new Error(`injected ${code}`), { code, syscall });
}

/** A bigint stat with some fields overridden, keeping its prototype methods. */
function patchedStats(stats: object, patch: Record<string, unknown>): object {
  return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, patch);
}

mock.module(
  "node:fs",
  () =>
    new Proxy(fs, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        const fn = String(property);
        return function (...args: unknown[]): unknown {
          const files: string[] = [];
          for (const arg of args) {
            if (typeof arg === "string" && arg.includes("/")) {
              files.push(path.basename(arg));
            } else if (typeof arg === "number" && injection.fds.has(arg)) {
              files.push(path.basename(injection.fds.get(arg) as string));
            }
          }
          injection.calls.push({ fn, files });
          const fault = injection.armed.find(
            (f) => f.fn === fn && (f.touching === undefined || files.includes(f.touching)),
          );
          if (fault && fault.throwCode !== undefined) {
            consume(fault);
            throw injectedError(fault.throwCode, fault.syscall ?? fn.replace(/Sync$/, ""));
          }
          const call = (): unknown => (value as (...a: unknown[]) => unknown).apply(target, args);
          if (fault && fault.instead !== undefined) {
            consume(fault);
            return fault.instead(args, call);
          }
          const result = call();
          if (fn === "openSync" && typeof args[0] === "string" && typeof result === "number") {
            injection.fds.set(result, args[0]);
          }
          if (fn === "closeSync" && typeof args[0] === "number") {
            injection.fds.delete(args[0]);
          }
          if (fault && fault.throwCode === undefined) {
            consume(fault);
            fault.after?.(args);
          }
          return result;
        };
      },
    }),
);

const trusted = await import("../src/trusted-file");
const {
  readTrustedFile,
  writeTrustedFile,
  restoreTrustedFile,
  trustedFileEntryNames,
  trustedFileMaxBytes,
} = trusted;

type Failure = TrustedFile.TrustedFileFailure;
type Receipt = TrustedFile.TrustedFileWriteReceipt;
type Version = TrustedFile.TrustedFileVersion;
type WriteResult = TrustedFile.TrustedFileWriteResult;

/* ------------------------------- helpers ------------------------------- */

const NAME = "presets.json";
const BAK = `${NAME}.bak`;
const TMP = `${NAME}.tmp`;
const LOCK = `${NAME}.lock`;
const JOURNAL = `${NAME}.journal`;
const PREV = `${NAME}.prev`;
const HANDOVER = { previousWriterExited: true as const };
/** This file lives in `<worktree>/tests`, so the worktree root is exactly one level up. */
const repoRoot = path.resolve(import.meta.dir, "..");
const localRoot = path.join(repoRoot, ".local");
const scratchName = "trusted-file-tests";
/** Dedicated owner-only scratch directory inside the worktree, whatever TMPDIR says. */
const scratchRoot = path.join(localRoot, scratchName);
const dirs: string[] = [];

function spawnFixtureProcess(script: string, args: string[]) {
  return Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "fixtures", script), ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

type FixtureProcess = ReturnType<typeof spawnFixtureProcess>;
const procs: FixtureProcess[] = [];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Before creating any fixture, pin the root against
 * the working directory, and both the root and `.local` must be real
 * directories. `.local` is created when missing and otherwise neither its
 * mode is assumed nor changed; only the dedicated scratch directory is
 * required to be owner-only. Nothing above the worktree root is inspected,
 * created or changed.
 */
function openScratchRoot(): void {
  const expected = path.join(".local", scratchName);
  const relative = path.relative(repoRoot, scratchRoot);
  if (path.isAbsolute(relative) || relative !== expected) {
    throw new Error(`scratch directory must be ${expected} inside the worktree, got ${relative}`);
  }
  const root = fs.realpathSync(process.cwd());
  if (root !== fs.realpathSync(repoRoot)) {
    throw new Error(`run from the worktree root ${repoRoot}; the working directory is ${process.cwd()}`);
  }
  const worktree = fs.lstatSync(repoRoot);
  if (worktree.isSymbolicLink() || !worktree.isDirectory()) {
    throw new Error("worktree root must be a real directory");
  }
  let local: fs.Stats;
  try {
    local = fs.lstatSync(localRoot);
  } catch (error) {
    if ((error as { readonly code?: unknown }).code !== "ENOENT") throw error;
    fs.mkdirSync(localRoot, { recursive: true });
    local = fs.lstatSync(localRoot);
  }
  if (local.isSymbolicLink() || !local.isDirectory() || fs.realpathSync(localRoot) !== localRoot) {
    throw new Error(".local must be a real directory inside the worktree");
  }
  let scratch: fs.Stats;
  try {
    scratch = fs.lstatSync(scratchRoot);
  } catch (error) {
    if ((error as { readonly code?: unknown }).code !== "ENOENT") throw error;
    fs.mkdirSync(scratchRoot, { mode: 0o700 });
    scratch = fs.lstatSync(scratchRoot);
  }
  if (scratch.isSymbolicLink() || !scratch.isDirectory() || (scratch.mode & 0o077) !== 0) {
    throw new Error(`${expected} must be an owner-only directory`);
  }
}

beforeAll(openScratchRoot);

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(scratchRoot, "case-"));
  dirs.push(dir);
  return dir;
}

function file(dir: string, entry: string = NAME): string {
  return path.join(dir, entry);
}

/** Legacy-style plain write, as a previous writer would leave a file. */
function seed(dir: string, content: string | Buffer, entry: string = NAME): void {
  fs.writeFileSync(file(dir, entry), content);
}

function entries(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

/** Names, modes and full contents of every entry, to prove nothing was touched. */
function snapshot(dir: string): Array<{ name: string; mode: number; content: string }> {
  return entries(dir).map((name) => ({
    name,
    mode: fs.statSync(file(dir, name)).mode & 0o777,
    content: fs.readFileSync(file(dir, name)).toString("base64"),
  }));
}

function text(dir: string, entry: string = NAME): string {
  return fs.readFileSync(file(dir, entry), "utf8");
}

function sha(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** A schema-valid version for requests that must pass validation before being refused. */
function sampleVersion(): Version {
  return {
    scheme: "trophilot/trusted-file.version.v1",
    identity: { dev: "1", ino: "1" },
    metadata: { size: 1, mode: 0o600, mtimeNs: "1" },
    content: { sha256: sha("x") },
  };
}

function bytesOf(content: string): Buffer {
  return Buffer.from(content, "utf8");
}

function utf8(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

function expectFailure(
  result: WriteResult | TrustedFile.TrustedFileReadResult,
  reason: TrustedFile.TrustedFileFailureReason,
): Failure {
  expect(result.ok).toBe(false);
  const failure = result as unknown as Failure;
  expect(failure.reason).toBe(reason);
  return failure;
}

type PresentRead = Extract<Awaited<ReturnType<typeof readTrustedFile>>, { state: "present" }>;

async function readOk(dir: string, role: "main" | "backup" = "main"): Promise<PresentRead> {
  const result = await readTrustedFile({ directory: dir, name: NAME, role });
  if (!result.ok || result.state !== "present") {
    throw new Error(`read failed: ${JSON.stringify(result)}`);
  }
  return result;
}

/** Retries while a legacy writer is rewriting the file. */
async function readStable(dir: string): Promise<PresentRead> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const result = await readTrustedFile({ directory: dir, name: NAME });
    if (result.ok && result.state === "present") return result;
    if (!result.ok && result.reason !== "unstable") {
      throw new Error(`read failed: ${JSON.stringify(result)}`);
    }
    await delay(5);
  }
  throw new Error("file never became stable");
}

function createResult(dir: string, content: string, extra: { maxBytes?: number } = {}): Promise<WriteResult> {
  return writeTrustedFile({
    directory: dir,
    name: NAME,
    content: bytesOf(content),
    expected: { kind: "absent" },
    handover: HANDOVER,
    ...extra,
  });
}

function replaceResult(dir: string, content: string, expected: Version, extra: { maxBytes?: number } = {}): Promise<WriteResult> {
  return writeTrustedFile({
    directory: dir,
    name: NAME,
    content: bytesOf(content),
    expected: { kind: "version", version: expected },
    handover: HANDOVER,
    ...extra,
  });
}

async function createOk(dir: string, content: string): Promise<Receipt> {
  const result = await createResult(dir, content);
  if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result)}`);
  return result;
}

async function replaceOk(dir: string, content: string, expected: Version): Promise<Receipt> {
  const result = await replaceResult(dir, content, expected);
  if (!result.ok) throw new Error(`replace failed: ${JSON.stringify(result)}`);
  return result;
}

/** Create v1, replace with v2: the directory holds the file and one backup. */
async function seededWithBackup(dir: string): Promise<Receipt> {
  const first = await createOk(dir, "v1");
  return replaceOk(dir, "v2", first.version);
}

/** What a person does after a stopped write: drop its staging and journal, put the displaced backup back. */
function clearStoppedWrite(dir: string): void {
  for (const entry of [TMP, JOURNAL]) fs.rmSync(file(dir, entry), { force: true });
  if (fs.existsSync(file(dir, PREV))) {
    fs.rmSync(file(dir, BAK), { force: true });
    fs.renameSync(file(dir, PREV), file(dir, BAK));
  }
}

function restore(dir: string, current: Version, backup: Version, handover: typeof HANDOVER | undefined = HANDOVER) {
  return restoreTrustedFile({ directory: dir, name: NAME, expected: { current, backup }, handover });
}

class LineReader {
  private lines: string[] = [];
  private buffer = "";
  private listeners: Array<(line: string) => void> = [];
  closed = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    void (async () => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          this.buffer += decoder.decode(value);
          const parts = this.buffer.split("\n");
          this.buffer = parts.pop() ?? "";
          for (const raw of parts) {
            const line = raw.trim();
            if (!line) continue;
            this.lines.push(line);
            for (const listener of [...this.listeners]) listener(line);
          }
        }
      } finally {
        this.closed = true;
        for (const listener of [...this.listeners]) listener("");
      }
    })();
  }

  waitFor(match: (line: string) => boolean, timeoutMs = 10_000): Promise<string> {
    const existing = this.lines.find(match);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const listener = (line: string): void => {
        if (match(line)) {
          off();
          clearTimeout(timer);
          resolve(line);
        } else if (line === "" && this.closed) {
          off();
          clearTimeout(timer);
          reject(new Error("fixture exited before it reported"));
        }
      };
      const off = (): void => {
        this.listeners = this.listeners.filter((l) => l !== listener);
      };
      const timer = setTimeout(() => {
        off();
        reject(new Error("timed out waiting for the fixture"));
      }, timeoutMs);
      this.listeners.push(listener);
    });
  }

  /** Highest "wrote <n>" sequence reported so far. */
  wroteSoFar(): number {
    return this.lines.reduce((max, line) => {
      const match = /^wrote (\d+)$/.exec(line);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
  }
}

interface Fixture {
  readonly proc: FixtureProcess;
  readonly reader: LineReader;
}

function spawnFixture(script: string, args: string[]): Fixture {
  const proc = spawnFixtureProcess(script, args);
  procs.push(proc);
  return { proc, reader: new LineReader(proc.stdout) };
}

function send(fixture: Fixture, line: string): void {
  fixture.proc.stdin.write(`${line}\n`);
  fixture.proc.stdin.flush();
}

/** "ready <pid>" / "held <token>" → the payload after the first space. */
function payload(line: string): string {
  return line.slice(line.indexOf(" ") + 1);
}

afterEach(async () => {
  disarm();
  resetTrace();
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

/* ------------------------------ scratch space ------------------------------ */

describe("scratch space", () => {
  test("is a dedicated owner-only directory inside this worktree, never above its root", () => {
    const dir = makeDir();
    const root = fs.realpathSync(process.cwd());
    expect(fs.realpathSync(repoRoot)).toBe(root);
    expect(path.dirname(dir)).toBe(scratchRoot);
    expect(path.relative(root, dir)).toBe(path.join(".local", scratchName, path.basename(dir)));
    expect(path.relative(root, dir).startsWith("..")).toBe(false);
    expect(fs.lstatSync(scratchRoot).isSymbolicLink()).toBe(false);
    expect(fs.statSync(scratchRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });
});

/* --------------------------------- names -------------------------------- */

describe("trusted file names", () => {
  test("accepts portable names and refuses reserved, relative or oversized ones", async () => {
    for (const valid of ["a", "state.json", "A1._-x", "x".repeat(64), "a.bak.json"]) {
      expect(trusted.isTrustedFileName(valid)).toBe(true);
    }
    const dir = makeDir();
    for (const invalid of [
      "",
      ".hidden",
      "a/b",
      "..",
      "a b",
      "x".repeat(65),
      "ünïcode",
      "-lead",
      "_lead",
      BAK,
      "x.tmp",
      "y.lock",
      "z.journal",
      "w.prev",
      // Reserved suffixes in any letter case, as a case-insensitive filesystem would fold them.
      "STATE.BAK",
      "x.Tmp",
      "y.LOCK",
      "Z.Journal",
      "w.PrEv",
    ]) {
      expect(trusted.isTrustedFileName(invalid)).toBe(false);
      expectFailure(await readTrustedFile({ directory: dir, name: invalid }), "invalid_input");
    }
  });

  test("derived names never collide across files or roles", () => {
    const names = ["a", "a.b", "a.json", "a.json.bak.json", "b.tmp.json", "a-b_c.d"];
    const seen = new Map<string, string>();
    for (const name of names) {
      expect(seen.has(name)).toBe(false);
      seen.set(name, `main of ${name}`);
      for (const [role, entry] of Object.entries(trustedFileEntryNames(name))) {
        if (role === "main") continue;
        expect(seen.has(entry)).toBe(false);
        seen.set(entry, `${role} of ${name}`);
      }
    }
    expect(trustedFileEntryNames("a")).toEqual({
      main: "a",
      backup: "a.bak",
      staging: "a.tmp",
      lock: "a.lock",
      journal: "a.journal",
      previousBackup: "a.prev",
    });
  });

  test("requests are strict and limits are capped", async () => {
    const dir = makeDir();
    const base = {
      directory: dir,
      name: NAME,
      content: bytesOf("x"),
      expected: { kind: "absent" as const },
      handover: HANDOVER,
    };
    expectFailure(await readTrustedFile({ directory: "relative/dir", name: NAME }), "invalid_input");
    expectFailure(await writeTrustedFile({ ...base, directory: "" }), "invalid_input");
    expectFailure(await writeTrustedFile({ ...base, maxBytes: trustedFileMaxBytes + 1 }), "invalid_input");
    expectFailure(await writeTrustedFile({ ...base, maxBytes: 0 }), "invalid_input");
    expectFailure(await writeTrustedFile({ ...base, lockWaitMs: 10_001 }), "invalid_input");
    expectFailure(
      await writeTrustedFile({ ...base, extra: true } as unknown as TrustedFile.WriteTrustedFileRequest),
      "invalid_input",
    );
    expectFailure(
      await writeTrustedFile({
        ...base,
        handover: { previousWriterExited: false } as unknown as TrustedFile.TrustedFileHandover,
      }),
      "invalid_input",
    );
    expectFailure(
      await writeTrustedFile({
        ...base,
        expected: { kind: "version", version: { scheme: "other" } } as unknown as TrustedFile.TrustedFileExpected,
      }),
      "invalid_input",
    );
    expect(entries(dir)).toEqual([]);
  });
});

/* --------------------------------- read --------------------------------- */

describe("readTrustedFile", () => {
  test("reports absent and present with a content-bound version", async () => {
    const dir = makeDir();
    expect(await readTrustedFile({ directory: dir, name: NAME })).toEqual({ ok: true, state: "absent" });
    seed(dir, "secret payload");
    const result = await readOk(dir);
    expect(utf8(result.content)).toBe("secret payload");
    expect(result.version.scheme).toBe("trophilot/trusted-file.version.v1");
    expect(result.version.metadata.size).toBe(14);
    expect(result.version.content.sha256).toBe(sha("secret payload"));
    expect(result.version.identity).toEqual({
      dev: expect.stringMatching(/^\d+$/),
      ino: expect.stringMatching(/^\d+$/),
    });
    expect((await readOk(dir)).version).toEqual(result.version);
    expect(await readTrustedFile({ directory: dir, name: NAME, role: "backup" })).toEqual({ ok: true, state: "absent" });
  });

  test("version covers identity, metadata and content", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "same");
    expect((await readOk(dir)).version).toEqual(created.version);
    expectFailure(
      await writeTrustedFile({
        directory: dir,
        name: NAME,
        content: bytesOf("same"),
        expected: { kind: "version", version: created.version },
        handover: HANDOVER,
        maxBytes: 1,
      }),
      "too_large",
    );
    fs.chmodSync(file(dir), 0o644);
    const afterMode = await readOk(dir);
    expect(afterMode.version.identity).toEqual(created.version.identity);
    expect(afterMode.version.content).toEqual(created.version.content);
    expect(afterMode.version.metadata.mode).toBe(0o644);
    expectFailure(await replaceResult(dir, "same", created.version), "version_mismatch");
    const now = new Date(2000, 0, 1);
    fs.utimesSync(file(dir), now, now);
    const afterTime = await readOk(dir);
    expect(afterTime.version.content).toEqual(created.version.content);
    expect(afterTime.version.metadata.mtimeNs).not.toBe(created.version.metadata.mtimeNs);
    expectFailure(await replaceResult(dir, "same", afterMode.version), "version_mismatch");
  });

  test("refuses links, non-regular files and oversized content", async () => {
    const dir = makeDir();
    const elsewhere = makeDir();
    seed(elsewhere, "target");
    fs.symlinkSync(file(elsewhere), file(dir));
    expect(expectFailure(await readTrustedFile({ directory: dir, name: NAME }), "not_regular").detail).toBe("symlink");
    fs.rmSync(file(dir));
    fs.mkdirSync(file(dir));
    expect(expectFailure(await readTrustedFile({ directory: dir, name: NAME }), "not_regular").detail).toBe("directory");
    fs.rmdirSync(file(dir));
    fs.linkSync(file(elsewhere), file(dir));
    expect(expectFailure(await readTrustedFile({ directory: dir, name: NAME }), "not_regular").detail).toBe("hardlink");
    fs.rmSync(file(dir));
    seed(dir, "12345");
    expectFailure(await readTrustedFile({ directory: dir, name: NAME, maxBytes: 4 }), "too_large");
    seed(dir, Buffer.alloc(trustedFileMaxBytes));
    expect((await readTrustedFile({ directory: dir, name: NAME })).ok).toBe(true);
    seed(dir, Buffer.alloc(trustedFileMaxBytes + 1));
    expectFailure(await readTrustedFile({ directory: dir, name: NAME }), "too_large");
  });

  test("refuses directories that are missing, not directories or not owner-only", async () => {
    const dir = makeDir();
    expectFailure(await readTrustedFile({ directory: file(dir, "missing"), name: NAME }), "unsafe_directory");
    seed(dir, "not a directory", "plain");
    expectFailure(await readTrustedFile({ directory: file(dir, "plain"), name: NAME }), "unsafe_directory");
    const shared = makeDir();
    fs.chmodSync(shared, 0o755);
    expect(expectFailure(await readTrustedFile({ directory: shared, name: NAME }), "unsafe_directory").detail).toBe("not private");
    expectFailure(
      await writeTrustedFile({ directory: shared, name: NAME, content: bytesOf("x"), expected: { kind: "absent" }, handover: HANDOVER }),
      "unsafe_directory",
    );
    expect(entries(shared)).toEqual([]);
  });

  test("refuses a directory named through a symbolic link, accepts one below a linked ancestor", async () => {
    const parent = makeDir();
    const real = file(parent, "real");
    const nested = file(real, "nested");
    fs.mkdirSync(real, { mode: 0o700 });
    fs.mkdirSync(nested, { mode: 0o700 });
    const outer = makeDir();
    const link = file(outer, "link");
    fs.symlinkSync(real, link);

    const write = (directory: string) =>
      writeTrustedFile({ directory, name: NAME, content: bytesOf("x"), expected: { kind: "absent" }, handover: HANDOVER });
    expect(expectFailure(await readTrustedFile({ directory: link, name: NAME }), "unsafe_directory").detail).toBe("symlink");
    expect(expectFailure(await write(link), "unsafe_directory").detail).toBe("symlink");
    expect(
      expectFailure(
        await restoreTrustedFile({ directory: link, name: NAME, expected: { current: sampleVersion(), backup: sampleVersion() }, handover: HANDOVER }),
        "unsafe_directory",
      ).detail,
    ).toBe("symlink");
    expect(entries(real)).toEqual(["nested"]);

    // An ancestor link is only a way of naming the directory; the directory itself is plain.
    const throughAncestor = path.join(link, "nested");
    expect(await readTrustedFile({ directory: throughAncestor, name: NAME })).toEqual({ ok: true, state: "absent" });
    expect((await write(throughAncestor)).ok).toBe(true);
    expect(entries(nested)).toEqual([NAME]);
  });

  test("refuses a directory owned by another user", async () => {
    const dir = makeDir();
    const base = path.basename(dir);
    arm({
      fn: "lstatSync",
      touching: base,
      instead: (_args, call) => patchedStats(call() as object, { uid: BigInt(process.getuid!()) + 1n }),
    });
    expect(expectFailure(await readTrustedFile({ directory: dir, name: NAME }), "unsafe_directory").detail).toBe("not owner");
    expect(
      expectFailure(
        await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("x"), expected: { kind: "absent" }, handover: HANDOVER }),
        "unsafe_directory",
      ).detail,
    ).toBe("not owner");
    expect(entries(dir)).toEqual([]);
  });

  test("reports a file that changes while it is being read as unstable", async () => {
    const dir = makeDir();
    seed(dir, "short");
    arm({ fn: "readSync", touching: NAME, after: () => seed(dir, "a longer replacement") });
    expectFailure(await readTrustedFile({ directory: dir, name: NAME }), "unstable");
  });
});

/* --------------------------------- write -------------------------------- */

describe("writeTrustedFile", () => {
  test("creation requires absence and leaves only the file", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "v1");
    expect(text(dir)).toBe("v1");
    expect(fs.statSync(file(dir)).mode & 0o777).toBe(0o600);
    expect(entries(dir)).toEqual([NAME]);
    expect(created).toMatchObject({ ok: true, written: true, backup: "none", residue: [] });
    expect(created.replaced).toBeUndefined();
    expect((await readOk(dir)).version).toEqual(created.version);

    seed(dir, "legacy");
    const legacy = await readOk(dir);
    const refused = expectFailure(await createResult(dir, "v2"), "version_mismatch");
    expect(refused.found?.current).toEqual({ state: "present", version: legacy.version });
    expect(text(dir)).toBe("legacy");
    expect(entries(dir)).toEqual([NAME]);
  });

  test("replacement backs up first, checks the version even for equal content, and skips equal content", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "v1");
    const second = await replaceOk(dir, "v2", created.version);
    expect(second).toMatchObject({ ok: true, written: true, backup: "created", residue: [] });
    expect(second.replaced).toEqual(created.version);
    expect(text(dir)).toBe("v2");
    expect(text(dir, BAK)).toBe("v1");
    expect(entries(dir)).toEqual([NAME, BAK]);

    const stale = expectFailure(await replaceResult(dir, "v2", created.version), "version_mismatch");
    expect(stale.found?.current).toEqual({ state: "present", version: second.version });

    resetTrace();
    const unchanged = await replaceOk(dir, "v2", second.version);
    expect(unchanged).toMatchObject({ ok: true, written: false, backup: "retained", residue: [] });
    expect(unchanged.version).toEqual(second.version);
    expect(writesTouching(TMP)).toEqual([]);
    expect(writesTouching(BAK)).toEqual([]);
    expect(writesTouching(NAME)).toEqual([]);
    expect((await readOk(dir)).version).toEqual(second.version);
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("rotates the older backup out only after the new one is confirmed", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const third = await replaceOk(dir, "v3", second.version);
    expect(third.backup).toBe("replaced");
    expect(text(dir)).toBe("v3");
    expect(text(dir, BAK)).toBe("v2");
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("re-checks the version inside the lock and releases the lock when the file changed", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    arm({ fn: "openSync", touching: LOCK, after: () => seed(dir, "v2 but touched") });
    const refused = expectFailure(await replaceResult(dir, "v3", second.version), "version_mismatch");
    expect(refused.found?.current?.state).toBe("present");
    expect(text(dir)).toBe("v2 but touched");
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("stale versions are refused before a lock is even created", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    resetTrace();
    expectFailure(
      await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("v3"), expected: { kind: "version", version: { ...second.version, content: { sha256: sha("other") } } }, handover: HANDOVER }),
      "version_mismatch",
    );
    expect(callsTouching(LOCK)).toEqual([]);
    expect((await readOk(dir)).version).toEqual(second.version);
  });
});

/* --------------------------------- lock --------------------------------- */

describe("cross-process lock", () => {
  test("a lock held by another live process is never stolen or released", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const holder = spawnFixture("lock-holder.ts", [dir, NAME, "release"]);
    const token = payload(await holder.reader.waitFor((line) => line.startsWith("held ")));
    const attempt = (lockWaitMs?: number) =>
      writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("v3"), expected: { kind: "version", version: second.version }, handover: HANDOVER, lockWaitMs });

    expectFailure(await attempt(), "lock_held");
    expect(text(dir)).toBe("v2");
    expect(JSON.parse(text(dir, LOCK)).token).toBe(token);

    const started = Date.now();
    expectFailure(await attempt(200), "lock_held");
    expect(Date.now() - started).toBeGreaterThanOrEqual(180);
    expect(JSON.parse(text(dir, LOCK)).token).toBe(token);

    const pending = attempt(5000);
    await delay(150);
    expect(JSON.parse(text(dir, LOCK)).token).toBe(token);
    send(holder, "release");
    await holder.reader.waitFor((line) => line === "released");
    const afterRelease = await pending;
    if (!afterRelease.ok) throw new Error(JSON.stringify(afterRelease));
    expect(afterRelease.written).toBe(true);
    expect(await holder.proc.exited).toBe(0);
    expect(text(dir)).toBe("v3");
    expect(text(dir, BAK)).toBe("v2");
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("a lock left behind by a dead holder stops writes and restores and is never cleaned", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const backup = await readOk(dir, "backup");
    const holder = spawnFixture("lock-holder.ts", [dir, NAME, "abandon"]);
    const token = payload(await holder.reader.waitFor((line) => line.startsWith("held ")));
    expect(await holder.proc.exited).toBe(0);

    for (const lockWaitMs of [undefined, 150]) {
      expectFailure(
        await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("v3"), expected: { kind: "version", version: second.version }, handover: HANDOVER, lockWaitMs }),
        "lock_held",
      );
    }
    expectFailure(await restore(dir, second.version, backup.version), "lock_held");
    expect(JSON.parse(text(dir, LOCK)).token).toBe(token);
    expect(entries(dir)).toEqual([NAME, BAK, LOCK].sort());
    expect((await readOk(dir)).version).toEqual(second.version);
  });

  test("a lock taken in-process is held for the whole write and removed after it", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const seen: string[] = [];
    arm({
      fn: "renameSync",
      touching: NAME,
      after: () => seen.push(text(dir, LOCK)),
    });
    await replaceOk(dir, "v3", second.version);
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0])).toMatchObject({ scheme: "trophilot/trusted-file.lock.v1", pid: process.pid });
    expect(entries(dir)).toEqual([NAME, BAK]);
  });
});

/* ----------------------- traces and unknown entries ----------------------- */

describe("directory whitelist", () => {
  const leftovers: ReadonlyArray<[entry: string, role: string]> = [
    [TMP, "staging"],
    [JOURNAL, "journal"],
    [PREV, "previousBackup"],
  ];

  for (const [leftover, role] of leftovers) {
    test(`leftover ${role} stops writes and restores and is preserved`, async () => {
      const dir = makeDir();
      const second = await seededWithBackup(dir);
      const backup = await readOk(dir, "backup");
      seed(dir, "leftover bytes", leftover);
      expect(expectFailure(await replaceResult(dir, "v3", second.version), "recovery_required").detail).toContain(role);
      expectFailure(await restore(dir, second.version, backup.version), "recovery_required");
      expect(text(dir, leftover)).toBe("leftover bytes");
      expect(text(dir)).toBe("v2");
      expect(text(dir, BAK)).toBe("v1");
      expect(entries(dir)).toEqual([NAME, BAK, leftover].sort());
      expect((await readOk(dir)).version).toEqual(second.version);
    });
  }

  test("a backup without its file is a recovery trace", async () => {
    const dir = makeDir();
    await seededWithBackup(dir);
    fs.rmSync(file(dir));
    expectFailure(await createResult(dir, "v3"), "recovery_required");
    expectFailure(await replaceResult(dir, "v3", { ...(await readOk(dir, "backup")).version, identity: { dev: "0", ino: "0" } }), "recovery_required");
    expect(entries(dir)).toEqual([BAK]);
  });

  test("recovery-looking files from other tools refuse writes and restores and stay byte-for-byte", async () => {
    const strays = [`${NAME}.recover`, `${NAME}.bak.tmp`, `${NAME}.old`, `${NAME}~`, `.${NAME}.swp`, `${NAME}.bak.1`];
    for (const stray of strays) {
      const dir = makeDir();
      const second = await seededWithBackup(dir);
      const backup = await readOk(dir, "backup");
      seed(dir, "not ours", stray);
      const before = snapshot(dir);
      resetTrace();
      expectFailure(await replaceResult(dir, "v3", second.version), "unknown_entry");
      expectFailure(await restore(dir, second.version, backup.version), "unknown_entry");
      expectFailure(await createResult(dir, "v3"), "unknown_entry");
      expect(snapshot(dir)).toEqual(before);
      expect(callsTouching(LOCK)).toEqual([]);
      expect((await readOk(dir)).version).toEqual(second.version);
    }
  });

  test("unknown files, directories and links stop writes without touching anything", async () => {
    const cases: ReadonlyArray<[entry: string, kind: string, place: (dir: string, entry: string) => void]> = [
      ["notes.txt", "file", (dir, entry) => seed(dir, "unknown", entry)],
      [".DS_Store", "file", (dir, entry) => seed(dir, "unknown", entry)],
      ["subdir", "directory", (dir, entry) => fs.mkdirSync(file(dir, entry))],
      ["elsewhere-link", "symlink", (dir, entry) => fs.symlinkSync(file(dir), file(dir, entry))],
    ];
    for (const [entry, kind, place] of cases) {
      const dir = makeDir();
      const created = await createOk(dir, "v1");
      place(dir, entry);
      const refused = expectFailure(await replaceResult(dir, "v2", created.version), "unknown_entry");
      expect(refused.detail).toBe(kind);
      expect(JSON.stringify(refused)).not.toContain(entry);
      expect(entries(dir)).toEqual([NAME, entry].sort());
      expect(text(dir)).toBe("v1");
    }
  });

  test("a scheme entry that is a link is refused", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "v1");
    fs.symlinkSync(file(dir), file(dir, BAK));
    expect(expectFailure(await replaceResult(dir, "v2", created.version), "not_regular").detail).toBe("symlink");
    expect(entries(dir)).toEqual([NAME, BAK]);
    expect(text(dir)).toBe("v1");
  });
});

/* ------------------------------ existing backup ------------------------------ */

describe("existing backup", () => {
  test("a hard-linked backup is refused before any lock and never rotated away", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const aliasDir = makeDir();
    fs.linkSync(file(dir, BAK), file(aliasDir, "alias"));
    resetTrace();
    const refused = expectFailure(await replaceResult(dir, "v3", second.version), "not_regular");
    expect(refused.detail).toBe("hardlink");
    expect(refused.effect).toBe("none");
    expect(callsTouching(LOCK)).toEqual([]);
    expect(callsTouching(PREV)).toEqual([]);
    expect(entries(dir)).toEqual([NAME, BAK]);
    expect(text(dir, BAK)).toBe("v1");
    expect(text(dir)).toBe("v2");
    expect(expectFailure(await restore(dir, second.version, sampleVersion()), "not_regular").detail).toBe("hardlink");
    expect(expectFailure(await readTrustedFile({ directory: dir, name: NAME, role: "backup" }), "not_regular").detail).toBe("hardlink");

    // Once the extra link is gone the same write goes through.
    fs.unlinkSync(file(aliasDir, "alias"));
    expect((await replaceOk(dir, "v3", second.version)).backup).toBe("replaced");
    expect(text(dir, BAK)).toBe("v2");
  });

  test("an oversized backup is refused and left in place", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "v1");
    seed(dir, Buffer.alloc(16), BAK);
    expectFailure(await replaceResult(dir, "v2", created.version, { maxBytes: 8 }), "too_large");
    seed(dir, Buffer.alloc(trustedFileMaxBytes + 1), BAK);
    const big = snapshot(dir);
    resetTrace();
    expectFailure(await replaceResult(dir, "v2", created.version), "too_large");
    expect(snapshot(dir)).toEqual(big);
    expect(callsTouching(LOCK)).toEqual([]);
    expect(callsTouching(PREV)).toEqual([]);

    fs.rmSync(file(dir, BAK));
    await replaceOk(dir, "v2", created.version);
    expect(text(dir, BAK)).toBe("v1");
  });
});

/* ------------------------- handover from an old writer ------------------------- */

describe("handover from a legacy writer", () => {
  test("an active writer without any lock is refused until its exit is confirmed", async () => {
    const dir = makeDir();
    const writer = spawnFixture("legacy-writer.ts", [dir, NAME, "unlocked", "40"]);
    const pid = Number(payload(await writer.reader.waitFor((line) => line.startsWith("ready "))));
    await writer.reader.waitFor((line) => line.startsWith("wrote 1"));
    const before = await readStable(dir);
    expect(utf8(before.content)).toMatch(/^legacy:/);

    // No attestation at all: refused although no lock of any kind exists.
    expectFailure(
      await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("trusted"), expected: { kind: "version", version: before.version } }),
      "handover_missing",
    );
    expect(entries(dir)).toEqual([NAME]);

    // The writer is active: the version moves underneath the caller.
    const seen = writer.reader.wroteSoFar();
    await writer.reader.waitFor((line) => /^wrote \d+$/.test(line) && Number(payload(line)) > seen);
    expectFailure(
      await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("trusted"), expected: { kind: "version", version: before.version }, handover: HANDOVER }),
      "version_mismatch",
    );
    expect(entries(dir)).toEqual([NAME]);

    // A truthful pid while the process is alive is refused on its own.
    expect(expectFailure(
      await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("trusted"), expected: { kind: "version", version: before.version }, handover: { previousWriterExited: true, previousWriterPid: pid } }),
      "previous_writer_alive",
    ).detail).toBe("alive");
    expect(utf8((await readStable(dir)).content)).toMatch(/^legacy:/);
    expect(entries(dir)).toEqual([NAME]);

    // External stop, confirmed exit, then the handover write.
    send(writer, "stop");
    expect(await writer.proc.exited).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();

    const settled = await readOk(dir);
    const taken = await replaceOk(dir, "trusted", settled.version);
    expect(taken.backup).toBe("created");
    expect(text(dir)).toBe("trusted");
    expect(text(dir, BAK)).toBe(utf8(settled.content));
    expect(entries(dir)).toEqual([NAME, BAK]);

    // Writing again under the trusted scheme is a plain replace.
    const again = await replaceOk(dir, "trusted-2", taken.version);
    expect(again.backup).toBe("replaced");
    expect(text(dir)).toBe("trusted-2");
    expect(text(dir, BAK)).toBe("trusted");
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("a legacy lock of another scheme is an unknown entry, before and after exit", async () => {
    const dir = makeDir();
    const guard = `${NAME}.legacy-guard`;
    const writer = spawnFixture("legacy-writer.ts", [dir, NAME, "oldlock", "40"]);
    const pid = Number(payload(await writer.reader.waitFor((line) => line.startsWith("ready "))));
    await writer.reader.waitFor((line) => line.startsWith("wrote 1"));
    const alive = { previousWriterExited: true as const, previousWriterPid: pid };

    expect(expectFailure(
      await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("trusted"), expected: { kind: "absent" }, handover: alive }),
      "previous_writer_alive",
    ).detail).toBe("alive");

    send(writer, "stop");
    expect(await writer.proc.exited).toBe(0);
    expect(entries(dir)).toEqual([NAME, guard].sort());

    const settled = await readOk(dir);
    const refused = expectFailure(
      await writeTrustedFile({ directory: dir, name: NAME, content: bytesOf("trusted"), expected: { kind: "version", version: settled.version }, handover: alive }),
      "unknown_entry",
    );
    expect(refused.detail).toBe("file");
    expect(JSON.stringify(refused)).not.toContain("legacy-guard");
    expect(entries(dir)).toEqual([NAME, guard].sort());
    expect(text(dir)).toBe(utf8(settled.content));

    // A person removes the legacy leftover; only then can the trusted scheme write.
    fs.rmSync(file(dir, guard));
    await replaceOk(dir, "trusted", settled.version);
    expect(entries(dir)).toEqual([NAME, BAK]);
  });
});

/* ---------------------------- failures before the replace ---------------------------- */

describe("failures before the replace", () => {
  test("staging write, fsync and journal failures leave the file and directory untouched", async () => {
    const faults: ReadonlyArray<Fault> = [
      { fn: "writeSync", touching: TMP, throwCode: "ENOSPC", syscall: "write" },
      { fn: "fsyncSync", touching: TMP, throwCode: "EIO", syscall: "fsync" },
      { fn: "openSync", touching: JOURNAL, throwCode: "EIO", syscall: "open" },
      { fn: "writeSync", touching: JOURNAL, throwCode: "ENOSPC", syscall: "write" },
    ];
    for (const fault of faults) {
      const dir = makeDir();
      const second = await seededWithBackup(dir);
      arm(fault);
      const refused = expectFailure(await replaceResult(dir, "v3", second.version), "io_error");
      expect(refused.cause?.code).toBe(fault.throwCode);
      expect(refused.residue).toBeUndefined();
      expect(text(dir)).toBe("v2");
      expect(text(dir, BAK)).toBe("v1");
      expect(entries(dir)).toEqual([NAME, BAK]);
      expect((await readOk(dir)).version).toEqual(second.version);
      disarm();
    }
  });

  test("a cleanup that fails itself is uncertain and keeps what it could not remove", async () => {
    // The staging write fails and the partial staging file cannot be removed.
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    arm({ fn: "writeSync", touching: TMP, throwCode: "ENOSPC", syscall: "write" });
    arm({ fn: "unlinkSync", touching: TMP, throwCode: "EIO", syscall: "unlink" });
    const uncertain = expectFailure(await replaceResult(dir, "v3", second.version), "uncertain");
    expect(uncertain.effect).toBe("uncertain");
    expect(uncertain.cause?.code).toBe("ENOSPC");
    expect(uncertain.detail).toContain("could not be removed");
    expect(uncertain.recovery).toEqual({ original: "main", next: "unknown", previousBackup: "none", journal: false });
    expect(text(dir)).toBe("v2");
    expect(text(dir, BAK)).toBe("v1");
    expect(entries(dir)).toEqual([NAME, BAK, TMP]);
    disarm();
    expectFailure(await replaceResult(dir, "v3", second.version), "recovery_required");
    expect(entries(dir)).toEqual([NAME, BAK, TMP]);
    fs.rmSync(file(dir, TMP));
    await replaceOk(dir, "v3", second.version);

    // Journal creation fails and the complete staging file cannot be removed.
    const other = makeDir();
    const otherSecond = await seededWithBackup(other);
    arm({ fn: "openSync", touching: JOURNAL, throwCode: "EIO", syscall: "open" });
    arm({ fn: "unlinkSync", touching: TMP, throwCode: "EIO", syscall: "unlink" });
    expect(expectFailure(await replaceResult(other, "v3", otherSecond.version), "uncertain").recovery).toEqual({
      original: "main",
      next: "staging",
      previousBackup: "none",
      journal: false,
    });
    expect(text(other, TMP)).toBe("v3");
    expect(entries(other)).toEqual([NAME, BAK, TMP]);
  });

  test("a failed creation leaves nothing behind", async () => {
    const dir = makeDir();
    arm({ fn: "fsyncSync", touching: TMP, throwCode: "EIO", syscall: "fsync" });
    const refused = expectFailure(await createResult(dir, "v1"), "io_error");
    expect(refused.residue).toBeUndefined();
    expect(entries(dir)).toEqual([]);
  });
});

/* ------------------------------ failures at the replace ------------------------------ */

describe("failures at or after the replace", () => {
  test("a replace that throws keeps original, new content and older backup as recovery copies", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const third = await replaceOk(dir, "v3", second.version);
    const fourth = await replaceOk(dir, "v4", third.version);
    expect(text(dir, BAK)).toBe("v3");

    arm({ fn: "renameSync", touching: NAME, throwCode: "EIO", syscall: "rename" });
    const uncertain = expectFailure(await replaceResult(dir, "v5", fourth.version), "uncertain");
    expect(uncertain.effect).toBe("uncertain");
    expect(uncertain.cause?.code).toBe("EIO");
    // The replace never happened, so the file itself still holds the original.
    expect(uncertain.recovery).toEqual({ original: "main", next: "staging", previousBackup: "previous", journal: true });
    expect(uncertain.residue).toBeUndefined();
    expect(text(dir)).toBe("v4");
    expect(text(dir, BAK)).toBe("v4");
    expect(text(dir, TMP)).toBe("v5");
    expect(text(dir, PREV)).toBe("v3");
    expect(JSON.parse(text(dir, JOURNAL))).toMatchObject({
      scheme: "trophilot/trusted-file.journal.v1",
      state: "uncertain",
      original: sha("v4"),
      next: sha("v5"),
      previousBackup: sha("v3"),
    });
    const kept = [NAME, BAK, JOURNAL, PREV, TMP].sort();
    expect(entries(dir)).toEqual(kept);

    // Later writes are refused and change nothing; reads still work.
    disarm();
    expectFailure(await replaceResult(dir, "v6", fourth.version), "recovery_required");
    expectFailure(
      await restoreTrustedFile({ directory: dir, name: NAME, expected: { current: fourth.version, backup: fourth.version }, handover: HANDOVER }),
      "recovery_required",
    );
    expect(entries(dir)).toEqual(kept);
    expect((await readOk(dir)).version).toEqual(fourth.version);
    expect(utf8((await readOk(dir, "backup")).content)).toBe("v4");
  });

  test("a replace that applied but reported failure rescues the new content next to the original", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    arm({ fn: "renameSync", touching: NAME, after: () => { throw injectedError("EIO", "rename"); } });
    const uncertain = expectFailure(await replaceResult(dir, "v3", second.version), "uncertain");
    expect(uncertain.recovery).toEqual({ original: "backup", next: "main", previousBackup: "previous", journal: true });
    expect(text(dir)).toBe("v3");
    expect(text(dir, TMP)).toBe("v3");
    expect(text(dir, BAK)).toBe("v2");
    expect(text(dir, PREV)).toBe("v1");
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, PREV, TMP].sort());
  });

  test("a read-back that does not match is uncertain, with the new content kept", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    arm({ fn: "renameSync", touching: NAME, after: (args) => fs.writeFileSync(args[1] as string, "corrupt") });
    const uncertain = expectFailure(await replaceResult(dir, "v3", second.version), "uncertain");
    expect(uncertain.recovery).toEqual({ original: "backup", next: "staging", previousBackup: "previous", journal: true });
    expect(text(dir)).toBe("corrupt");
    expect(text(dir, TMP)).toBe("v3");
    expect(text(dir, BAK)).toBe("v2");
    expect(text(dir, PREV)).toBe("v1");
  });

  test("failures after the backup has been moved are uncertain and delete nothing", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const backup = await readOk(dir, "backup");
    const attempt = () => replaceResult(dir, "v3", second.version);
    const kept = [NAME, JOURNAL, PREV, TMP].sort();

    // The rotation fails before anything moves: the backup stays, staging and journal are kept.
    arm({ fn: "renameSync", touching: PREV, throwCode: "EIO", syscall: "rename" });
    let uncertain = expectFailure(await attempt(), "uncertain");
    expect(uncertain.effect).toBe("uncertain");
    expect(uncertain.recovery).toEqual({ original: "main", next: "staging", previousBackup: "none", journal: true });
    expect(text(dir)).toBe("v2");
    expect(text(dir, BAK)).toBe("v1");
    expect(text(dir, TMP)).toBe("v3");
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, TMP].sort());
    disarm();
    expectFailure(await attempt(), "recovery_required");
    expectFailure(await restore(dir, second.version, backup.version), "recovery_required");
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, TMP].sort());
    clearStoppedWrite(dir);
    expect(entries(dir)).toEqual([NAME, BAK]);

    // The rotation applied and then reported failure: the older backup survives as .prev.
    arm({ fn: "renameSync", touching: PREV, after: () => { throw injectedError("EIO", "rename"); } });
    uncertain = expectFailure(await attempt(), "uncertain");
    expect(uncertain.recovery).toEqual({ original: "main", next: "staging", previousBackup: "previous", journal: true });
    expect(entries(dir)).toEqual(kept);
    expect(text(dir, PREV)).toBe("v1");
    expect(text(dir)).toBe("v2");
    disarm();
    expectFailure(await attempt(), "recovery_required");
    expect(entries(dir)).toEqual(kept);
    clearStoppedWrite(dir);

    // The backup copy fails after the rotation: nothing is rolled back by deletion.
    arm({ fn: "copyFileSync", touching: BAK, throwCode: "EACCES", syscall: "copy_file_range" });
    uncertain = expectFailure(await attempt(), "uncertain");
    expect(uncertain.cause?.code).toBe("EACCES");
    expect(uncertain.recovery).toEqual({ original: "main", next: "staging", previousBackup: "previous", journal: true });
    expect(uncertain.residue).toBeUndefined();
    expect(entries(dir)).toEqual(kept);
    expect((await readOk(dir)).version).toEqual(second.version);
    disarm();
    expectFailure(await attempt(), "recovery_required");
    expectFailure(await restore(dir, second.version, backup.version), "recovery_required");
    expect(entries(dir)).toEqual(kept);
    expect(JSON.parse(text(dir, JOURNAL)).state).toBe("uncertain");
    clearStoppedWrite(dir);
    expect((await readOk(dir, "backup")).version).toEqual(backup.version);

    // The copy lands but reads back wrong: it is kept as-is for a person, never deleted.
    arm({ fn: "copyFileSync", touching: BAK, after: (args) => fs.writeFileSync(args[1] as string, "garbage") });
    uncertain = expectFailure(await attempt(), "uncertain");
    expect(uncertain.recovery).toEqual({ original: "main", next: "staging", previousBackup: "previous", journal: true });
    expect(text(dir, BAK)).toBe("garbage");
    expect(text(dir, PREV)).toBe("v1");
    expect(text(dir, TMP)).toBe("v3");
    expect(text(dir)).toBe("v2");
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, PREV, TMP].sort());
  });

  test("an inspection failure while reporting cannot downgrade the result", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    arm({ fn: "renameSync", touching: NAME, throwCode: "EIO", syscall: "rename" });
    arm({ fn: "lstatSync", touching: PREV, throwCode: "EACCES", syscall: "lstat" });
    arm({ fn: "lstatSync", touching: JOURNAL, throwCode: "EACCES", syscall: "lstat" });
    const uncertain = expectFailure(await replaceResult(dir, "v3", second.version), "uncertain");
    expect(uncertain.effect).toBe("uncertain");
    expect(uncertain.recovery).toEqual({ original: "main", next: "staging", previousBackup: "unknown", journal: "unknown" });
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, PREV, TMP].sort());
    expect(text(dir)).toBe("v2");
    expect(text(dir, BAK)).toBe("v2");
    expect(text(dir, TMP)).toBe("v3");
    expect(text(dir, PREV)).toBe("v1");
    disarm();
    expectFailure(await replaceResult(dir, "v4", second.version), "recovery_required");
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, PREV, TMP].sort());
  });

  test("confirmed writes report leftovers they could not remove, and those leftovers block", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const third = await replaceOk(dir, "v3", second.version);

    arm({ fn: "unlinkSync", touching: PREV, throwCode: "EIO", syscall: "unlink" });
    const withPrev = await replaceOk(dir, "v4", third.version);
    expect(withPrev.residue).toEqual(["previousBackup"]);
    expect(text(dir)).toBe("v4");
    expect(entries(dir)).toEqual([NAME, BAK, PREV].sort());
    disarm();
    expectFailure(await replaceResult(dir, "v5", withPrev.version), "recovery_required");

    fs.rmSync(file(dir, PREV));
    const afterPrev = await readOk(dir);
    arm({ fn: "unlinkSync", touching: JOURNAL, throwCode: "EIO", syscall: "unlink" });
    const withJournal = await replaceOk(dir, "v5", afterPrev.version);
    expect(withJournal.residue).toEqual(["journal"]);
    disarm();
    expectFailure(await replaceResult(dir, "v6", withJournal.version), "recovery_required");

    fs.rmSync(file(dir, JOURNAL));
    const afterJournal = await readOk(dir);
    arm({ fn: "unlinkSync", touching: LOCK, throwCode: "EIO", syscall: "unlink" });
    const withLock = await replaceOk(dir, "v6", afterJournal.version);
    expect(withLock.residue).toEqual(["lock"]);
    expect(JSON.parse(text(dir, LOCK)).pid).toBe(process.pid);
    disarm();
    expectFailure(await replaceResult(dir, "v7", withLock.version), "lock_held");
    expect(text(dir)).toBe("v6");
    expect(text(dir, BAK)).toBe("v5");
  });

  test("a creation whose exclusive copy reports an existing file is a clean refusal", async () => {
    const dir = makeDir();
    arm({ fn: "copyFileSync", touching: NAME, throwCode: "EEXIST", syscall: "copy_file_range" });
    const refused = expectFailure(await createResult(dir, "v1"), "version_mismatch");
    expect(refused.effect).toBe("none");
    expect(entries(dir)).toEqual([]);
  });

  test("a creation whose exclusive copy fails any other way is uncertain and keeps the staged content", async () => {
    const dir = makeDir();
    arm({ fn: "copyFileSync", touching: NAME, throwCode: "ENOSPC", syscall: "copy_file_range" });
    const uncertain = expectFailure(await createResult(dir, "v1"), "uncertain");
    expect(uncertain.effect).toBe("uncertain");
    expect(uncertain.cause?.code).toBe("ENOSPC");
    expect(uncertain.recovery).toEqual({ original: "none", next: "staging", previousBackup: "none", journal: true });
    expect(entries(dir)).toEqual([JOURNAL, TMP]);
    expect(text(dir, TMP)).toBe("v1");
    expect(JSON.parse(text(dir, JOURNAL)).state).toBe("uncertain");
    disarm();
    expectFailure(await createResult(dir, "v1"), "recovery_required");
  });
});

/* -------------------------------- restore -------------------------------- */

describe("restoreTrustedFile", () => {
  test("swaps the backup in after checking both versions, and is reversible", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "v1");
    const second = await replaceOk(dir, "v2", created.version);
    const backup = await readOk(dir, "backup");
    expect(backup.version.content).toEqual(created.version.content);
    expect((await readTrustedFile({ directory: dir, name: NAME, role: "backup" })).ok).toBe(true);

    const restored = await restore(dir, second.version, backup.version);
    if (!restored.ok) throw new Error(JSON.stringify(restored));
    expect(restored).toMatchObject({ ok: true, written: true, backup: "replaced", residue: [] });
    expect(restored.replaced).toEqual(second.version);
    expect(text(dir)).toBe("v1");
    expect(text(dir, BAK)).toBe("v2");
    expect(entries(dir)).toEqual([NAME, BAK]);
    expect((await readOk(dir)).version).toEqual(restored.version);

    const back = await readOk(dir, "backup");
    const again = await restore(dir, restored.version, back.version);
    expect(again.ok).toBe(true);
    expect(text(dir)).toBe("v2");
    expect(text(dir, BAK)).toBe("v1");
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("refuses stale current or backup versions, a missing backup, and a missing handover", async () => {
    const dir = makeDir();
    const created = await createOk(dir, "v1");
    const second = await replaceOk(dir, "v2", created.version);
    const backup = await readOk(dir, "backup");
    expect(expectFailure(await restore(dir, created.version, backup.version), "version_mismatch").found?.current).toEqual({ state: "present", version: second.version });
    expect(expectFailure(await restore(dir, second.version, second.version), "version_mismatch").found?.backup).toEqual({ state: "present", version: backup.version });
    expectFailure(
      await restoreTrustedFile({ directory: dir, name: NAME, expected: { current: second.version, backup: backup.version } }),
      "handover_missing",
    );
    expect(entries(dir)).toEqual([NAME, BAK]);
    expect(text(dir)).toBe("v2");

    fs.rmSync(file(dir, BAK));
    resetTrace();
    const missing = expectFailure(await restore(dir, second.version, backup.version), "backup_missing");
    expect(missing.found?.backup).toEqual({ state: "absent" });
    expect(entries(dir)).toEqual([NAME]);
    // Nothing was written over the file: the missing backup stopped the restore before the lock.
    expect(text(dir)).toBe("v2");
    expect(callsTouching(LOCK)).toEqual([]);
  });

  test("re-checks the backup inside the lock", async () => {
    const dir = makeDir();
    const second = await seededWithBackup(dir);
    const backup = await readOk(dir, "backup");
    arm({ fn: "openSync", touching: LOCK, after: () => seed(dir, "swapped backup", BAK) });
    const refused = expectFailure(await restore(dir, second.version, backup.version), "version_mismatch");
    const found = refused.found?.backup;
    expect(found?.state).toBe("present");
    expect(found?.state === "present" ? found.version.content.sha256 : "").toBe(sha("swapped backup"));
    expect(entries(dir)).toEqual([NAME, BAK]);
    expect(text(dir)).toBe("v2");
    expect(text(dir, BAK)).toBe("swapped backup");
  });

  test("identical content with matching versions is reported without writing", async () => {
    const dir = makeDir();
    seed(dir, "same");
    seed(dir, "same", BAK);
    const current = await readOk(dir);
    const backup = await readOk(dir, "backup");
    resetTrace();
    const result = await restore(dir, current.version, backup.version);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result).toMatchObject({ ok: true, written: false, backup: "retained" });
    expect(writesTouching(TMP)).toEqual([]);
    expect(writesTouching(NAME)).toEqual([]);
  });
});

/* ------------------------------- disclosure ------------------------------- */

describe("failure disclosure", () => {
  test("failures never carry paths or content", async () => {
    const dir = makeDir();
    const secret = "s3cret-payload";
    const created = await createOk(dir, secret);
    const failures: Failure[] = [];
    failures.push(expectFailure(await readTrustedFile({ directory: dir, name: NAME, maxBytes: 2 }), "too_large"));
    failures.push(expectFailure(await createResult(dir, "x"), "version_mismatch"));
    failures.push(expectFailure(await readTrustedFile({ directory: file(dir, "missing"), name: NAME }), "unsafe_directory"));
    seed(dir, "unknown", "stranger.txt");
    failures.push(expectFailure(await replaceResult(dir, "x", created.version), "unknown_entry"));
    fs.rmSync(file(dir, "stranger.txt"));
    arm({ fn: "renameSync", touching: NAME, throwCode: "EIO", syscall: "rename" });
    failures.push(expectFailure(await replaceResult(dir, "next", created.version), "uncertain"));
    for (const failure of failures) {
      const serialized = JSON.stringify(failure);
      expect(serialized).not.toContain(dir);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("s3cret");
      expect(failure.message).not.toMatch(/\//);
    }
  });
});
