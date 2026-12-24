/**
 * Offline restart / resume orchestration state machine.
 *
 * This module is the reusable core for `scripts/restart.ts`. It performs
 * NO host, desktop, filesystem, process or service I/O itself: every side
 * effect goes through the explicitly injected narrow ports below, which a
 * future host wiring (reviewed and approved separately) must supply.
 * There is intentionally no default/live port implementation here, so
 * importing this module cannot restart anything, approve anything, or
 * fabricate a success.
 *
 * Safety invariants:
 * - Approval is bound to a plan digest covering the package digest,
 *   app/bundle/cli/worktree target, session, task, authorization channel
 *   and both deadlines. Any mismatch stops before any port side effect.
 * - The execution ID is consumed exactly once through the injected
 *   ledger, after binding/deadline validation and before any mutation.
 *   A replay is rejected without touching the target again.
 * - Deadlines and activity are re-checked immediately before every
 *   mutation (install, restart, authorization wait, resume, and each
 *   rollback step: remove, restart, trust revocation), and deadlines
 *   are re-judged after every long-running port call returns. A busy
 *   target is never restart-interrupted. Busy, unknown, malformed or
 *   other-active states stop the run; only an idle target with no
 *   other active session (and no unknown other-session state) is
 *   mutated.
 * - Installation is allowed only after the independent recovery worker
 *   is *confirmed ready* (started, holding the unique write lock, with
 *   its recovery record persisted). "Submitted" is not readiness.
 * - Resume happens at most once. An unknown/lost resume receipt is
 *   never retried blindly. After a successful resume the task is never
 *   interrupted immediately: the machine waits for a completion
 *   signal or the task deadline. A completion arriving after the task
 *   deadline is not a success. On timely completion the run still
 *   defaults to rollback inside the recovery window, and only a
 *   confirmed recovery may be reported as final success. A blocked
 *   rollback, whether it follows a timely completion or a failure of the
 *   main flow, is reported as a failure with stage `rollback`,
 *   `recovered: false` and `recoveryInfo` retained.
 * - An install that throws or returns a malformed receipt is an
 *   uncertain write: it is never assumed side-effect-free and never
 *   blindly deleted (only an explicit conflict/failed receipt, which
 *   contractually creates nothing, counts as known-empty).
 * - Rollback removes only the file this run created and only while its
 *   content digest is unchanged. External modification, a newly active
 *   other session, an expired recovery window, or unprovable trust
 *   revocation all stop rollback and retain recovery information;
 *   "recovered" is claimed only when revocation is confirmed.
 *   Standalone rollback additionally requires the persisted recovery
 *   record to match the plan digest and the recovery worker to be
 *   re-confirmed ready holding its lock.
 * - Rollback window: after every successful activity probe the clock is
 *   re-judged before the next step (digest read, removal, rollback restart,
 *   trust revocation). A non-finite clock or a time past the recovery
 *   deadline returns `ROLLBACK_WINDOW_EXPIRED` and starts no further
 *   operation. The recovery deadline instant itself is still inside the
 *   window; the task and approval deadlines are exceeded once reached.
 *   `rolledBack` is false until removal is confirmed and true afterwards.
 *   An activity refusal or failed probe keeps its own code. A trust
 *   exception or missing confirmation stays `ROLLBACK_TRUST_UNCONFIRMED`;
 *   only a successful revocation receipt triggers the final window
 *   re-check, so a late confirmation is never `recovered`. An operation
 *   already issued is judged by its receipt; it is never reported as
 *   cancelled.
 *
 * Live-acceptance boundaries for any future port wiring (no live port and
 * no persistent execution-ID ledger exists in this repository, see
 * `createInMemoryExecutionLedger`; the checks below cannot be replaced by
 * an offline result):
 * - Four digests are distinct and never interchangeable: the review
 *   manifest digest (bound to the listed plugin files), the desktop
 *   application's approval hash (the application's own digest of the file
 *   it approved), the `.tgz` archive SHA-256 recorded by
 *   `scripts/restart.ts`, and the plan digest above.
 * - An external app/service/session restart worker is not an
 *   implementation of these ports. Use it only within its verified
 *   capabilities, after the read-only plan passed, the exact rollout was
 *   approved and every gate here is proven; otherwise stop. Never delegate
 *   install, trust revocation or rollback to a restart-only worker: its
 *   lock, sealed plan and stable resume ID do not prove that the deadline
 *   window, revocation or rollback contracts ran.
 * - No operation while another session is active, and no flag or setting
 *   relaxes this. Never substitute a global `location.reload` for the
 *   single-project reload, and never call a service `stop` that may kill it
 *   forcefully.
 * - Install only an exclusively newly created project config. An existing
 *   file, a link, another active session or unknown state stops the run.
 *   Before installation the independent recovery process must already hold
 *   the unique write lock and have persisted its record; submitting a start
 *   request is not proof that recovery exists.
 * - Before a revert, verify identity and content are unchanged; after it,
 *   separately verify the app, the service, the original session and plugin
 *   recovery.
 * - Before the single continuation with a stable ID (`session.synthetic`),
 *   submitted to the ORIGINAL session only and never to a new or substitute
 *   session, probe the pending-revert state and confirm through a project
 *   probe that the exact package is loaded. Submit at most once; never retry
 *   blindly on an unknown receipt. An enqueue or delivery receipt is not task
 *   completion, and worker health is not plugin behaviour.
 * - Ports never inspect credentials or unrelated sessions and never retain
 *   prompts, raw quota or raw logs.
 */
import { createHash } from "node:crypto";

export interface RestartPlan {
  readonly sessionID: string;
  readonly appName: string;
  readonly appBundleID: string;
  readonly cliRef: string;
  readonly worktree: string;
  readonly packageDigest: string;
  readonly packageName?: string;
  readonly packageVersion?: string;
  readonly taskRef: string;
  readonly authorizationChannelRef: string;
  readonly taskDeadlineMs: number;
  readonly recoveryDeadlineMs: number;
}

export interface ApprovalBinding {
  readonly executionID: string;
  readonly planDigest: string;
  readonly expiresAtMs: number;
}

export interface ClockPort {
  nowMs(): number;
  sleepMs(ms: number): Promise<void>;
}

export interface ActivitySnapshot {
  readonly target: "idle" | "busy" | "unknown";
  readonly otherActive: boolean | "unknown";
}

export interface ActivityPort {
  check(input: { readonly sessionID: string }): Promise<ActivitySnapshot>;
}

export type RecoveryReadiness =
  | {
      readonly kind: "ready";
      readonly workerRef: string;
      readonly lockRef: string;
      readonly recordRef: string;
    }
  | { readonly kind: "submitted" }
  | { readonly kind: "not-ready"; readonly reasonCode?: string };

export interface RecoveryPort {
  ensureReady(input: {
    readonly sessionID: string;
    readonly worktree: string;
    readonly executionID: string;
  }): Promise<RecoveryReadiness>;
}

export type FileInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "exists" }
  | { readonly kind: "unknown" };

export type FileInstallResult =
  | { readonly kind: "created"; readonly createdPath: string; readonly contentDigest: string }
  | { readonly kind: "conflict" }
  | { readonly kind: "failed"; readonly reasonCode?: string };

export type CreatedDigestResult =
  | { readonly kind: "ok"; readonly digest: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown" };

export type FileRemoveResult =
  | { readonly kind: "removed" }
  | { readonly kind: "changed" }
  | { readonly kind: "failed"; readonly reasonCode?: string };

export interface FilePort {
  inspectTarget(input: { readonly worktree: string }): Promise<FileInspection>;
  install(input: {
    readonly worktree: string;
    readonly packageDigest: string;
  }): Promise<FileInstallResult>;
  readCreatedDigest(input: { readonly createdPath: string }): Promise<CreatedDigestResult>;
  removeCreated(input: {
    readonly createdPath: string;
    readonly expectedDigest: string;
  }): Promise<FileRemoveResult>;
}

export interface RestartPort {
  restartTarget(input: {
    readonly appName: string;
    readonly appBundleID: string;
    readonly cliRef: string;
    readonly worktree: string;
    readonly phase: "install" | "rollback";
  }): Promise<{ readonly kind: "ok" } | { readonly kind: "failed"; readonly reasonCode?: string }>;
}

export interface DesktopPort {
  awaitAuthorization(input: {
    readonly appName: string;
    readonly appBundleID: string;
    readonly packageDigest: string;
    readonly authorizationChannelRef: string;
  }): Promise<{ readonly kind: "approved" } | { readonly kind: "blocked" } | { readonly kind: "unknown" }>;
}

export interface PluginVerifyPort {
  verifyLoaded(input: {
    readonly sessionID: string;
    readonly packageDigest: string;
  }): Promise<
    | { readonly kind: "loaded"; readonly packageDigest: string }
    | { readonly kind: "not-loaded" }
    | { readonly kind: "unknown" }
  >;
}

export interface ResumePort {
  resumeOnce(input: {
    readonly sessionID: string;
    readonly taskRef: string;
    readonly executionID: string;
  }): Promise<
    | { readonly kind: "accepted"; readonly resumeRef: string }
    | { readonly kind: "already-running" }
    | { readonly kind: "unknown" }
    | { readonly kind: "failed"; readonly reasonCode?: string }
  >;
  observeTask(input: {
    readonly sessionID: string;
    readonly taskRef: string;
  }): Promise<{ readonly kind: "running" | "completed" | "failed" | "unknown" }>;
}

export interface TrustPort {
  revokeAndConfirm(input: {
    readonly packageDigest: string;
    readonly worktree: string;
  }): Promise<{ readonly kind: "revoked-confirmed" } | { readonly kind: "not-confirmed" }>;
}

export interface ExecutionLedgerPort {
  /** Returns true only for the first consumption of this execution ID. */
  tryConsume(input: {
    readonly executionID: string;
    readonly planDigest: string;
  }): Promise<boolean>;
}

export interface RestartPorts {
  readonly clock: ClockPort;
  readonly activity: ActivityPort;
  readonly recovery: RecoveryPort;
  readonly files: FilePort;
  readonly restart: RestartPort;
  readonly desktop: DesktopPort;
  readonly plugin: PluginVerifyPort;
  readonly resume: ResumePort;
  readonly trust: TrustPort;
  readonly ledger: ExecutionLedgerPort;
}

export interface RunRestartOptions {
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
}

export interface RecoveryInfo {
  readonly executionID: string;
  readonly planDigest: string;
  readonly sessionID: string;
  readonly worktree: string;
  readonly createdPath: string | null;
  readonly installedDigest: string | null;
  readonly workerRef: string | null;
  readonly lockRef: string | null;
  readonly recordRef: string | null;
  readonly recoveryDeadlineMs: number;
  readonly stage: string;
  /** True when the install write outcome could not be determined. */
  readonly installUncertain?: boolean;
}

export type RestartStage =
  | "validation"
  | "approval"
  | "activity"
  | "recovery-readiness"
  | "install"
  | "restart"
  | "desktop-authorization"
  | "plugin-load"
  | "resume"
  | "task-wait"
  | "rollback";

export type RestartFailureCode =
  | "PLAN_INVALID"
  | "APPROVAL_BINDING_MISMATCH"
  | "APPROVAL_EXPIRED"
  | "TASK_DEADLINE_EXCEEDED"
  | "DUPLICATE_EXECUTION"
  | "ACTIVITY_BUSY"
  | "ACTIVITY_UNKNOWN"
  | "OTHER_ACTIVE_SESSIONS"
  | "RECOVERY_NOT_READY"
  | "INSTALL_CONFLICT"
  | "INSTALL_FAILED"
  | "RESTART_FAILED"
  | "DESKTOP_AUTHORIZATION_BLOCKED"
  | "PLUGIN_LOAD_UNCONFIRMED"
  | "RESUME_RECEIPT_UNKNOWN"
  | "RESUME_FAILED"
  | "TASK_FAILED"
  | "TASK_OBSERVATION_UNKNOWN"
  | "EXTERNAL_MODIFICATION"
  | "ROLLBACK_WINDOW_EXPIRED"
  | "ROLLBACK_BLOCKED_ACTIVITY"
  | "ROLLBACK_FAILED"
  | "ROLLBACK_TRUST_UNCONFIRMED"
  | "PORT_UNAVAILABLE";

export type RestartResult =
  | {
      readonly status: "succeeded";
      readonly executionID: string;
      readonly planDigest: string;
      readonly packageDigest: string;
      readonly resume: "resumed" | "already-running";
      readonly rolledBack: true;
      readonly recovered: true;
      readonly finishedAtMs: number;
      readonly recoveryInfo: RecoveryInfo;
    }
  | {
      readonly status: "failed";
      readonly executionID: string | null;
      readonly planDigest: string | null;
      readonly stage: RestartStage;
      readonly code: RestartFailureCode;
      readonly finishedAtMs: number;
      readonly installed: boolean;
      readonly rolledBack: boolean;
      readonly recovered: boolean;
      readonly recoveryInfo: RecoveryInfo | null;
    };

export type RollbackResult =
  | {
      readonly status: "rolled-back";
      readonly executionID: string;
      readonly recovered: true;
      readonly finishedAtMs: number;
      readonly recoveryInfo: RecoveryInfo;
    }
  | {
      readonly status: "failed";
      readonly executionID: string;
      readonly stage: "rollback";
      readonly code: RestartFailureCode;
      readonly finishedAtMs: number;
      readonly rolledBack: boolean;
      readonly recovered: boolean;
      readonly recoveryInfo: RecoveryInfo;
    };

const DIGEST_RE = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function computePlanDigest(plan: RestartPlan): string {
  const canonical = {
    appBundleID: plan.appBundleID,
    appName: plan.appName,
    authorizationChannelRef: plan.authorizationChannelRef,
    cliRef: plan.cliRef,
    packageDigest: plan.packageDigest,
    packageName: plan.packageName ?? null,
    packageVersion: plan.packageVersion ?? null,
    recoveryDeadlineMs: plan.recoveryDeadlineMs,
    sessionID: plan.sessionID,
    taskDeadlineMs: plan.taskDeadlineMs,
    taskRef: plan.taskRef,
    worktree: plan.worktree,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function validatePlan(plan: RestartPlan): string[] {
  if (!isRecord(plan)) return ["plan-missing"];
  const issues: string[] = [];
  for (const field of [
    "sessionID",
    "appName",
    "appBundleID",
    "cliRef",
    "worktree",
    "taskRef",
    "authorizationChannelRef",
  ] as const) {
    if (!nonEmptyString(plan[field])) issues.push(`${field}-missing`);
  }
  if (typeof plan.packageDigest !== "string" || !DIGEST_RE.test(plan.packageDigest)) {
    issues.push("packageDigest-invalid");
  }
  if (!Number.isFinite(plan.taskDeadlineMs) || !Number.isFinite(plan.recoveryDeadlineMs)) {
    issues.push("deadline-invalid");
  } else if (plan.recoveryDeadlineMs <= plan.taskDeadlineMs) {
    issues.push("recoveryDeadline-not-after-taskDeadline");
  }
  return issues;
}

/**
 * In-memory one-time ledger for synthetic tests and future wiring tests. It
 * is the only ledger in this repository: its record dies with the process,
 * so the once-only replay check is not persistent across processes or
 * restarts. A live wiring must supply a persistent ledger; none is wired.
 */
export function createInMemoryExecutionLedger(): ExecutionLedgerPort {
  const consumed = new Set<string>();
  return {
    async tryConsume(input) {
      if (consumed.has(input.executionID)) return false;
      consumed.add(input.executionID);
      return true;
    },
  };
}

interface RunContext {
  plan: RestartPlan;
  planDigest: string;
  executionID: string;
  createdPath: string | null;
  installedDigest: string | null;
  installUncertain: boolean;
  workerRef: string | null;
  lockRef: string | null;
  recordRef: string | null;
}

function recoveryInfoOf(ctx: RunContext, stage: string): RecoveryInfo {
  return {
    executionID: ctx.executionID,
    planDigest: ctx.planDigest,
    sessionID: ctx.plan.sessionID,
    worktree: ctx.plan.worktree,
    createdPath: ctx.createdPath,
    installedDigest: ctx.installedDigest,
    workerRef: ctx.workerRef,
    lockRef: ctx.lockRef,
    recordRef: ctx.recordRef,
    recoveryDeadlineMs: ctx.plan.recoveryDeadlineMs,
    stage,
    installUncertain: ctx.installUncertain,
  };
}

interface RollbackOutcome {
  readonly rolledBack: boolean;
  readonly recovered: boolean;
  readonly code?: RestartFailureCode;
}

function parseActivity(value: unknown): ActivitySnapshot | null {
  if (!isRecord(value)) return null;
  const target = value["target"];
  const otherActive = value["otherActive"];
  if (target !== "idle" && target !== "busy" && target !== "unknown") return null;
  if (otherActive !== true && otherActive !== false && otherActive !== "unknown") return null;
  return { target, otherActive };
}

type GateResult =
  | { readonly ok: true; readonly snapshot: ActivitySnapshot }
  | { readonly ok: false; readonly code: RestartFailureCode };

async function checkActivityGate(
  ports: RestartPorts,
  sessionID: string,
): Promise<GateResult> {
  let raw: unknown;
  try {
    raw = await ports.activity.check({ sessionID });
  } catch {
    return { ok: false, code: "ACTIVITY_UNKNOWN" };
  }
  const snapshot = parseActivity(raw);
  if (!snapshot) return { ok: false, code: "ACTIVITY_UNKNOWN" };
  if (snapshot.otherActive === true) return { ok: false, code: "OTHER_ACTIVE_SESSIONS" };
  if (snapshot.otherActive === "unknown" || snapshot.target === "unknown") {
    return { ok: false, code: "ACTIVITY_UNKNOWN" };
  }
  if (snapshot.target === "busy") return { ok: false, code: "ACTIVITY_BUSY" };
  return { ok: true, snapshot };
}

async function rollbackInstalled(
  ctx: RunContext,
  ports: RestartPorts,
): Promise<RollbackOutcome> {
  if (!ctx.createdPath || !ctx.installedDigest) {
    // No positively identified created file (e.g. an uncertain install
    // write): never blind-delete and never claim recovery.
    return { rolledBack: false, recovered: false, code: "ROLLBACK_FAILED" };
  }
  const createdPath = ctx.createdPath;
  const installedDigest = ctx.installedDigest;
  const recoveryExpired = (): boolean => {
    const now = ports.clock.nowMs();
    return !Number.isFinite(now) || now > ctx.plan.recoveryDeadlineMs;
  };
  const windowOutcome = (rolledBack: boolean): RollbackOutcome => ({
    rolledBack,
    recovered: false,
    code: "ROLLBACK_WINDOW_EXPIRED",
  });
  const gateBlocked = async (rolledBack: boolean): Promise<RollbackOutcome | null> => {
    const gate = await checkActivityGate(ports, ctx.plan.sessionID);
    if (gate.ok) return null;
    return {
      rolledBack,
      recovered: false,
      code: gate.code === "ACTIVITY_BUSY" ? "ROLLBACK_BLOCKED_ACTIVITY" : gate.code,
    };
  };

  if (recoveryExpired()) return windowOutcome(false);
  const firstBlock = await gateBlocked(false);
  if (firstBlock) return firstBlock;
  if (recoveryExpired()) return windowOutcome(false);

  let digestResult: unknown;
  try {
    digestResult = await ports.files.readCreatedDigest({ createdPath });
  } catch {
    return { rolledBack: false, recovered: false, code: "EXTERNAL_MODIFICATION" };
  }
  if (
    !isRecord(digestResult) ||
    digestResult["kind"] !== "ok" ||
    digestResult["digest"] !== installedDigest
  ) {
    return { rolledBack: false, recovered: false, code: "EXTERNAL_MODIFICATION" };
  }

  // Re-judge window and activity immediately before the removal.
  if (recoveryExpired()) return windowOutcome(false);
  const removeBlock = await gateBlocked(false);
  if (removeBlock) return removeBlock;
  if (recoveryExpired()) return windowOutcome(false);

  let removeResult: unknown;
  try {
    removeResult = await ports.files.removeCreated({ createdPath, expectedDigest: installedDigest });
  } catch {
    return { rolledBack: false, recovered: false, code: "ROLLBACK_FAILED" };
  }
  if (!isRecord(removeResult) || removeResult["kind"] !== "removed") {
    return {
      rolledBack: false,
      recovered: false,
      code: isRecord(removeResult) && removeResult["kind"] === "changed"
        ? "EXTERNAL_MODIFICATION"
        : "ROLLBACK_FAILED",
    };
  }

  // Re-judge window and activity immediately before the rollback restart.
  if (recoveryExpired()) return windowOutcome(true);
  const restartBlock = await gateBlocked(true);
  if (restartBlock) return restartBlock;
  if (recoveryExpired()) return windowOutcome(true);

  let restartResult: unknown;
  try {
    restartResult = await ports.restart.restartTarget({
      appName: ctx.plan.appName,
      appBundleID: ctx.plan.appBundleID,
      cliRef: ctx.plan.cliRef,
      worktree: ctx.plan.worktree,
      phase: "rollback",
    });
  } catch {
    return { rolledBack: true, recovered: false, code: "ROLLBACK_FAILED" };
  }
  if (!isRecord(restartResult) || restartResult["kind"] !== "ok") {
    return { rolledBack: true, recovered: false, code: "ROLLBACK_FAILED" };
  }

  // Re-judge window and activity immediately before trust revocation.
  if (recoveryExpired()) return windowOutcome(true);
  const revokeBlock = await gateBlocked(true);
  if (revokeBlock) return revokeBlock;
  if (recoveryExpired()) return windowOutcome(true);

  let trustResult: unknown;
  try {
    trustResult = await ports.trust.revokeAndConfirm({
      packageDigest: ctx.plan.packageDigest,
      worktree: ctx.plan.worktree,
    });
  } catch {
    return { rolledBack: true, recovered: false, code: "ROLLBACK_TRUST_UNCONFIRMED" };
  }
  if (!isRecord(trustResult) || trustResult["kind"] !== "revoked-confirmed") {
    return { rolledBack: true, recovered: false, code: "ROLLBACK_TRUST_UNCONFIRMED" };
  }
  if (recoveryExpired()) return windowOutcome(true);
  return { rolledBack: true, recovered: true };
}

export async function rollbackRestart(
  plan: RestartPlan,
  recoveryInfo: RecoveryInfo,
  ports: RestartPorts,
): Promise<RollbackResult> {
  const planDigest = validatePlan(plan).length === 0 ? computePlanDigest(plan) : null;
  const finishFailed = (code: RestartFailureCode, rolledBack = false, recovered = false): RollbackResult => ({
    status: "failed",
    executionID: isRecord(recoveryInfo) ? String(recoveryInfo.executionID ?? "") : "",
    stage: "rollback",
    code,
    finishedAtMs: ports.clock.nowMs(),
    rolledBack,
    recovered,
    recoveryInfo,
  });
  if (!planDigest || !isRecord(recoveryInfo)) {
    return finishFailed("APPROVAL_BINDING_MISMATCH");
  }
  // The persisted recovery record must match this exact plan...
  if (
    recoveryInfo.planDigest !== planDigest ||
    recoveryInfo.sessionID !== plan.sessionID ||
    recoveryInfo.worktree !== plan.worktree ||
    recoveryInfo.recoveryDeadlineMs !== plan.recoveryDeadlineMs ||
    !nonEmptyString(recoveryInfo.executionID)
  ) {
    return finishFailed("APPROVAL_BINDING_MISMATCH");
  }
  // ...must show the recovery worker was ready holding its lock with a
  // persisted record...
  if (
    !nonEmptyString(recoveryInfo.workerRef) ||
    !nonEmptyString(recoveryInfo.lockRef) ||
    !nonEmptyString(recoveryInfo.recordRef)
  ) {
    return finishFailed("RECOVERY_NOT_READY");
  }
  // ...and must identify the exact file this run created. Without that,
  // standalone rollback cannot blind-delete anything.
  if (
    !nonEmptyString(recoveryInfo.createdPath) ||
    typeof recoveryInfo.installedDigest !== "string" ||
    !DIGEST_RE.test(recoveryInfo.installedDigest)
  ) {
    return finishFailed("ROLLBACK_FAILED");
  }
  const now = ports.clock.nowMs();
  if (!Number.isFinite(now) || now > plan.recoveryDeadlineMs) {
    return finishFailed("ROLLBACK_WINDOW_EXPIRED");
  }
  // Re-confirm the independent worker is still ready holding the same lock.
  let readiness: unknown;
  try {
    readiness = await ports.recovery.ensureReady({
      sessionID: plan.sessionID,
      worktree: plan.worktree,
      executionID: recoveryInfo.executionID,
    });
  } catch {
    return finishFailed("RECOVERY_NOT_READY");
  }
  if (
    !isRecord(readiness) ||
    readiness["kind"] !== "ready" ||
    readiness["workerRef"] !== recoveryInfo.workerRef ||
    readiness["lockRef"] !== recoveryInfo.lockRef ||
    readiness["recordRef"] !== recoveryInfo.recordRef
  ) {
    return finishFailed("RECOVERY_NOT_READY");
  }
  const ctx: RunContext = {
    plan,
    planDigest,
    executionID: recoveryInfo.executionID,
    createdPath: recoveryInfo.createdPath,
    installedDigest: recoveryInfo.installedDigest,
    installUncertain: recoveryInfo.installUncertain === true,
    workerRef: recoveryInfo.workerRef,
    lockRef: recoveryInfo.lockRef,
    recordRef: recoveryInfo.recordRef,
  };
  const outcome = await rollbackInstalled(ctx, ports);
  if (outcome.recovered && outcome.rolledBack) {
    return {
      status: "rolled-back",
      executionID: recoveryInfo.executionID,
      recovered: true,
      finishedAtMs: ports.clock.nowMs(),
      recoveryInfo: { ...recoveryInfo, stage: "rollback" },
    };
  }
  return finishFailed(outcome.code ?? "ROLLBACK_FAILED", outcome.rolledBack, outcome.recovered);
}

/**
 * Runs one approved restart + resume cycle through injected ports only.
 * Returns a discriminated result; it never throws for expected port
 * failures and never reports success without a task-completed signal.
 */
export async function runRestartOnce(
  plan: RestartPlan,
  approval: ApprovalBinding,
  ports: RestartPorts,
  options: RunRestartOptions = {},
): Promise<RestartResult> {
  const pollIntervalMs =
    Number.isFinite(options.pollIntervalMs) && (options.pollIntervalMs as number) > 0
      ? Math.floor(options.pollIntervalMs as number)
      : 1000;
  const maxPolls =
    Number.isFinite(options.maxPolls) && (options.maxPolls as number) > 0
      ? Math.floor(options.maxPolls as number)
      : 10_000;

  const planIssues = validatePlan(plan);
  const validPlanDigest = planIssues.length === 0 ? computePlanDigest(plan) : null;
  const executionID = isRecord(approval) ? (nonEmptyString(approval.executionID) ?? "") : "";

  const failNow = (
    stage: RestartStage,
    code: RestartFailureCode,
    ctx: RunContext | null,
    extra: Partial<Pick<RollbackOutcome, "rolledBack" | "recovered">> = {},
  ): RestartResult => ({
    status: "failed",
    executionID: executionID || null,
    planDigest: validPlanDigest,
    stage,
    code,
    finishedAtMs: ports.clock.nowMs(),
    installed: Boolean(ctx?.createdPath || ctx?.installUncertain),
    rolledBack: extra.rolledBack ?? false,
    recovered: extra.recovered ?? false,
    recoveryInfo: ctx ? recoveryInfoOf(ctx, stage) : null,
  });

  if (planIssues.length > 0 || !validPlanDigest) {
    return failNow("validation", "PLAN_INVALID", null);
  }
  if (
    !isRecord(approval) ||
    !executionID ||
    approval.planDigest !== validPlanDigest ||
    !Number.isFinite(approval.expiresAtMs)
  ) {
    return failNow("approval", "APPROVAL_BINDING_MISMATCH", null);
  }

  const nowAtStart = ports.clock.nowMs();
  if (!Number.isFinite(nowAtStart)) return failNow("validation", "PLAN_INVALID", null);
  if (nowAtStart >= approval.expiresAtMs) return failNow("approval", "APPROVAL_EXPIRED", null);
  if (nowAtStart >= plan.taskDeadlineMs) return failNow("approval", "TASK_DEADLINE_EXCEEDED", null);

  const ctx: RunContext = {
    plan,
    planDigest: validPlanDigest,
    executionID,
    createdPath: null,
    installedDigest: null,
    installUncertain: false,
    workerRef: null,
    lockRef: null,
    recordRef: null,
  };

  // One-time consumption happens before any mutation and is not replayable.
  let consumed = false;
  try {
    consumed = await ports.ledger.tryConsume({ executionID, planDigest: validPlanDigest });
  } catch {
    return failNow("approval", "PORT_UNAVAILABLE", ctx);
  }
  if (consumed !== true) return failNow("approval", "DUPLICATE_EXECUTION", ctx);

  const failWithRollback = async (
    stage: RestartStage,
    code: RestartFailureCode,
  ): Promise<RestartResult> => {
    // No positively identified created file: either nothing was written
    // (known-empty) or the write is uncertain. Never blind-delete, and
    // only claim recovered for the known-empty case.
    if (!ctx.createdPath) {
      return failNow(stage, code, ctx, { recovered: !ctx.installUncertain });
    }
    const outcome = await rollbackInstalled(ctx, ports);
    const effectiveCode = outcome.code ?? code;
    const effectiveStage: RestartStage = outcome.code ? "rollback" : stage;
    return failNow(effectiveStage, effectiveCode, ctx, {
      rolledBack: outcome.rolledBack,
      recovered: outcome.recovered,
    });
  };

  const runDeadlineCode = (): RestartFailureCode | null => {
    const now = ports.clock.nowMs();
    if (!Number.isFinite(now)) return "TASK_DEADLINE_EXCEEDED";
    if (now >= approval.expiresAtMs) return "APPROVAL_EXPIRED";
    if (now >= plan.taskDeadlineMs) return "TASK_DEADLINE_EXCEEDED";
    return null;
  };

  // Gate immediately before a mutation: deadlines, then idle activity,
  // then deadlines again (the activity probe itself may take time).
  // A busy target is never mutated/restart-interrupted past this gate.
  const gateIdleBefore = async (stage: RestartStage): Promise<RestartResult | null> => {
    const before = runDeadlineCode();
    if (before) {
      return ctx.createdPath
        ? failWithRollback(stage, before)
        : failNow(stage, before, ctx, { recovered: !ctx.installUncertain });
    }
    const gate = await checkActivityGate(ports, plan.sessionID);
    if (!gate.ok) {
      return ctx.createdPath
        ? failWithRollback(stage, gate.code)
        : failNow(stage, gate.code, ctx, { recovered: !ctx.installUncertain });
    }
    const after = runDeadlineCode();
    if (after) {
      return ctx.createdPath
        ? failWithRollback(stage, after)
        : failNow(stage, after, ctx, { recovered: !ctx.installUncertain });
    }
    return null;
  };

  // 1. Pre-change gate before recovery readiness.
  const firstGate = await gateIdleBefore("activity");
  if (firstGate) return firstGate;

  // 2. Independent recovery must be confirmed ready before installing.
  //    A throwing/malformed readiness probe may have started the worker
  //    anyway, so no recovery is claimed for those outcomes.
  let readiness: unknown;
  try {
    readiness = await ports.recovery.ensureReady({
      sessionID: plan.sessionID,
      worktree: plan.worktree,
      executionID,
    });
  } catch {
    return failNow("recovery-readiness", "RECOVERY_NOT_READY", ctx, { recovered: false });
  }
  if (
    !isRecord(readiness) ||
    readiness["kind"] !== "ready" ||
    !nonEmptyString(readiness["workerRef"]) ||
    !nonEmptyString(readiness["lockRef"]) ||
    !nonEmptyString(readiness["recordRef"])
  ) {
    return failNow("recovery-readiness", "RECOVERY_NOT_READY", ctx, { recovered: false });
  }
  ctx.workerRef = readiness["workerRef"] as string;
  ctx.lockRef = readiness["lockRef"] as string;
  ctx.recordRef = readiness["recordRef"] as string;

  // 3. Read-only target inspection, then the gate immediately before
  //    the install mutation (inspecting may itself take time).
  let inspection: unknown;
  try {
    inspection = await ports.files.inspectTarget({ worktree: plan.worktree });
  } catch {
    return failNow("install", "INSTALL_FAILED", ctx, { recovered: true });
  }
  if (!isRecord(inspection) || inspection["kind"] === "unknown") {
    return failNow("install", "INSTALL_FAILED", ctx, { recovered: true });
  }
  if (inspection["kind"] !== "absent") {
    return failNow("install", "INSTALL_CONFLICT", ctx, { recovered: true });
  }

  const installGate = await gateIdleBefore("install");
  if (installGate) return installGate;

  let installResult: unknown;
  try {
    installResult = await ports.files.install({
      worktree: plan.worktree,
      packageDigest: plan.packageDigest,
    });
  } catch {
    // Uncertain write: may have created something. Do not assume the
    // target is untouched and do not blind-delete without a digest.
    ctx.installUncertain = true;
    return failNow("install", "INSTALL_FAILED", ctx, { recovered: false });
  }
  if (!isRecord(installResult)) {
    ctx.installUncertain = true;
    return failNow("install", "INSTALL_FAILED", ctx, { recovered: false });
  }
  if (installResult["kind"] === "conflict") {
    // Contractually created nothing here; any pre-existing file is the
    // owner's and must not be removed by this run.
    return failNow("install", "INSTALL_CONFLICT", ctx, { recovered: true });
  }
  if (installResult["kind"] === "failed") {
    // Contractually created nothing here.
    return failNow("install", "INSTALL_FAILED", ctx, { recovered: true });
  }
  if (
    installResult["kind"] !== "created" ||
    !nonEmptyString(installResult["createdPath"]) ||
    typeof installResult["contentDigest"] !== "string" ||
    !DIGEST_RE.test(installResult["contentDigest"])
  ) {
    ctx.installUncertain = true;
    const partialPath = nonEmptyString(installResult["createdPath"]);
    if (partialPath) ctx.createdPath = partialPath;
    return failNow("install", "INSTALL_FAILED", ctx, { recovered: false });
  }
  ctx.createdPath = installResult["createdPath"] as string;
  ctx.installedDigest = installResult["contentDigest"] as string;

  // 4. Gate immediately before restarting the approved target. In
  //    particular, a target that became busy after install is never
  //    restart-interrupted.
  const restartGate = await gateIdleBefore("restart");
  if (restartGate) return restartGate;

  let restartResult: unknown;
  try {
    restartResult = await ports.restart.restartTarget({
      appName: plan.appName,
      appBundleID: plan.appBundleID,
      cliRef: plan.cliRef,
      worktree: plan.worktree,
      phase: "install",
    });
  } catch {
    return failWithRollback("restart", "RESTART_FAILED");
  }
  if (!isRecord(restartResult) || restartResult["kind"] !== "ok") {
    return failWithRollback("restart", "RESTART_FAILED");
  }

  // 5. Gate immediately before the desktop authorization wait. Deadlines
  //    are re-judged here, so a restart that overran the task deadline
  //    cannot proceed to authorize/resume.
  const authGate = await gateIdleBefore("desktop-authorization");
  if (authGate) return authGate;

  let authResult: unknown;
  try {
    authResult = await ports.desktop.awaitAuthorization({
      appName: plan.appName,
      appBundleID: plan.appBundleID,
      packageDigest: plan.packageDigest,
      authorizationChannelRef: plan.authorizationChannelRef,
    });
  } catch {
    return failWithRollback("desktop-authorization", "DESKTOP_AUTHORIZATION_BLOCKED");
  }
  if (!isRecord(authResult) || authResult["kind"] !== "approved") {
    return failWithRollback("desktop-authorization", "DESKTOP_AUTHORIZATION_BLOCKED");
  }

  // 6. Plugin load must be confirmed for the exact package digest.
  let loadResult: unknown;
  try {
    loadResult = await ports.plugin.verifyLoaded({
      sessionID: plan.sessionID,
      packageDigest: plan.packageDigest,
    });
  } catch {
    return failWithRollback("plugin-load", "PLUGIN_LOAD_UNCONFIRMED");
  }
  if (
    !isRecord(loadResult) ||
    loadResult["kind"] !== "loaded" ||
    loadResult["packageDigest"] !== plan.packageDigest
  ) {
    return failWithRollback("plugin-load", "PLUGIN_LOAD_UNCONFIRMED");
  }

  // 7. Pre-resume checks: deadlines first, then activity. An
  //    already-running target task is skipped, never resumed twice,
  //    and never interrupted by this step.
  const resumeDeadline = runDeadlineCode();
  if (resumeDeadline) return failWithRollback("resume", resumeDeadline);
  let preResume: ActivitySnapshot | null = null;
  try {
    preResume = parseActivity(await ports.activity.check({ sessionID: plan.sessionID }));
  } catch {
    preResume = null;
  }
  if (!preResume) return failWithRollback("resume", "ACTIVITY_UNKNOWN");
  if (preResume.otherActive === true) return failWithRollback("resume", "OTHER_ACTIVE_SESSIONS");
  if (preResume.otherActive === "unknown" || preResume.target === "unknown") {
    return failWithRollback("resume", "ACTIVITY_UNKNOWN");
  }

  let resumeMode: "resumed" | "already-running";
  if (preResume.target === "busy") {
    resumeMode = "already-running";
  } else {
    // Re-judge deadlines immediately before the resume mutation.
    const resumeDeadline2 = runDeadlineCode();
    if (resumeDeadline2) return failWithRollback("resume", resumeDeadline2);
    let resumeResult: unknown;
    try {
      resumeResult = await ports.resume.resumeOnce({
        sessionID: plan.sessionID,
        taskRef: plan.taskRef,
        executionID,
      });
    } catch {
      return failWithRollback("resume", "RESUME_RECEIPT_UNKNOWN");
    }
    if (!isRecord(resumeResult)) return failWithRollback("resume", "RESUME_RECEIPT_UNKNOWN");
    if (resumeResult["kind"] === "accepted") {
      if (!nonEmptyString(resumeResult["resumeRef"])) {
        return failWithRollback("resume", "RESUME_RECEIPT_UNKNOWN");
      }
      resumeMode = "resumed";
    } else if (resumeResult["kind"] === "already-running") {
      resumeMode = "already-running";
    } else if (resumeResult["kind"] === "failed") {
      return failWithRollback("resume", "RESUME_FAILED");
    } else {
      // Lost/unknown receipt: never blindly resend the resume.
      return failWithRollback("resume", "RESUME_RECEIPT_UNKNOWN");
    }
  }

  // 8. Wait for the completion signal or the task deadline. The resumed
  //    task is not interrupted immediately and resume is not resent.
  //    The deadline is re-judged after every observation returns, so a
  //    completion that arrives late is not a success.
  for (let poll = 0; poll < maxPolls; poll++) {
    const now = ports.clock.nowMs();
    if (!Number.isFinite(now) || now >= plan.taskDeadlineMs) {
      return failWithRollback("task-wait", "TASK_DEADLINE_EXCEEDED");
    }
    let observed: unknown;
    try {
      observed = await ports.resume.observeTask({
        sessionID: plan.sessionID,
        taskRef: plan.taskRef,
      });
    } catch {
      observed = null;
    }
    const kind = isRecord(observed) ? observed["kind"] : null;
    if (kind === "completed") {
      const completedAt = ports.clock.nowMs();
      if (!Number.isFinite(completedAt) || completedAt >= plan.taskDeadlineMs) {
        return failWithRollback("task-wait", "TASK_DEADLINE_EXCEEDED");
      }
      // Timely completion still defaults to rollback inside the
      // recovery window; only a confirmed recovery is final success.
      const outcome = await rollbackInstalled(ctx, ports);
      if (outcome.recovered && outcome.rolledBack) {
        return {
          status: "succeeded",
          executionID,
          planDigest: validPlanDigest,
          packageDigest: plan.packageDigest,
          resume: resumeMode,
          rolledBack: true,
          recovered: true,
          finishedAtMs: ports.clock.nowMs(),
          recoveryInfo: recoveryInfoOf(ctx, "task-wait"),
        };
      }
      return failNow("rollback", outcome.code ?? "ROLLBACK_FAILED", ctx, {
        rolledBack: outcome.rolledBack,
        recovered: false,
      });
    }
    if (kind === "failed") return failWithRollback("task-wait", "TASK_FAILED");
    const remaining = plan.taskDeadlineMs - ports.clock.nowMs();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      return failWithRollback("task-wait", "TASK_DEADLINE_EXCEEDED");
    }
    try {
      await ports.clock.sleepMs(Math.min(pollIntervalMs, remaining));
    } catch {
      return failWithRollback("task-wait", "TASK_OBSERVATION_UNKNOWN");
    }
  }
  return failWithRollback("task-wait", "TASK_OBSERVATION_UNKNOWN");
}
