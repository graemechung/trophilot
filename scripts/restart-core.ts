/**
 * Offline protocol only. No worker, persistence, host, desktop or file adapter
 * is provided. A preview is NOT an execution plan. A future live adapter needs
 * separate review, read-only discovery, explicit rollout, restart, trust and
 * rollback authority, and independently verified recovery outside the session.
 * A restart-only helper cannot implement recovery. Never use global reload,
 * forceful stop, activity overrides, substitute sessions or blind retries.
 * Ports must not inspect credentials or retain prompts, raw quota or logs.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

/** The offline CLI can preview an archive without knowing its execution scope. */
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

const ref = z.string().min(1).refine(s => s === s.trim() && !/[\x00-\x1f\x7f]/.test(s));
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const path = ref.refine(s => s.startsWith("/") && !s.includes("\\") &&
  s.slice(1).split("/").every(part => part !== "" && part !== "." && part !== ".."));
const packageName = ref.regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const effects = z.tuple([
  z.literal("install"), z.literal("restart"), z.literal("authorize"), z.literal("resume"),
  z.literal("remove"), z.literal("rollback-restart"), z.literal("revoke"),
]).readonly();

// The archive, reviewed manifest, desktop approval hash, config bytes and
// plan digest are distinct bindings; none substitutes for another.
const executionPlan = z.strictObject({
  sessionID: ref, appName: ref, appBundleID: ref, cliRef: ref, worktree: path,
  packageDigest: digest, packageName, packageVersion: ref, taskRef: ref,
  authorizationChannelRef: ref.refine(s => s !== "unconfirmed"),
  taskDeadlineMs: z.int(), recoveryDeadlineMs: z.int(),
  serviceRef: ref, packageOrigin: path, manifestDigest: digest,
  desktopApprovalHash: digest, configDigest: digest, baselineRef: ref, effects,
}).refine(p => p.taskDeadlineMs < p.recoveryDeadlineMs).readonly();
export type ExecutionPlan = z.infer<typeof executionPlan>;

const grant = z.strictObject({
  executionID: ref, planDigest: digest, approvalRef: ref, expiresAtMs: z.int(),
});
const binding = grant.extend({ rollback: grant.readonly() }).refine(a =>
  a.rollback.executionID === a.executionID && a.rollback.planDigest === a.planDigest &&
  a.rollback.approvalRef !== a.approvalRef
).readonly();
export type ApprovalBinding = z.infer<typeof binding>;

export function validatePlan(plan: RestartPlan): string[] {
  if (!plan || typeof plan !== "object") return ["plan-missing"];
  const issues: string[] = [];
  for (const field of [
    "sessionID", "appName", "appBundleID", "cliRef", "worktree", "taskRef", "authorizationChannelRef",
  ] as const) {
    if (!ref.safeParse(plan[field]).success) issues.push(`${field}-missing`);
  }
  if (!digest.safeParse(plan.packageDigest).success) issues.push("packageDigest-invalid");
  if (!packageName.optional().safeParse(plan.packageName).success) issues.push("packageName-invalid");
  if (!ref.optional().safeParse(plan.packageVersion).success) issues.push("packageVersion-invalid");
  if (!Number.isSafeInteger(plan.taskDeadlineMs) || !Number.isSafeInteger(plan.recoveryDeadlineMs)) {
    issues.push("deadline-invalid");
  } else if (plan.recoveryDeadlineMs <= plan.taskDeadlineMs) {
    issues.push("recoveryDeadline-not-after-taskDeadline");
  }
  return issues;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function computePlanDigest(plan: RestartPlan | ExecutionPlan): string {
  return hash({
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
    ...("serviceRef" in plan ? {
      serviceRef: plan.serviceRef, packageOrigin: plan.packageOrigin,
      manifestDigest: plan.manifestDigest, desktopApprovalHash: plan.desktopApprovalHash,
      configDigest: plan.configDigest, baselineRef: plan.baselineRef, effects: plan.effects,
    } : {}),
  });
}

const owner = z.strictObject({ workerRef: ref, lockRef: ref, recordRef: ref }).readonly();
const created = z.strictObject({
  kind: z.literal("created"), createdPath: path, fileID: ref, contentDigest: digest,
  exclusive: z.literal(true), regular: z.literal(true), nonLink: z.literal(true),
}).readonly();
export type CreatedFile = z.infer<typeof created>;

const attempt = z.strictObject({
  executionID: ref, operationID: digest, attemptID: ref, sessionID: ref, taskRef: ref,
}).readonly();
export type Attempt = z.infer<typeof attempt>;
const receipt = z.strictObject({
  kind: z.literal("accepted"), attempt, resumeRef: ref,
}).readonly();
export type ResumeReceipt = z.infer<typeof receipt>;
const observation = z.strictObject({
  kind: z.enum(["running", "completed", "failed"]),
  attempt, resumeRef: ref, priorVersion: z.int().nonnegative(),
}).readonly();
export type TaskObservation = z.infer<typeof observation>;

// There is no transition from possible delivery back to "not delivered".
// Every observation is fresh for one specific journal revision, including
// repeated running observations. Reverting consumes the proof exactly once.
const installed = z.strictObject({ phase: z.literal("installed"), file: created }).readonly();
const observed = z.strictObject({
  phase: z.literal("observed"), file: created, receipt, observation,
}).readonly();
const proof = z.union([installed, observed]);
const state = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("ready") }).readonly(),
  z.strictObject({ phase: z.literal("installing") }).readonly(),
  installed,
  z.strictObject({ phase: z.literal("pending"), file: created, attempt }).readonly(),
  z.strictObject({ phase: z.literal("accepted"), file: created, receipt }).readonly(),
  observed,
  z.strictObject({ phase: z.literal("reverting"), proof }).readonly(),
  z.strictObject({ phase: z.literal("recovered"), proof }).readonly(),
]);
export type JournalState = z.infer<typeof state>;
const record = z.strictObject({
  approval: binding, owner, version: z.int().nonnegative(), state,
}).readonly();
export type JournalRecord = z.infer<typeof record>;
const snapshot = z.strictObject({
  record, held: owner, pendingRevert: z.boolean(),
}).readonly();

/**
 * Independent worker contract, not an in-process replay cache:
 * - Pre-provision one durable ready/v0 record per globally unique execution,
 *   after verifying both grants and sealing the full plan and absent baseline.
 *   Never recreate/reset a consumed ID. Losing the journal or lock is fatal.
 * - read is linearizable by ID alone; held is the current exclusive lease,
 *   not the persisted owner's claim. Revisions and lock generations never
 *   repeat. isCurrent synchronously fences the final activity await against
 *   that same exact record, live lease and pending-revert status.
 * - CAS must reject stale versions, changed owner/grants, missing pending
 *   revert, expired authority, invalid edges and unverified evidence. Commit
 *   version+1 durably BEFORE acknowledging. The worker verifies exclusive file
 *   ownership and correlated service evidence; only it may reconcile lost
 *   acknowledgments, along the same forward-only edges, never by resending.
 *   A missing receipt remains pending until independently established.
 */
export interface WorkerJournal {
  read(executionID: string): Promise<z.infer<typeof snapshot> | null>;
  isCurrent(expected: JournalRecord): boolean;
  compareAndSet(expected: JournalRecord, next: JournalState): Promise<boolean>;
}

export interface ActivitySnapshot {
  readonly target: "idle" | "busy" | "unknown";
  readonly otherActive: boolean | "unknown";
}

interface Scope {
  readonly plan: ExecutionPlan;
  readonly record: JournalRecord;
}

export interface Confirmation {
  readonly appName: string;
  readonly appBundleID: string;
  readonly cliRef: string;
  readonly appHealthy: boolean;
  readonly serviceRef: string;
  readonly serviceHealthy: boolean;
  readonly worktree: string;
  readonly sessionID: string;
  readonly originalSessionRestored: boolean;
  readonly candidateAbsent: boolean;
  readonly baselineRef: string;
  readonly baselineRestored: boolean;
}

/**
 * Effects must atomically enforce the supplied worker fence, idle activity,
 * deadlines and exact scope at the point of action. No asynchronous preflight
 * alone closes that race. File ports must exclude links (including ancestors
 * and hard links), install exclusively into the absent direct slot, and
 * compare identity AND bytes atomically with removal. fileID includes the
 * file incarnation, not merely a path or content fingerprint. Restart,
 * authorization and dispatch must also refuse a changed config.
 */
export interface RestartPorts {
  readonly journal: WorkerJournal;
  readonly clock: { nowMs(): number; sleepMs(ms: number): Promise<void> };
  readonly activity: { check(plan: ExecutionPlan): Promise<ActivitySnapshot> };
  readonly files: {
    inspectTarget(scope: Scope): Promise<
      { kind: "absent"; path: string; nonLink: true } | { kind: "exists" | "unknown" }
    >;
    install(scope: Scope): Promise<CreatedFile | { kind: "conflict" | "failed" }>;
    inspectCreated(scope: Scope): Promise<CreatedFile | { kind: "missing" | "unknown" }>;
    removeCreated(scope: Scope, expected: CreatedFile): Promise<{ kind: "removed" | "changed" | "failed" }>;
  };
  readonly restart: {
    restartTarget(scope: Scope, phase: "install" | "rollback"): Promise<{ kind: "ok" | "failed" }>;
  };
  readonly desktop: {
    awaitAuthorization(scope: Scope): Promise<
      { kind: "approved"; desktopApprovalHash: string } | { kind: "blocked" | "unknown" }
    >;
  };
  readonly plugin: {
    verifyLoaded(scope: Scope): Promise<
      { kind: "loaded"; packageDigest: string; packageOrigin: string; manifestDigest: string;
        packageName: string; packageVersion: string; serviceRef: string; sessionID: string }
      | { kind: "not-loaded" | "unknown" }
    >;
  };
  readonly resume: {
    resumeOnce(scope: Scope, id: Attempt): Promise<ResumeReceipt | { kind: "unknown" | "failed" }>;
    observeTask(scope: Scope, accepted: ResumeReceipt): Promise<TaskObservation | { kind: "unknown" }>;
  };
  readonly trust: {
    revokeAndConfirm(scope: Scope): Promise<{ kind: "revoked-confirmed" | "not-confirmed" }>;
  };
  /** Independent baseline observation, not a restart or trust receipt. */
  readonly recovery: { confirm(scope: Scope): Promise<Confirmation> };
}

export interface RunRestartOptions {
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
}

export type RestartStage =
  | "validation" | "approval" | "activity" | "recovery-readiness" | "install"
  | "restart" | "desktop-authorization" | "plugin-load" | "resume" | "task-wait" | "rollback";
export type RestartFailureCode =
  | "PLAN_INVALID" | "APPROVAL_BINDING_MISMATCH" | "APPROVAL_EXPIRED"
  | "TASK_DEADLINE_EXCEEDED" | "DUPLICATE_EXECUTION" | "ACTIVITY_BUSY"
  | "ACTIVITY_UNKNOWN" | "OTHER_ACTIVE_SESSIONS" | "RECOVERY_NOT_READY"
  | "INSTALL_CONFLICT" | "INSTALL_FAILED" | "RESTART_FAILED"
  | "DESKTOP_AUTHORIZATION_BLOCKED" | "PLUGIN_LOAD_UNCONFIRMED"
  | "RESUME_RECEIPT_UNKNOWN" | "TASK_FAILED" | "TASK_OBSERVATION_UNKNOWN"
  | "EXTERNAL_MODIFICATION" | "ROLLBACK_WINDOW_EXPIRED" | "ROLLBACK_BLOCKED_ACTIVITY"
  | "ROLLBACK_FAILED" | "ROLLBACK_TRUST_UNCONFIRMED" | "PORT_UNAVAILABLE";

/** Diagnostic snapshots only. Neither API accepts one as recovery authority. */
export interface RecoveryInfo {
  readonly record: JournalRecord;
  readonly installUncertain: boolean;
  readonly createdFile: CreatedFile | null;
  readonly receipt: ResumeReceipt | null;
}

interface Result {
  readonly executionID: string | null;
  readonly planDigest: string | null;
  readonly finishedAtMs: number;
  readonly rolledBack: boolean;
  readonly recovered: boolean;
  readonly recoveryInfo: RecoveryInfo | null;
}
interface Failure extends Result {
  readonly status: "failed";
  readonly installed: boolean;
  readonly stage: RestartStage;
  readonly code: RestartFailureCode;
}
interface Recovered extends Result {
  readonly executionID: string;
  readonly planDigest: string;
  readonly rolledBack: true;
  readonly recovered: true;
  readonly recoveryInfo: RecoveryInfo;
}
export type RestartResult = Failure | (Recovered & {
  readonly status: "succeeded";
  readonly packageDigest: string;
  readonly resume: "resumed";
});
export type RollbackResult = Failure | (Recovered & { readonly status: "rolled-back" });

class Stop extends Error {
  constructor(readonly code: RestartFailureCode) { super(code); }
}

function requireProof(ok: unknown, code: RestartFailureCode): asserts ok {
  if (!ok) throw new Stop(code);
}

function parse<T>(schema: z.ZodType<T>, input: unknown, code: RestartFailureCode): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new Stop(code);
  return result.data;
}

function attemptFor(plan: ExecutionPlan, approval: ApprovalBinding): Attempt {
  const { executionID, planDigest } = approval;
  const operationID = hash(["resume", executionID, planDigest]);
  return Object.freeze({
    executionID, operationID, attemptID: `${operationID}:1`,
    sessionID: plan.sessionID, taskRef: plan.taskRef,
  });
}

function ownsSlot(plan: ExecutionPlan, file: CreatedFile): boolean {
  return file.createdPath === `${plan.worktree}/opencode.json` && file.contentDigest === plan.configDigest;
}

/** Sole eligibility rule for automatic and independently resumed rollback. */
function rollbackProof(plan: ExecutionPlan, row: JournalRecord): z.infer<typeof proof> {
  const { state: s, version } = row;
  requireProof(s.phase === "installed" || s.phase === "observed", "ROLLBACK_FAILED");
  requireProof(ownsSlot(plan, s.file), "EXTERNAL_MODIFICATION");
  if (s.phase === "installed") {
    requireProof(version === 2, "ROLLBACK_FAILED");
  } else {
    const { receipt: r, observation: o } = s;
    requireProof(version >= 5 && o.priorVersion === version - 1 &&
      (o.kind === "completed" || o.kind === "failed") &&
      isDeepStrictEqual(r.attempt, attemptFor(plan, row.approval)) &&
      isDeepStrictEqual(o.attempt, r.attempt) && o.resumeRef === r.resumeRef,
    "TASK_OBSERVATION_UNKNOWN");
  }
  return s;
}

function now(ports: RestartPorts): number {
  try { return ports.clock.nowMs(); } catch { return NaN; }
}

// A local cursor is only an expected revision. No effect trusts it without
// re-reading the worker. Losing a CAS acknowledgment never implies no write.
class Cycle {
  stage: RestartStage = "recovery-readiness";
  row?: JournalRecord;
  file: CreatedFile | null = null;
  accepted: ResumeReceipt | null = null;
  uncertain = false;
  removed = false;

  constructor(
    readonly plan: ExecutionPlan,
    readonly executionID: string,
    readonly ports: RestartPorts,
    readonly approval?: ApprovalBinding,
  ) {}

  info(): RecoveryInfo | null {
    if (!this.row) return null;
    return { record: this.row, installUncertain: this.uncertain, createdFile: this.file, receipt: this.accepted };
  }

  time(): number {
    const t = now(this.ports);
    if (this.stage !== "rollback") {
      requireProof(Number.isFinite(t) && t < this.approval!.expiresAtMs, "APPROVAL_EXPIRED");
      requireProof(t < this.plan.taskDeadlineMs, "TASK_DEADLINE_EXCEEDED");
    }
    const rollback = (this.approval ?? this.row?.approval)?.rollback;
    requireProof(Number.isFinite(t) && t <= this.plan.recoveryDeadlineMs &&
      (!rollback || t < rollback.expiresAtMs), "ROLLBACK_WINDOW_EXPIRED");
    return t;
  }

  async read(): Promise<JournalRecord> {
    this.time();
    const raw = await this.ports.journal.read(this.executionID);
    this.time();
    const { record: row, held, pendingRevert } = parse(snapshot, raw, "RECOVERY_NOT_READY");
    requireProof(row.approval.executionID === this.executionID &&
      row.approval.planDigest === computePlanDigest(this.plan) &&
      (!this.approval || isDeepStrictEqual(row.approval, this.approval)), "APPROVAL_BINDING_MISMATCH");
    requireProof(isDeepStrictEqual(held, row.owner) &&
      pendingRevert === (row.state.phase !== "recovered") &&
      (!this.row || isDeepStrictEqual(row, this.row)), "RECOVERY_NOT_READY");
    this.row = row;
    this.time();
    return row;
  }

  async whenIdle<T>(issue: () => T): Promise<T> {
    this.time();
    let a: ActivitySnapshot;
    try { a = await this.ports.activity.check(this.plan); }
    catch { throw new Stop("ACTIVITY_UNKNOWN"); }
    requireProof(a?.otherActive !== true, "OTHER_ACTIVE_SESSIONS");
    requireProof(a?.otherActive === false && (a.target === "idle" || a.target === "busy"), "ACTIVITY_UNKNOWN");
    requireProof(a.target === "idle", this.stage === "rollback" ? "ROLLBACK_BLOCKED_ACTIVITY" : "ACTIVITY_BUSY");
    this.time();
    return issue();
  }

  // Last await is activity, never a worker call. Fence and clock are
  // synchronous; issue the effect here, not in an awaiting caller.
  async guarded<T>(effect: (scope: Scope) => Promise<T>): Promise<T> {
    const row = await this.read();
    return this.whenIdle(() => {
      requireProof(this.ports.journal.isCurrent(row) === true, "RECOVERY_NOT_READY");
      this.time();
      return effect(Object.freeze({ plan: this.plan, record: row }));
    });
  }

  async advance(next: JournalState): Promise<void> {
    const expected = this.row!;
    const sealed = parse(state, next, "RECOVERY_NOT_READY");
    const commit = () => this.ports.journal.compareAndSet(expected, sealed);
    // Recording a receipt or observation is evidence preservation, not
    // a target mutation. The submitted task may itself be busy.
    const evidence = next.phase === "accepted" || next.phase === "observed";
    this.time();
    const ok = evidence ? await commit() : await this.guarded(commit);
    requireProof(ok === true, "RECOVERY_NOT_READY");
    this.row = Object.freeze({ ...expected, version: expected.version + 1, state: sealed });
    await this.read();
  }

  async checkFile(file: CreatedFile): Promise<void> {
    const actual = await this.guarded(scope => this.ports.files.inspectCreated(scope));
    this.time();
    requireProof(isDeepStrictEqual(actual, file), "EXTERNAL_MODIFICATION");
  }

  async checkAbsent(): Promise<void> {
    const result = await this.guarded(scope => this.ports.files.inspectTarget(scope));
    this.time();
    requireProof(result?.kind === "absent" && result.nonLink === true &&
      result.path === `${this.plan.worktree}/opencode.json`,
    this.stage === "rollback" ? "ROLLBACK_FAILED" : "INSTALL_CONFLICT");
  }

  async run(interval: number, limit: number): Promise<void> {
    const { plan, ports } = this;
    this.stage = "activity";
    await this.whenIdle(() => undefined);
    this.stage = "recovery-readiness";
    const initial = await this.read();
    requireProof(initial.version === 0 && initial.state.phase === "ready", "DUPLICATE_EXECUTION");
    this.stage = "install";
    await this.checkAbsent();
    await this.advance({ phase: "installing" });
    const result = await this.guarded(scope => {
      this.uncertain = true;
      return ports.files.install(scope);
    });
    if (result?.kind === "failed" || result?.kind === "conflict") {
      this.uncertain = false;
      this.time();
      throw new Stop(result.kind === "conflict" ? "INSTALL_CONFLICT" : "INSTALL_FAILED");
    }
    const file = parse(created, result, "INSTALL_FAILED");
    requireProof(ownsSlot(plan, file), "INSTALL_FAILED");
    this.file = file;
    this.time();
    await this.advance({ phase: "installed", file });
    this.uncertain = false;

    this.stage = "restart";
    await this.checkFile(file);
    const restarted = await this.guarded(scope => ports.restart.restartTarget(scope, "install"));
    this.time();
    requireProof(restarted?.kind === "ok", "RESTART_FAILED");
    this.stage = "desktop-authorization";
    await this.checkFile(file);
    const auth = await this.guarded(scope => ports.desktop.awaitAuthorization(scope));
    this.time();
    requireProof(auth?.kind === "approved" && auth.desktopApprovalHash === plan.desktopApprovalHash,
      "DESKTOP_AUTHORIZATION_BLOCKED");
    this.stage = "plugin-load";
    const loaded = await this.guarded(scope => ports.plugin.verifyLoaded(scope));
    this.time();
    requireProof(loaded?.kind === "loaded" && loaded.packageDigest === plan.packageDigest &&
      loaded.packageOrigin === plan.packageOrigin && loaded.manifestDigest === plan.manifestDigest &&
      loaded.packageName === plan.packageName && loaded.packageVersion === plan.packageVersion &&
      loaded.serviceRef === plan.serviceRef && loaded.sessionID === plan.sessionID, "PLUGIN_LOAD_UNCONFIRMED");

    this.stage = "resume";
    const id = attemptFor(plan, initial.approval);
    await this.checkFile(file);
    await this.advance({ phase: "pending", file, attempt: id });
    await this.checkFile(file);
    const raw = await this.guarded(scope => ports.resume.resumeOnce(scope, id));
    const accepted = parse(receipt, raw, "RESUME_RECEIPT_UNKNOWN");
    requireProof(isDeepStrictEqual(accepted.attempt, id), "RESUME_RECEIPT_UNKNOWN");
    this.accepted = accepted;
    this.time();
    await this.advance({ phase: "accepted", file, receipt: accepted });

    this.stage = "task-wait";
    for (let poll = 0; poll < limit; poll++) {
      const row = await this.read();
      this.time();
      const raw = await ports.resume.observeTask(Object.freeze({ plan, record: row }), accepted);
      this.time();
      const signal = parse(observation, raw, "TASK_OBSERVATION_UNKNOWN");
      requireProof(signal.priorVersion === row.version && signal.resumeRef === accepted.resumeRef &&
        isDeepStrictEqual(signal.attempt, id), "TASK_OBSERVATION_UNKNOWN");
      await this.advance({ phase: "observed", file, receipt: accepted, observation: signal });
      this.time();
      if (signal.kind === "completed") return;
      if (signal.kind === "failed") throw new Stop("TASK_FAILED");
      if (poll + 1 < limit) {
        const end = Math.min(plan.taskDeadlineMs, initial.approval.expiresAtMs, initial.approval.rollback.expiresAtMs);
        await ports.clock.sleepMs(Math.min(interval, end - this.time()));
        this.time();
      }
    }
    throw new Stop("TASK_OBSERVATION_UNKNOWN");
  }

  async rollback(): Promise<Recovered> {
    this.stage = "rollback";
    const { ports, plan } = this;
    const row = await this.read();
    const proof = rollbackProof(plan, row);
    this.file = proof.file;
    await this.checkFile(proof.file);
    await this.advance({ phase: "reverting", proof });
    await this.checkFile(proof.file);
    const removed = await this.guarded(scope => ports.files.removeCreated(scope, proof.file));
    requireProof(removed?.kind === "removed",
      removed?.kind === "changed" ? "EXTERNAL_MODIFICATION" : "ROLLBACK_FAILED");
    this.removed = true;
    this.time();
    const restarted = await this.guarded(scope => ports.restart.restartTarget(scope, "rollback"));
    this.time();
    requireProof(restarted?.kind === "ok", "ROLLBACK_FAILED");
    const trust = await this.guarded(scope => ports.trust.revokeAndConfirm(scope));
    requireProof(trust?.kind === "revoked-confirmed", "ROLLBACK_TRUST_UNCONFIRMED");
    this.time();
    await this.checkAbsent();
    const confirmed = await this.guarded(scope => ports.recovery.confirm(scope));
    this.time();
    requireProof(confirmed?.appHealthy === true && confirmed.appName === plan.appName &&
      confirmed.appBundleID === plan.appBundleID && confirmed.cliRef === plan.cliRef &&
      confirmed.serviceHealthy === true && confirmed.serviceRef === plan.serviceRef &&
      confirmed.originalSessionRestored === true && confirmed.sessionID === plan.sessionID &&
      confirmed.worktree === plan.worktree && confirmed.candidateAbsent === true &&
      confirmed.baselineRef === plan.baselineRef && confirmed.baselineRestored === true, "ROLLBACK_FAILED");
    await this.advance({ phase: "recovered", proof });
    return {
      executionID: this.executionID, planDigest: row.approval.planDigest,
      rolledBack: true, recovered: true, finishedAtMs: this.time(), recoveryInfo: this.info()!,
    };
  }
}

function failure(ports: RestartPorts, error: unknown, cycle?: Cycle): Failure {
  const stage = cycle?.stage ?? "validation";
  return {
    status: "failed", stage,
    code: error instanceof Stop ? error.code : "PORT_UNAVAILABLE",
    executionID: cycle?.executionID ?? null, planDigest: cycle ? computePlanDigest(cycle.plan) : null,
    installed: Boolean(cycle?.file || cycle?.uncertain), rolledBack: cycle?.removed ?? false,
    recovered: false, finishedAtMs: now(ports), recoveryInfo: cycle?.info() ?? null,
  };
}

/** An ID is a lookup key, never a recovery record or a new grant. */
export async function rollbackRestart(
  plan: ExecutionPlan, executionID: string, ports: RestartPorts,
): Promise<RollbackResult> {
  let cycle: Cycle | undefined;
  try {
    cycle = new Cycle(parse(executionPlan, plan, "PLAN_INVALID"),
      parse(ref, executionID, "APPROVAL_BINDING_MISMATCH"), ports);
    const result = await cycle.rollback();
    return { ...result, status: "rolled-back", finishedAtMs: cycle.time() };
  } catch (error) {
    return failure(ports, error, cycle);
  }
}

export async function runRestartOnce(
  plan: ExecutionPlan, approval: ApprovalBinding, ports: RestartPorts, options: RunRestartOptions = {},
): Promise<RestartResult> {
  let cycle: Cycle | undefined;
  try {
    // Parsing clones and freezes all nested authority before the first await.
    const sealed = parse(executionPlan, plan, "PLAN_INVALID");
    const grant = parse(binding, approval, "APPROVAL_BINDING_MISMATCH");
    requireProof(grant.planDigest === computePlanDigest(sealed), "APPROVAL_BINDING_MISMATCH");
    cycle = new Cycle(sealed, grant.executionID, ports, grant);
    const { pollIntervalMs = 1000, maxPolls = 10_000 } = options;
    requireProof(Number.isSafeInteger(pollIntervalMs) && pollIntervalMs > 0 &&
      Number.isSafeInteger(maxPolls) && maxPolls > 0, "PLAN_INVALID");
    let failed: Failure | undefined;
    try {
      await cycle.run(pollIntervalMs, maxPolls);
      cycle.time();
    } catch (error) {
      failed = failure(ports, error, cycle);
      // Only a known pre-dispatch failure or proven terminal failure permits
      // automatic withdrawal. Ambiguity leaves the worker's evidence intact.
      if (!["RESTART_FAILED", "DESKTOP_AUTHORIZATION_BLOCKED", "PLUGIN_LOAD_UNCONFIRMED",
        "TASK_FAILED"].includes(failed.code)) return failed;
    }
    const result = await cycle.rollback();
    const finishedAtMs = cycle.time();
    if (failed) return { ...failed, ...result, finishedAtMs };
    return { ...result, finishedAtMs, status: "succeeded", packageDigest: sealed.packageDigest, resume: "resumed" };
  } catch (error) {
    return failure(ports, error, cycle);
  }
}
