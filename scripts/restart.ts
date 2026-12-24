/**
 * Offline preview CLI for the restart/resume executor.
 *
 * Default (and only) mode is a local, offline preview: it reads the
 * candidate package file the caller names, prints a redacted manifest
 * (package digest/size, target fingerprints, both deadlines, plan
 * digest) plus the items that still require separate read-only
 * verification. It does not query any host/service, touch the worktree
 * configuration, submit background jobs, restart anything, or accept a
 * CLI approval flag.
 *
 * Live execution is deliberately NOT wired in this file: no provable
 * real executor (host/desktop/resume adapters over the ports in
 * `restart-core.ts`) is provided, so `--live`/`--execute`/`--apply`
 * fail closed with exit 2 and no success claim. A future, separately
 * approved wiring may inject real ports into `runRestartOnce`; this
 * CLI must never forge approval or fake success.
 *
 * This file and `scripts/verify-host.ts` are retained local execution
 * contracts; their gates belong to this repository. The archive SHA-256
 * recorded here identifies the package only: it never substitutes for the
 * review manifest digest of the listed plugin files, the desktop
 * application's approval hash or the `restart-core.ts` plan digest.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import {
  computePlanDigest,
  validatePlan,
  type RestartPlan,
} from "./restart-core";

export const LIVE_EXECUTOR_WIRED = false;

const USAGE = [
  "usage: bun run scripts/restart.ts --session <id> --app <name> --bundle-id <id>",
  "  --cli <ref> --worktree <path> --package <file.tgz> --task <task-ref>",
  "  --task-deadline <ISO8601|epoch-ms> --recovery-deadline <ISO8601|epoch-ms>",
  "  [--authorization-channel <ref>] [--help]",
  "preview is offline; --live/--execute/--apply are refused (no provable executor)",
].join("\n");

export interface PackageSummary {
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly tarEntryCount: number | null;
  readonly packageName: string | null;
  readonly packageVersion: string | null;
}

export interface CliFlags {
  readonly values: ReadonlyMap<string, string>;
}

const VALUE_FLAGS = new Set([
  "session",
  "app",
  "bundle-id",
  "cli",
  "worktree",
  "package",
  "task",
  "task-deadline",
  "recovery-deadline",
  "authorization-channel",
]);

function parseArgs(argv: string[]): CliFlags | { readonly error: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) return { error: `unexpected argument: ${arg}` };
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (name === "help") {
      values.set(name, "true");
      continue;
    }
    if (name === "live" || name === "execute" || name === "apply") {
      values.set(name, "true");
      continue;
    }
    if (!VALUE_FLAGS.has(name)) return { error: `unknown flag: --${name}` };
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { error: `flag --${name} requires a value` };
      }
      value = next;
      i++;
    }
    values.set(name, value);
  }
  return { values };
}

/** Minimal tar reader for a gzipped candidate archive (names + sizes). */
function readTarEntries(data: Buffer): Array<{ name: string; body: Buffer }> {
  const entries: Array<{ name: string; body: Buffer }> = [];
  let offset = 0;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.toString("utf8", 0, 100).replace(/\0.*$/s, "");
    const prefix = header.toString("utf8", 345, 500).replace(/\0.*$/s, "");
    const sizeText = header.toString("utf8", 124, 136).replace(/\0.*$/s, "").trim();
    const size = sizeText === "" ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0) break;
    const typeFlag = String.fromCharCode(header[156] as number);
    const bodyStart = offset + 512;
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    if (name && typeFlag !== "5") {
      entries.push({ name, body: data.subarray(bodyStart, bodyStart + size) });
    }
    offset = bodyStart + Math.ceil(size / 512) * 512;
    if (entries.length > 10_000) break;
  }
  return entries;
}

export function readPackageSummary(packagePath: string): PackageSummary {
  const bytes = readFileSync(packagePath);
  const summary: PackageSummary & { tarEntryCount: number | null } = {
    fileName: path.basename(packagePath),
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    tarEntryCount: null,
    packageName: null,
    packageVersion: null,
  };
  try {
    const entries = readTarEntries(gunzipSync(bytes));
    if (entries.length === 0) return summary;
    const manifestEntry = entries.find(
      (entry) => entry.name === "package/package.json" || entry.name.endsWith("/package.json"),
    );
    let packageName: string | null = null;
    let packageVersion: string | null = null;
    if (manifestEntry) {
      const parsed = JSON.parse(manifestEntry.body.toString("utf8")) as Record<string, unknown>;
      if (typeof parsed["name"] === "string") packageName = parsed["name"];
      if (typeof parsed["version"] === "string") packageVersion = parsed["version"];
    }
    return { ...summary, tarEntryCount: entries.length, packageName, packageVersion };
  } catch {
    return summary;
  }
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function parseDeadlineMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

function emitJson(payload: Record<string, unknown>): void {
  console.log(JSON.stringify(payload, null, 2));
}

function emitError(code: string, message: string, details?: string[]): void {
  console.error(JSON.stringify({ error: code, message, ...(details ? { details } : {}) }));
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    emitError("usage", parsed.error);
    console.error(USAGE);
    return 1;
  }
  const flags = parsed.values;
  if (flags.has("help")) {
    console.log(USAGE);
    return 0;
  }

  if (flags.has("live") || flags.has("execute") || flags.has("apply")) {
    emitJson({
      mode: "live",
      live: false,
      status: "blocked",
      code: "NO_PROVABLE_LIVE_EXECUTOR",
      error:
        "no provable real executor is wired in this build; refusing live execution. " +
        "The offline preview and injected-port state machine are the only paths available.",
    });
    return 2;
  }

  const required = [
    "session",
    "app",
    "bundle-id",
    "cli",
    "worktree",
    "package",
    "task",
    "task-deadline",
    "recovery-deadline",
  ] as const;
  const missing = required.filter((name) => !flags.get(name));
  if (missing.length > 0) {
    emitError("usage", `missing required flags: ${missing.map((n) => `--${n}`).join(", ")}`);
    console.error(USAGE);
    return 1;
  }

  const taskDeadlineMs = parseDeadlineMs(flags.get("task-deadline") as string);
  const recoveryDeadlineMs = parseDeadlineMs(flags.get("recovery-deadline") as string);
  if (taskDeadlineMs === null || recoveryDeadlineMs === null) {
    emitError("usage", "deadlines must be ISO8601 timestamps or epoch milliseconds");
    return 1;
  }

  const packagePath = flags.get("package") as string;
  let packageSummary: PackageSummary;
  try {
    const stats = statSync(packagePath);
    if (!stats.isFile()) {
      emitError("package", "candidate package must be a regular file (e.g. a .tgz archive)");
      return 1;
    }
    packageSummary = readPackageSummary(packagePath);
  } catch {
    emitError("package", "candidate package cannot be read");
    return 1;
  }

  const worktree = flags.get("worktree") as string;
  let worktreeExists: boolean | null = null;
  try {
    worktreeExists = statSync(worktree).isDirectory();
  } catch {
    worktreeExists = false;
  }

  const plan: RestartPlan = {
    sessionID: flags.get("session") as string,
    appName: flags.get("app") as string,
    appBundleID: flags.get("bundle-id") as string,
    cliRef: flags.get("cli") as string,
    worktree,
    packageDigest: packageSummary.sha256,
    ...(packageSummary.packageName ? { packageName: packageSummary.packageName } : {}),
    ...(packageSummary.packageVersion ? { packageVersion: packageSummary.packageVersion } : {}),
    taskRef: flags.get("task") as string,
    authorizationChannelRef: flags.get("authorization-channel") ?? "unconfirmed",
    taskDeadlineMs,
    recoveryDeadlineMs,
  };
  const planIssues = validatePlan(plan);
  if (planIssues.length > 0) {
    emitError("plan", "plan is invalid", planIssues);
    return 1;
  }
  const planDigest = computePlanDigest(plan);

  const toVerify: string[] = [
    "whether the actual host and plugin versions match the pinned task versions",
    "whether any other session is active in the designated host (separate read-only check required)",
    "whether the target session is idle in the designated host",
    "whether the independent recovery worker is confirmed started, holds the unique write lock, and persisted its recovery record",
    "whether the designated app/bundle and CLI are the explicitly approved targets",
    "whether the target worktree already contains a plugin config, link, or conflict",
    "whether the plugin authorization channel is confirmed (independent channel or agreed manual step)",
    "whether plugin trust can be revoked and reconfirmed during rollback",
  ];
  if (packageSummary.tarEntryCount === null) {
    toVerify.push("whether the candidate package archive contents can be inspected (tar listing unavailable)");
  }
  if (flags.get("authorization-channel") === undefined) {
    toVerify.push("the authorization channel reference (not supplied; recorded as unconfirmed)");
  }
  if (worktreeExists !== true) {
    toVerify.push("whether the designated worktree exists and is the intended target");
  }

  const sessionRaw = plan.sessionID;
  emitJson({
    mode: "preview",
    live: false,
    status: "preview-only",
    target: {
      sessionFingerprint: fingerprint(sessionRaw),
      sessionTail: sessionRaw.slice(-4),
      appName: plan.appName,
      appBundleID: plan.appBundleID,
      cliRefBasename: path.basename(plan.cliRef),
      worktreeBasename: path.basename(path.resolve(worktree)),
      worktreeExists,
    },
    task: {
      ref: plan.taskRef.length <= 80 ? plan.taskRef : fingerprint(plan.taskRef),
      taskDeadline: isoOf(taskDeadlineMs),
      recoveryDeadline: isoOf(recoveryDeadlineMs),
      authorizationChannelRef: plan.authorizationChannelRef,
    },
    package: packageSummary,
    planDigest,
    approval: {
      boundTo: [
        "packageDigest",
        "target(app,bundleId,cli,worktree)",
        "session",
        "task",
        "taskDeadline",
        "recoveryDeadline",
        "authorizationChannel",
      ],
      executionIDConsumption: "one-time-only-at-execution",
      cliApprovalAccepted: false,
    },
    toVerify,
    gaps: [
      "no real host/desktop/resume executor is wired in this build; live execution is refused",
      "desktop authorization is never simulated or clicked by this tool",
      "preview performs no service query and does not prove the session state",
    ],
  });
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
