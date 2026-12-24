import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { TrustedFileHandover } from "../../src/trusted-file";
import type * as JournalModule from "../../src/handoff/journal";
import type { Journal } from "../../src/handoff/journal";

/**
 * Focused acceptance of the handoff journal port (`createHandoffJournal`,
 * the storage edge of `trophilot/handoff`). Offline only, and inside this
 * worktree only: every directory is created fresh under the repo's own
 * `.local` (never the system temp dir), every "other process" is the existing
 * `lock-holder` fixture, and every fault is injected from this file by
 * wrapping `node:fs` before the modules under test are imported. Nothing
 * touches a real configuration, session, credential or quota, and the handoff
 * core is not loaded: the port is verified against the real
 * `trophilot/trusted-file`.
 */

/* ---------------- test-side fault injection over node:fs ---------------- */

interface Fault {
  /** `node:fs` function name. */
  readonly fn: string;
  /** Basename of a path argument, or of the path an fd argument was opened with. */
  readonly touching?: string;
  /** Throw an error with this code before calling through. */
  readonly throwCode: string;
  readonly times?: number;
}

interface ArmedFault extends Fault {
  left: number;
}

interface Call {
  readonly fn: string;
  readonly files: string[];
  /** The mode or flags of an `openSync` call. */
  readonly flags?: string | number;
}

const injection = {
  armed: [] as ArmedFault[],
  calls: [] as Call[],
  fds: new Map<number, string>(),
};

/** Functions that can only observe; everything else counts as a change unless proven read-only below. */
const observing = new Set([
  "readSync",
  "readFileSync",
  "fstatSync",
  "lstatSync",
  "statSync",
  "readdirSync",
  "realpathSync",
  "readlinkSync",
  "existsSync",
  "closeSync",
  "fsyncSync",
]);

const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;

/** Whether an `openSync` could change what it opens: created, truncated or opened for writing. */
function openedForWriting(flags: string | number | undefined): boolean {
  if (typeof flags === "number") return (flags & writeFlags) !== 0;
  return typeof flags === "string" && /[wax+]/.test(flags);
}

/** Whether a traced call may have changed something it names. Unknown functions count as changes. */
function changes(call: Call): boolean {
  return call.fn === "openSync" ? openedForWriting(call.flags) : !observing.has(call.fn);
}

/** Whether a traced call is an exclusive-create attempt on the lock file. */
function isLockAttempt(call: Call): boolean {
  return (
    call.fn === "openSync" &&
    call.files.includes(LOCK) &&
    (call.flags === "wx" || (typeof call.flags === "number" && (call.flags & fs.constants.O_EXCL) !== 0))
  );
}

/** The exclusive-create attempts on the lock: one per write call at most, as the port never waits or retries. */
function lockAttempts(): Call[] {
  return injection.calls.filter(isLockAttempt);
}

function arm(fault: Fault): void {
  injection.armed.push({ ...fault, left: fault.times ?? 1 });
}

function disarm(): void {
  injection.armed = [];
}

function resetTrace(): void {
  injection.calls = [];
}

function callsTouching(file: string, fn?: string): Call[] {
  return injection.calls.filter((call) => call.files.includes(file) && (fn === undefined || call.fn === fn));
}

/**
 * Calls that may create, change or remove one of the scheme entries; reads are
 * excluded. Lock acquisition attempts are excluded here and asserted
 * separately via `lockAttempts()`: a refused exclusive create leaves the
 * holder's lock file untouched, which the snapshots prove directly.
 */
function writesToSchemeEntries(schemeEntries: readonly string[]): Call[] {
  return injection.calls.filter(
    (call) => !isLockAttempt(call) && changes(call) && call.files.some((file) => schemeEntries.includes(file)),
  );
}

function consume(fault: ArmedFault): void {
  fault.left -= 1;
  if (fault.left <= 0) injection.armed = injection.armed.filter((f) => f !== fault);
}

function injectedError(code: string, syscall: string): Error {
  return Object.assign(new Error(`injected ${code} ${Date.now()}`), { code, syscall });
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
          injection.calls.push(fn === "openSync" ? { fn, files, flags: args[1] as string | number | undefined } : { fn, files });
          const fault = injection.armed.find(
            (f) => f.fn === fn && (f.touching === undefined || files.includes(f.touching)),
          );
          if (fault) {
            consume(fault);
            throw injectedError(fault.throwCode, fn.replace(/Sync$/, ""));
          }
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (fn === "openSync" && typeof args[0] === "string" && typeof result === "number") {
            injection.fds.set(result, args[0]);
          }
          if (fn === "closeSync" && typeof args[0] === "number") {
            injection.fds.delete(args[0]);
          }
          return result;
        };
      },
    }),
);

const trustedFile = await import("../../src/trusted-file");
const journalModule = await import("../../src/handoff/journal");
const { createHandoffJournal, HandoffJournalError, handoffJournalFileName: NAME, handoffJournalVersionScheme } =
  journalModule;

type JournalError = InstanceType<typeof HandoffJournalError>;
type Operation = JournalModule.HandoffJournalOperation;
type Reason = JournalModule.HandoffJournalFailureReason;
type Effect = JournalModule.HandoffJournalEffect;

/* ------------------------------- helpers ------------------------------- */

const BAK = `${NAME}.bak`;
const TMP = `${NAME}.tmp`;
const LOCK = `${NAME}.lock`;
const JOURNAL = `${NAME}.journal`;
const PREV = `${NAME}.prev`;
const SCHEME_ENTRIES: readonly string[] = [NAME, BAK, TMP, LOCK, JOURNAL, PREV];
const HANDOVER = { previousWriterExited: true as const };
/** The data directories and content markers: never anywhere on a thrown error, stack included. */
const privateValues: string[] = ["SECRET-GRAPH-"];
/** The only own properties a refusal may expose; everything else is dropped. */
const EXPOSED_KEYS = new Set(["name", "message", "operation", "reason", "effect", "residue", "code", "syscall"]);

/** This file lives in `<worktree>/tests/handoff`, so the worktree root is two levels up. */
const repoRoot = path.resolve(import.meta.dir, "..", "..");
const localRoot = path.join(repoRoot, ".local");
const scratchName = "handoff-journal-tests";
/** Dedicated owner-only scratch directory inside the worktree, whatever TMPDIR says. */
const scratchRoot = path.join(localRoot, scratchName);
const dirs: string[] = [];

interface FixtureProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
  kill(): void;
  readonly stdin: { write(data: string): number; flush(): void };
}

const procs: FixtureProcess[] = [];

/**
 * Pins the scratch root against the working directory: `.local` is created
 * when missing and otherwise neither its mode is assumed nor changed; only the
 * dedicated scratch directory is required to be owner-only. Nothing above the
 * worktree root is inspected, created or changed.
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

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(scratchRoot, "case-"));
  dirs.push(dir);
  privateValues.push(dir);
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

/** Names, kinds, modes and full contents of every entry, to prove nothing was touched. */
function snapshot(dir: string): Array<{ name: string; kind: string; mode: number; content: string }> {
  return entries(dir).map((name) => {
    const stats = fs.lstatSync(file(dir, name));
    return {
      name,
      kind: stats.isSymbolicLink() ? "symlink" : stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other",
      mode: stats.mode & 0o777,
      content: stats.isSymbolicLink()
        ? `-> ${fs.readlinkSync(file(dir, name))}`
        : stats.isFile()
          ? fs.readFileSync(file(dir, name)).toString("base64")
          : "",
    };
  });
}

function text(dir: string, entry: string = NAME): string {
  return fs.readFileSync(file(dir, entry), "utf8");
}

function sha(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** One whole-graph JSON string, as the handoff core would hand it to the port. */
function graph(n: number): string {
  return JSON.stringify({
    scheme: "test/graph.v1",
    cursor: n,
    records: { [`op-${n}`]: { phase: "intent", note: `SECRET-GRAPH-${n}` } },
  });
}

function open(dir: string, handover: TrustedFileHandover = HANDOVER): Journal {
  return createHandoffJournal({ directory: dir, handover });
}

interface Refusal {
  readonly operation: Operation;
  readonly reason: Reason;
  readonly effect: Effect;
}

function expectRedacted(error: JournalError): void {
  expect(Object.keys(error).every((key) => EXPOSED_KEYS.has(key)), `exposed keys: ${Object.keys(error)}`).toBe(true);
  // Built from the port's own vocabulary only: an operation, a phrase and a reason.
  expect(error.message).toMatch(/^handoff journal (create|read|write) [a-z ]+: [a-z_]+$/);
  expect(error.name).toBe("HandoffJournalError");
  for (const rendered of [error.message, String(error), JSON.stringify(error)]) {
    for (const secret of [...privateValues, repoRoot]) {
      expect(rendered.includes(secret), `rendered error leaks a protected value: ${rendered}`).toBe(false);
    }
  }
  // The stack may name source files under the worktree root, but never the data directory or content.
  for (const secret of privateValues) {
    expect(String(error.stack).includes(secret), "error stack leaks a protected value").toBe(false);
  }
  // Facts the trusted-file failure carries that the port must drop on the way out.
  for (const dropped of ["found", "recovery", "detail", "cause", "directory", "data", "version"]) {
    expect(dropped in error, `error exposes ${dropped}`).toBe(false);
  }
}

async function refusal(run: () => Promise<unknown>, expected: Refusal): Promise<JournalError> {
  let caught: unknown;
  let fulfilled = false;
  try {
    await run();
    fulfilled = true;
  } catch (error) {
    caught = error;
  }
  expect(fulfilled, "call fulfilled instead of refusing").toBe(false);
  expect(caught).toBeInstanceOf(HandoffJournalError);
  const error = caught as JournalError;
  expect(error.operation).toBe(expected.operation);
  expect(error.reason).toBe(expected.reason);
  expect(error.effect).toBe(expected.effect);
  if (expected.effect === "none") expect(error.residue).toEqual([]);
  expectRedacted(error);
  return error;
}

function refusalSync(run: () => unknown, expected: Refusal): JournalError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HandoffJournalError);
  const error = caught as JournalError;
  expect(error.operation).toBe(expected.operation);
  expect(error.reason).toBe(expected.reason);
  expect(error.effect).toBe(expected.effect);
  expectRedacted(error);
  return error;
}

/** Nothing in the trace may change anything, and the lock was never attempted. */
function expectNoAttempt(): void {
  expect(writesToSchemeEntries(SCHEME_ENTRIES)).toEqual([]);
  expect(lockAttempts()).toEqual([]);
}

/** Creates the journal file with `n` through the port itself and returns the read version. */
async function created(dir: string, n: number): Promise<{ journal: Journal; version: string }> {
  const journal = open(dir);
  const first = await journal.read();
  expect(first.data).toBe(null);
  await journal.write(first.version, graph(n));
  const { version } = await journal.read();
  return { journal, version };
}

function spawnHolder(dir: string, mode: "release" | "abandon"): FixtureProcess {
  const proc = Bun.spawn(
    [process.execPath, "run", path.join(import.meta.dir, "..", "fixtures", "lock-holder.ts"), dir, NAME, mode],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const fixture: FixtureProcess = proc as unknown as FixtureProcess;
  procs.push(fixture);
  return fixture;
}

async function waitForLock(dir: string): Promise<{ token: string; pid: number }> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const record = JSON.parse(text(dir, LOCK)) as { token?: unknown; pid?: unknown };
      if (typeof record.token === "string" && typeof record.pid === "number") {
        return { token: record.token, pid: record.pid };
      }
    } catch {
      // Not written yet.
    }
    await Bun.sleep(25);
  }
  throw new Error("fixture never took the lock");
}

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

/* -------------------------------- port shape -------------------------------- */

describe("port shape", () => {
  test("is a frozen journal exposing exactly read and write over one fixed trusted file name", () => {
    expect(NAME).toBe("handoff-journal.json");
    expect(trustedFile.isTrustedFileName(NAME)).toBe(true);
    expect(trustedFile.trustedFileEntryNames(NAME)).toEqual({
      main: NAME,
      backup: BAK,
      staging: TMP,
      lock: LOCK,
      journal: JOURNAL,
      previousBackup: PREV,
    });
    const journal = open(makeDir());
    expect(Object.isFrozen(journal)).toBe(true);
    expect(Object.keys(journal).sort()).toEqual(["read", "write"]);
    expect(typeof journal.read).toBe("function");
    expect(typeof journal.write).toBe("function");
  });

  test("construction and reads create nothing: the file appears only on the first write", async () => {
    const dir = makeDir();
    const journal = open(dir);
    expect(entries(dir)).toEqual([]);
    expect(await journal.read()).toEqual({ version: expect.any(String), data: null });
    expect(entries(dir)).toEqual([]);
    await journal.write((await journal.read()).version, graph(1));
    expect(entries(dir)).toEqual([NAME]);
  });
});

/* --------------------------------- options --------------------------------- */

describe("createHandoffJournal options", () => {
  const invalid: ReadonlyArray<[string, unknown]> = [
    ["relative directory", { directory: "relative/dir", handover: HANDOVER }],
    ["empty directory", { directory: "", handover: HANDOVER }],
    ["non-string directory", { directory: 42, handover: HANDOVER }],
    ["missing handover", { directory: "/absolute" }],
    ["undefined handover", { directory: "/absolute", handover: undefined }],
    ["handover without the exit statement", { directory: "/absolute", handover: {} }],
    ["handover denying the exit", { directory: "/absolute", handover: { previousWriterExited: false } }],
    ["handover with a loose truthy exit", { directory: "/absolute", handover: { previousWriterExited: 1 } }],
    ["zero writer pid", { directory: "/absolute", handover: { ...HANDOVER, previousWriterPid: 0 } }],
    ["fractional writer pid", { directory: "/absolute", handover: { ...HANDOVER, previousWriterPid: 1.5 } }],
    ["negative writer pid", { directory: "/absolute", handover: { ...HANDOVER, previousWriterPid: -1 } }],
    ["string writer pid", { directory: "/absolute", handover: { ...HANDOVER, previousWriterPid: "123" } }],
    ["unknown handover key", { directory: "/absolute", handover: { ...HANDOVER, forced: true } }],
    ["unknown option key", { directory: "/absolute", handover: HANDOVER, name: "other.json" }],
    ["null options", null],
    ["string options", "/absolute"],
  ];

  test("refuse invalid options synchronously, before any file is touched", () => {
    const dir = makeDir();
    resetTrace();
    for (const [label, options] of invalid) {
      refusalSync(() => createHandoffJournal(options as never), {
        operation: "create",
        reason: "invalid_input",
        effect: "none",
      });
      expect(entries(dir), label).toEqual([]);
    }
    expect(injection.calls.filter((call) => call.fn !== "readdirSync")).toEqual([]);
  });

  test("options are copied at construction: later changes to the caller's object do not reach the port", async () => {
    const dir = makeDir();
    const elsewhere = makeDir();
    const options: { directory: string; handover: TrustedFileHandover } = { directory: dir, handover: { ...HANDOVER } };
    const journal = createHandoffJournal(options);
    options.directory = elsewhere;
    options.handover.previousWriterExited = false as never;
    options.handover.previousWriterPid = process.pid;
    await journal.write((await journal.read()).version, graph(1));
    expect(text(dir)).toBe(graph(1));
    expect(entries(elsewhere)).toEqual([]);
  });

  test("the known pid of an exited previous writer is accepted", async () => {
    const dir = makeDir();
    const exited = Bun.spawnSync([process.execPath, "-e", "process.exit(0)"]);
    expect(exited.exitCode).toBe(0);
    const journal = open(dir, { ...HANDOVER, previousWriterPid: exited.pid });
    await journal.write((await journal.read()).version, graph(1));
    expect(text(dir)).toBe(graph(1));
  });
});

/* ----------------------------------- read ---------------------------------- */

describe("read", () => {
  test("an empty directory reads as one absent version with no data, stable across reads and journals", async () => {
    const dir = makeDir();
    const journal = open(dir);
    const first = await journal.read();
    expect(first.data).toBe(null);
    expect(typeof first.version).toBe("string");
    expect(first.version.length).toBeGreaterThan(0);
    expect(await journal.read()).toEqual(first);
    expect(await open(dir).read()).toEqual(first);
    expect(await open(makeDir()).read()).toEqual(first);
    expect(entries(dir)).toEqual([]);
  });

  test("a written graph reads back byte-exact under a full version: identity, metadata and content digest", async () => {
    const dir = makeDir();
    const { version } = await created(dir, 7);
    const stats = fs.lstatSync(file(dir), { bigint: true });
    expect(JSON.parse(version)).toEqual({
      scheme: handoffJournalVersionScheme,
      state: "present",
      version: {
        scheme: "trophilot/trusted-file.version.v1",
        identity: { dev: String(stats.dev), ino: String(stats.ino) },
        metadata: { size: Buffer.byteLength(graph(7)), mode: 0o600, mtimeNs: String(stats.mtimeNs) },
        content: { sha256: sha(graph(7)) },
      },
    });
    expect(await open(dir).read()).toEqual({ version, data: graph(7) });
  });

  test("multi-byte UTF-8, an empty string and astral characters round-trip exactly", async () => {
    const dir = makeDir();
    const journal = open(dir);
    for (const data of [
      JSON.stringify({ 记录: "交接 😀 — ✓", n: 1 }),
      "",
      "\uD83D\uDE00",
      JSON.stringify({ tab: "\t", quote: '"', nl: "\n", n: 2 }),
    ]) {
      await journal.write((await journal.read()).version, data);
      expect(await journal.read()).toEqual({ version: expect.any(String), data });
      expect(text(dir)).toBe(data);
    }
  });

  test("reads never lock, stage or write: empty, seeded and stopped directories stay as they are", async () => {
    const dir = makeDir();
    const journal = open(dir);
    seed(dir, graph(1));
    const seeded = snapshot(dir);
    seed(dir, "stopped", TMP);
    seed(dir, "stopped", JOURNAL);
    seed(dir, "foreign", LOCK);
    const stopped = snapshot(dir);
    resetTrace();
    for (const read of [journal.read(), open(dir).read(), open(dir).read()]) {
      expect(await read).toEqual({ version: expect.any(String), data: graph(1) });
    }
    expect(await open(makeDir()).read()).toEqual({ version: expect.any(String), data: null });
    expectNoAttempt();
    expect(snapshot(dir)).toEqual(stopped);
    fs.rmSync(file(dir, TMP));
    fs.rmSync(file(dir, JOURNAL));
    fs.rmSync(file(dir, LOCK));
    expect(snapshot(dir)).toEqual(seeded);
  });

  test("a directory that is missing or not private, or a linked file, is refused without changes", async () => {
    const dir = makeDir();
    const missing = path.join(dir, "missing");
    await refusal(() => open(missing).read(), { operation: "read", reason: "unsafe_directory", effect: "none" });
    expect(entries(dir)).toEqual([]);

    fs.mkdirSync(missing, { mode: 0o700 });
    fs.chmodSync(missing, 0o755);
    const before = snapshot(missing);
    await refusal(() => open(missing).read(), { operation: "read", reason: "unsafe_directory", effect: "none" });
    expect(snapshot(missing)).toEqual(before);

    const linked = makeDir();
    fs.symlinkSync(file(missing), file(linked));
    const link = snapshot(linked);
    resetTrace();
    await refusal(() => open(linked).read(), { operation: "read", reason: "not_regular", effect: "none" });
    expect(snapshot(linked)).toEqual(link);
    expectNoAttempt();
  });

  test("content that is not valid UTF-8 is refused as undecodable instead of decoded lossily", async () => {
    const dir = makeDir();
    seed(dir, Buffer.from([0x22, 0xff, 0xfe, 0x22]));
    const before = snapshot(dir);
    await refusal(() => open(dir).read(), { operation: "read", reason: "undecodable", effect: "none" });
    expect(snapshot(dir)).toEqual(before);
  });

  test("an I/O failure during the read surfaces only its OS code and syscall", async () => {
    const dir = makeDir();
    await created(dir, 1);
    arm({ fn: "openSync", touching: NAME, throwCode: "EIO" });
    const error = await refusal(() => open(dir).read(), { operation: "read", reason: "io_error", effect: "none" });
    expect(error.code).toBe("EIO");
    expect(error.syscall).toBe("open");
    expect(error.message.includes("EIO")).toBe(false);
  });
});

/* ---------------------- write: full-version compare-and-swap ---------------------- */

describe("write", () => {
  test("creates from the absent version and replaces only from the version last read", async () => {
    const dir = makeDir();
    const journal = open(dir);
    const absent = await journal.read();
    await journal.write(absent.version, graph(1));
    const first = await journal.read();
    expect(first).toEqual({ version: expect.any(String), data: graph(1) });
    expect(first.version).not.toBe(absent.version);
    await journal.write(first.version, graph(2));
    const second = await journal.read();
    expect(second).toEqual({ version: expect.any(String), data: graph(2) });
    expect(second.version).not.toBe(first.version);
    expect(text(dir)).toBe(graph(2));
    expect(text(dir, BAK)).toBe(graph(1));
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("a stale version is refused and leaves the file and every entry untouched", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    await journal.write(version, graph(2));
    const current = await journal.read();
    const before = snapshot(dir);
    resetTrace();
    await refusal(() => journal.write(version, graph(3)), { operation: "write", reason: "version_mismatch", effect: "none" });
    expectNoAttempt();
    expect(snapshot(dir)).toEqual(before);
    expect(await journal.read()).toEqual(current);
  });

  test("the absent version is refused once the file exists", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    const absent = (await open(makeDir()).read()).version;
    const before = snapshot(dir);
    await refusal(() => journal.write(absent, graph(9)), { operation: "write", reason: "version_mismatch", effect: "none" });
    expect(snapshot(dir)).toEqual(before);
    expect(version).not.toBe(absent);
  });

  test("identical data with the current version is a no-op and still refused with a stale one", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    await journal.write(version, graph(2));
    const current = await journal.read();
    resetTrace();
    await journal.write(current.version, graph(2));
    expect(await journal.read()).toEqual(current);
    expect(writesToSchemeEntries([NAME, BAK, TMP, JOURNAL])).toEqual([]);
    await refusal(() => journal.write(version, graph(2)), { operation: "write", reason: "version_mismatch", effect: "none" });
    expect(await journal.read()).toEqual(current);
  });

  test("a same-bytes rewrite by another writer between read and write is caught by the metadata", async () => {
    const dir = makeDir();
    const { journal } = await created(dir, 1);
    const { version, data } = await journal.read();
    if (data === null) throw new Error("expected the created journal to hold data");
    const stats = fs.statSync(file(dir));
    seed(dir, data);
    const later = new Date(stats.mtimeMs + 5_000);
    fs.utimesSync(file(dir), later, later);
    expect(text(dir)).toBe(data);
    await refusal(() => journal.write(version, graph(2)), { operation: "write", reason: "version_mismatch", effect: "none" });
    expect(text(dir)).toBe(data);
    // Re-reading is the only way forward: the fresh version replaces.
    await journal.write((await journal.read()).version, graph(2));
    expect(text(dir)).toBe(graph(2));
  });

  test("different bytes from another writer are refused and stay in place", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    seed(dir, graph(99));
    await refusal(() => journal.write(version, graph(2)), { operation: "write", reason: "version_mismatch", effect: "none" });
    expect(text(dir)).toBe(graph(99));
    expect(entries(dir)).toEqual([NAME]);
  });

  test("a second journal over the same directory loses the race and writes nothing", async () => {
    const dir = makeDir();
    const a = open(dir);
    const b = open(dir);
    const stale = await a.read();
    await a.write(stale.version, graph(1));
    const before = snapshot(dir);
    await refusal(() => b.write(stale.version, graph(2)), { operation: "write", reason: "version_mismatch", effect: "none" });
    expect(snapshot(dir)).toEqual(before);
  });

  test("concurrent writes with one version land exactly one graph and leave nothing behind", async () => {
    const dir = makeDir();
    const journal = open(dir);
    const { version } = await journal.read();
    const settled = await Promise.allSettled([journal.write(version, graph(1)), journal.write(version, graph(2))]);
    expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (rejected === undefined) throw new Error("expected exactly one rejection");
    expect(rejected.reason).toBeInstanceOf(HandoffJournalError);
    const error = rejected.reason as JournalError;
    expect(["lock_held", "version_mismatch"]).toContain(error.reason);
    expect(error.effect).toBe("none");
    expect(error.residue).toEqual([]);
    expectRedacted(error);
    expect([graph(1), graph(2)]).toContain(text(dir));
    expect(entries(dir)).toEqual([NAME]);
    // One lock attempt per call: no waiting, no retries.
    expect(lockAttempts()).toHaveLength(2);
  });

  test("a malformed version is refused before anything touches the directory", async () => {
    const dir = makeDir();
    await created(dir, 1);
    const before = snapshot(dir);
    const valid = {
      scheme: "trophilot/trusted-file.version.v1",
      identity: { dev: "1", ino: "1" },
      metadata: { size: 1, mode: 0o600, mtimeNs: "1" },
      content: { sha256: sha("x") },
    };
    const malformed: ReadonlyArray<[string, unknown]> = [
      ["bare word", "absent"],
      ["empty", ""],
      ["empty object", "{}"],
      ["array", "[]"],
      ["number", 1],
      ["null", null],
      ["undefined", undefined],
      ["object", { state: "absent" }],
      ["wrong scheme", JSON.stringify({ scheme: "trophilot/handoff.journal-version.v2", state: "absent" })],
      ["present without version", JSON.stringify({ scheme: handoffJournalVersionScheme, state: "present" })],
      ["present with null version", JSON.stringify({ scheme: handoffJournalVersionScheme, state: "present", version: null })],
      ["present with short digest", JSON.stringify({ scheme: handoffJournalVersionScheme, state: "present", version: { ...valid, content: { sha256: "abc" } } })],
      ["present with extra field", JSON.stringify({ scheme: handoffJournalVersionScheme, state: "present", extra: true, version: valid })],
      ["truncated JSON", (await open(dir).read()).version.slice(0, 20)],
      ["non-JSON text", "version-1"],
    ];
    resetTrace();
    for (const [label, version] of malformed) {
      await refusal(() => open(dir).write(version as string, graph(2)), {
        operation: "write",
        reason: "invalid_input",
        effect: "none",
      });
      expect(snapshot(dir), label).toEqual(before);
    }
    expect(injection.calls.filter((call) => !observing.has(call.fn))).toEqual([]);
  });

  test("data that is not a string or holds an unpaired surrogate is refused as invalid input", async () => {
    const dir = makeDir();
    await created(dir, 1);
    const before = snapshot(dir);
    const { version } = await open(dir).read();
    const bad: ReadonlyArray<[string, unknown]> = [
      ["undefined", undefined],
      ["null", null],
      ["number", 42],
      ["bytes", new Uint8Array([1])],
      ["object", { a: 1 }],
      ["lone high surrogate", "\uD800"],
      ["lone low surrogate", "\uDC00"],
      ["pair then lone low", "\uD83D\uDE00\uDC00"],
    ];
    resetTrace();
    for (const [label, data] of bad) {
      await refusal(() => open(dir).write(version, data as string), {
        operation: "write",
        reason: "invalid_input",
        effect: "none",
      });
      expect(snapshot(dir), label).toEqual(before);
    }
    expect(injection.calls.filter((call) => !observing.has(call.fn))).toEqual([]);
  });

  test("content over the trusted-file ceiling is refused and nothing is created", async () => {
    const dir = makeDir();
    const { version } = await open(dir).read();
    await refusal(() => open(dir).write(version, "x".repeat(trustedFile.trustedFileMaxBytes + 1)), {
      operation: "write",
      reason: "too_large",
      effect: "none",
    });
    expect(entries(dir)).toEqual([]);
  });
});

/* ----------------------------- explicit handover ----------------------------- */

describe("explicit handover", () => {
  test("a previous writer that is still running stops the write and only the write", async () => {
    const dir = makeDir();
    await created(dir, 1);
    const before = snapshot(dir);
    const current = await open(dir).read();
    const denied = open(dir, { ...HANDOVER, previousWriterPid: process.pid });
    resetTrace();
    const error = await refusal(() => denied.write(current.version, graph(2)), {
      operation: "write",
      reason: "previous_writer_alive",
      effect: "none",
    });
    expect(error.residue).toEqual([]);
    expectNoAttempt();
    expect(snapshot(dir)).toEqual(before);
    expect(await denied.read()).toEqual(current);
    // The refusal poisoned nothing: the properly handed-over journal proceeds.
    await open(dir).write(current.version, graph(2));
    expect(text(dir)).toBe(graph(2));
  });
});

/* --------------------------- foreign lock and leftovers --------------------------- */

describe("foreign lock and leftovers", () => {
  test("a lock held by a live process is neither waited for, stolen nor broken", async () => {
    const dir = makeDir();
    const { version } = await created(dir, 1);
    const holder = spawnHolder(dir, "release");
    const { token, pid } = await waitForLock(dir);
    expect(pid).toBe(holder.pid);
    expect(pid).not.toBe(process.pid);
    const before = snapshot(dir);
    resetTrace();
    const started = Date.now();
    await refusal(() => open(dir).write(version, graph(2)), { operation: "write", reason: "lock_held", effect: "none" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(lockAttempts()).toHaveLength(1);
    expect(writesToSchemeEntries(SCHEME_ENTRIES)).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
    expect(JSON.parse(text(dir, LOCK))).toMatchObject({ token, pid });

    // Released by its owner: the same write goes through and the lock is gone.
    holder.stdin.write("release\n");
    holder.stdin.flush();
    expect(await holder.exited).toBe(0);
    await open(dir).write(version, graph(2));
    expect(text(dir)).toBe(graph(2));
    expect(entries(dir)).toEqual([NAME, BAK]);
  });

  test("a lock left by a dead holder stops writes, is never cleaned, and reads still work", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    const holder = spawnHolder(dir, "abandon");
    await waitForLock(dir);
    expect(await holder.exited).toBe(0);
    const before = snapshot(dir);
    resetTrace();
    await refusal(() => journal.write(version, graph(2)), { operation: "write", reason: "lock_held", effect: "none" });
    expect(lockAttempts()).toHaveLength(1);
    expect(writesToSchemeEntries(SCHEME_ENTRIES)).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
    expect(entries(dir)).toEqual([NAME, LOCK]);
    expect(await journal.read()).toEqual({ version, data: graph(1) });
  });

  test("leftovers of an unfinished write stop every write and stay in place", async () => {
    const leftovers: ReadonlyArray<[string, string]> = [
      ["staging", TMP],
      ["journal", JOURNAL],
      ["displaced backup", PREV],
    ];
    for (const [label, entry] of leftovers) {
      const dir = makeDir();
      const { journal, version } = await created(dir, 1);
      seed(dir, "left behind", entry);
      const before = snapshot(dir);
      resetTrace();
      await refusal(() => journal.write(version, graph(2)), { operation: "write", reason: "recovery_required", effect: "none" });
      expectNoAttempt();
      expect(snapshot(dir), label).toEqual(before);
      expect(await journal.read()).toEqual({ version, data: graph(1) });
    }
    const dir = makeDir();
    seed(dir, graph(1), BAK);
    const before = snapshot(dir);
    const { version } = await open(dir).read();
    await refusal(() => open(dir).write(version, graph(2)), { operation: "write", reason: "recovery_required", effect: "none" });
    expect(snapshot(dir)).toEqual(before);
  });

  test("an entry that is not part of the file stops writes and is left alone", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    seed(dir, "notes", "operator.txt");
    const before = snapshot(dir);
    await refusal(() => journal.write(version, graph(2)), { operation: "write", reason: "unknown_entry", effect: "none" });
    expect(snapshot(dir)).toEqual(before);
    expect(await journal.read()).toEqual({ version, data: graph(1) });
  });
});

/* ------------------------------ uncertain outcomes ------------------------------ */

describe("uncertain outcomes", () => {
  test("a failed replace is reported uncertain, keeps every recovery copy, and is never retried or cleaned", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    arm({ fn: "renameSync", touching: NAME, throwCode: "EIO" });
    resetTrace();
    const error = await refusal(() => journal.write(version, graph(2)), {
      operation: "write",
      reason: "uncertain",
      effect: "uncertain",
    });
    expect(error.code).toBe("EIO");
    expect(error.syscall).toBe("rename");
    expect(error.residue).toEqual([]);
    expect(injection.armed).toEqual([]);
    expect(callsTouching(NAME, "renameSync")).toHaveLength(1);
    expect(lockAttempts()).toHaveLength(1);
    // The original is untouched, the new content and the intent record remain, the lock is released.
    expect(text(dir)).toBe(graph(1));
    expect(text(dir, BAK)).toBe(graph(1));
    expect(text(dir, TMP)).toBe(graph(2));
    expect(JSON.parse(text(dir, JOURNAL))).toMatchObject({ state: "uncertain", operation: "replace" });
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL, TMP]);

    // Later writes stop, nothing is cleaned up, and a read still shows the original.
    const stopped = snapshot(dir);
    resetTrace();
    await refusal(() => journal.write(version, graph(3)), { operation: "write", reason: "recovery_required", effect: "none" });
    await refusal(async () => journal.write((await journal.read()).version, graph(3)), {
      operation: "write",
      reason: "recovery_required",
      effect: "none",
    });
    expectNoAttempt();
    expect(snapshot(dir)).toEqual(stopped);
    expect(await journal.read()).toEqual({ version, data: graph(1) });
  });

  test("a committed write that could not remove its own journal is reported as written with residue", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    arm({ fn: "unlinkSync", touching: JOURNAL, throwCode: "EPERM" });
    resetTrace();
    const error = await refusal(() => journal.write(version, graph(2)), {
      operation: "write",
      reason: "residue",
      effect: "written",
    });
    expect(error.residue).toEqual(["journal"]);
    expect(callsTouching(NAME, "renameSync")).toHaveLength(1);
    expect(callsTouching(JOURNAL, "unlinkSync")).toHaveLength(1);
    expect(text(dir)).toBe(graph(2));
    expect(text(dir, BAK)).toBe(graph(1));
    expect(entries(dir)).toEqual([NAME, BAK, JOURNAL]);

    const stopped = snapshot(dir);
    const { version: current } = await journal.read();
    resetTrace();
    await refusal(() => journal.write(current, graph(3)), { operation: "write", reason: "recovery_required", effect: "none" });
    expectNoAttempt();
    expect(snapshot(dir)).toEqual(stopped);
    expect(await journal.read()).toEqual({ version: current, data: graph(2) });
  });
});

/* ------------------------------ redacted errors ------------------------------ */

describe("redacted errors", () => {
  // `message` is own but non-enumerable under JavaScriptCore; it is checked by text above.
  const surface = (error: JournalError): string[] => Object.keys(error).filter((key) => key !== "message").sort();

  test("no refusal carries a path, content, the found state, the recovery map or a raw cause", async () => {
    const dir = makeDir();
    const { journal, version } = await created(dir, 1);
    await journal.write(version, graph(2));
    const current = await journal.read();
    // version_mismatch: the trusted-file failure carries `found` with the current digest.
    const stale = await refusal(() => journal.write(version, graph(3)), {
      operation: "write",
      reason: "version_mismatch",
      effect: "none",
    });
    expect(JSON.stringify(stale).includes(current.version)).toBe(false);
    expect(JSON.stringify(stale).includes(sha(graph(2)))).toBe(false);
    expect(JSON.stringify(stale).includes(sha(graph(3)))).toBe(false);
    expect(surface(stale)).toEqual(["effect", "name", "operation", "reason", "residue"]);
    // unsafe_directory: the OS error names the path; only its class survives.
    const missing = await refusal(() => open(path.join(dir, "nowhere")).read(), {
      operation: "read",
      reason: "unsafe_directory",
      effect: "none",
    });
    expect(missing.code).toBe("ENOENT");
    expect(missing.syscall).toBe("lstat");
    expect(surface(missing)).toEqual(["code", "effect", "name", "operation", "reason", "residue", "syscall"]);
    // uncertain: the trusted-file failure carries a recovery map and a detail.
    arm({ fn: "renameSync", touching: NAME, throwCode: "EACCES" });
    const uncertain = await refusal(() => journal.write(current.version, graph(4)), {
      operation: "write",
      reason: "uncertain",
      effect: "uncertain",
    });
    expect(uncertain.code).toBe("EACCES");
    expect(surface(uncertain)).toEqual(["code", "effect", "name", "operation", "reason", "residue", "syscall"]);
    for (const error of [stale, missing, uncertain]) {
      expect(String(error)).toBe(`HandoffJournalError: ${error.message}`);
      expect(error).toBeInstanceOf(Error);
      expect(typeof error.stack).toBe("string");
      expect((error.stack ?? "").length).toBeGreaterThan(0);
    }
  });
});
