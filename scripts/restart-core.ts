/**
 * Offline protocol only. No host, desktop, target file or service adapter is
 * supplied: effects stay behind ports, and the durable worker store observes
 * only through the trusted evidence handlers given at open. A preview is NOT
 * an execution plan. A future live adapter needs separate review, read-only
 * discovery, explicit rollout, restart, trust and rollback authority, and
 * independently verified recovery outside the session. A restart-only helper
 * cannot implement recovery. Never use global reload, forceful stop, activity
 * overrides, substitute sessions or blind retries. Ports and evidence handlers
 * must not inspect credentials or retain prompts, raw quota or logs.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Database, SQLiteError } from "bun:sqlite";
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
  z.strictObject({
    phase: z.literal("reverting"), proof, claim: z.enum(["remove", "restart", "revoke"]),
  }).readonly(),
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
export type JournalSnapshot = z.infer<typeof snapshot>;
export type Withdrawal = Extract<JournalState, { phase: "reverting" }>["claim"];
const claimOutcome = z.enum(["done", "not-done", "unknown"]);
export type ClaimOutcome = z.infer<typeof claimOutcome>;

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
 * - Every withdrawal effect follows its own durable claim. verifiedClaim is
 *   the independent outcome of the claim a reverting record holds: done means
 *   its goal state is established and it is never repeated; not-done is proof
 *   that it never occurred, so a resumed caller performs it exactly once under
 *   that same claim; unknown stops and retains the evidence. Missing proof is
 *   unknown, never not-done. A journal without it cannot resume a withdrawal.
 */
export interface WorkerJournal {
  read(executionID: string): Promise<JournalSnapshot | null>;
  isCurrent(expected: JournalRecord): boolean;
  compareAndSet(expected: JournalRecord, next: JournalState): Promise<boolean>;
  verifiedClaim?(expected: JournalRecord): Promise<ClaimOutcome>;
}

export interface ActivitySnapshot {
  readonly target: "idle" | "busy" | "unknown";
  readonly otherActive: boolean | "unknown";
}

interface Scope {
  readonly plan: ExecutionPlan;
  readonly record: JournalRecord;
}

const confirmation = z.strictObject({
  appName: ref, appBundleID: ref, cliRef: ref, appHealthy: z.boolean(),
  serviceRef: ref, serviceHealthy: z.boolean(), worktree: path, sessionID: ref,
  originalSessionRestored: z.boolean(), candidateAbsent: z.boolean(),
  baselineRef: ref, baselineRestored: z.boolean(),
}).readonly();
export type Confirmation = z.infer<typeof confirmation>;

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

function confirmedBaseline(plan: ExecutionPlan, confirmed: Confirmation): boolean {
  return confirmed?.appHealthy === true && confirmed.appName === plan.appName &&
    confirmed.appBundleID === plan.appBundleID && confirmed.cliRef === plan.cliRef &&
    confirmed.serviceHealthy === true && confirmed.serviceRef === plan.serviceRef &&
    confirmed.originalSessionRestored === true && confirmed.sessionID === plan.sessionID &&
    confirmed.worktree === plan.worktree && confirmed.candidateAbsent === true &&
    confirmed.baselineRef === plan.baselineRef && confirmed.baselineRestored === true;
}

// The proof immediately preceded the first withdrawal claim. Revalidate the
// original revision even when recovering from a later interrupted effect.
// Withdrawal claims are taken in this order; each claim is one revision.
const withdrawal = { remove: 1, restart: 2, revoke: 3 } as const;

function withdrawalProof(plan: ExecutionPlan, row: JournalRecord) {
  const s = row.state;
  if (s.phase !== "reverting" && s.phase !== "recovered") return rollbackProof(plan, row);
  const steps = s.phase === "recovered" ? 4 : withdrawal[s.claim];
  return rollbackProof(plan, { ...row, state: s.proof, version: row.version - steps });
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

  // A fresh withdrawal claims each effect durably before performing it. A
  // resumed one continues only from the worker's independent evidence: an
  // effect proven not done is performed exactly once under the durable claim
  // it already holds, and a done or unknown outcome never repeats it.
  async rollback(): Promise<Recovered> {
    this.stage = "rollback";
    const { ports, plan } = this;
    const row = await this.read();
    const proof = withdrawalProof(plan, row);
    const interrupted = row.state.phase === "reverting" ? row.state.claim : null;
    requireProof(row.state.phase !== "recovered", "ROLLBACK_FAILED");
    this.file = proof.file;
    const claimed = interrupted ? await (ports.journal.verifiedClaim?.(row) ?? "unknown") : null;
    // An unresolved outcome stops here and retains the record as evidence.
    if (claimed === "unknown") throw new Stop("ROLLBACK_FAILED");
    // A resumed worker owes the effects claimed at or after the interruption;
    // the interrupted claim itself only when proven not done.
    const owed = (claim: Withdrawal): boolean => interrupted === null ||
      withdrawal[claim] > withdrawal[interrupted] || (claim === interrupted && claimed === "not-done");
    if (!interrupted) {
      await this.checkFile(proof.file);
      await this.advance({ phase: "reverting", proof, claim: "remove" });
    }
    if (owed("remove")) {
      await this.checkFile(proof.file);
      const removed = await this.guarded(scope => ports.files.removeCreated(scope, proof.file));
      requireProof(removed?.kind === "removed",
        removed?.kind === "changed" ? "EXTERNAL_MODIFICATION" : "ROLLBACK_FAILED");
    }
    this.removed = true;
    this.time();
    // A resumed worker re-establishes absence before any further effect.
    if (interrupted) await this.checkAbsent();
    if (!interrupted || interrupted === "remove") {
      await this.advance({ phase: "reverting", proof, claim: "restart" });
    }
    if (owed("restart")) {
      const restarted = await this.guarded(scope => ports.restart.restartTarget(scope, "rollback"));
      this.time();
      requireProof(restarted?.kind === "ok", "ROLLBACK_FAILED");
    }
    if (!interrupted || interrupted !== "revoke") {
      await this.advance({ phase: "reverting", proof, claim: "revoke" });
    }
    if (owed("revoke")) {
      const trust = await this.guarded(scope => ports.trust.revokeAndConfirm(scope));
      requireProof(trust?.kind === "revoked-confirmed", "ROLLBACK_TRUST_UNCONFIRMED");
      this.time();
    }
    await this.checkAbsent();
    const confirmed = await this.guarded(scope => ports.recovery.confirm(scope));
    this.time();
    requireProof(confirmedBaseline(plan, confirmed), "ROLLBACK_FAILED");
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

// ---------------------------------------------------------------------------
// Durable local worker store. An offline building block: it proves nothing
// about a live host.
//
// - The journal is one SQLite database. A revision of an execution is one row
//   rewrite plus one history row, in a single immediate transaction with
//   synchronous=FULL, committed before the caller learns the CAS succeeded.
//   A per-row digest turns silent tampering into a refused read.
// - The lease is an open exclusive transaction on a separate lock database,
//   so the operating system releases it if the holder dies. Each acquisition
//   records the next never-repeating generation.
// - Evidence comes only from the trusted observers supplied at open and is
//   collected again for every transition.
//
// Not supplied: caller authentication, live adapters, power-loss proof and
// safety on a network file system. An installing record whose slot is absent
// or foreign has no forward edge and waits for a human decision, as does an
// unknown restart or revocation outcome.
// ---------------------------------------------------------------------------

const SCHEMA = "trophilot-restart-worker/1";
// No worker, lock or record ref may be this reserved word, so the lease
// reported for an instance that does not hold one can never equal an owner.
const unheld = Object.freeze({ workerRef: "unheld", lockRef: "unheld", recordRef: "unheld" });
const leaseIdentity = z.strictObject({ workerRef: ref, lockRef: ref }).readonly();
const absentSlot = z.strictObject({ kind: z.literal("absent"), path, nonLink: z.literal(true) }).readonly();
const storedRow = z.strictObject({
  execution_id: ref, record_ref: ref, version: z.int().nonnegative(),
  state: z.string().min(2), owner: z.string().min(2), approval: z.string().min(2),
  plan: z.string().min(2), pending: z.union([z.literal(0), z.literal(1)]),
  generation: z.int().nonnegative(), digest,
});
type StoredRow = z.infer<typeof storedRow>;
const historyRow = z.strictObject({
  version: z.int().nonnegative(), at_ms: z.number(), generation: z.int().nonnegative(),
  state: z.string(), evidence: z.string(),
});
type Reverting = Extract<JournalState, { phase: "reverting" }>;

/**
 * Trusted observers of one worker. They never mutate anything, are read
 * again for every transition, and must not inspect credentials or retain
 * prompts, raw quota or logs. A null, a failed parse or a throw is no
 * evidence: it never invents a transition.
 */
export interface WorkerEvidence {
  /** Current state of the direct config slot, as the file ports report it. */
  inspectTarget(): Promise<
    { kind: "absent"; path: string; nonLink: true } | { kind: "exists" | "unknown" }>;
  inspectCreated(): Promise<CreatedFile | { kind: "missing" | "unknown" }>;
  /** The service's own acceptance record, when it can be shown. */
  delivery(): Promise<ResumeReceipt | null>;
  observation(): Promise<TaskObservation | null>;
  /** Independent outcome of a claimed restart or trust revocation. */
  claim(claim: "restart" | "revoke"): Promise<ClaimOutcome>;
  /** Independent baseline observation, not a restart or trust receipt. */
  baseline(): Promise<Confirmation | null>;
  now(): number;
}

export interface WorkerStoreOptions {
  /** Absolute path of the journal database. Its lease lock is `${path}.lock`. */
  readonly path: string;
  readonly evidence: WorkerEvidence;
  /** Lease identity this instance must prove before any write. */
  readonly owner: { readonly workerRef: string; readonly lockRef: string };
  /** Journal identity pinned by whoever reopens it. Unpinned accepts any. */
  readonly journalID?: string;
  /** Create a new journal. Without it the journal must already exist. */
  readonly create?: boolean;
}

/** One reconciliation step, from evidence only. Nothing is ever resent. */
export type Reconciliation =
  | { readonly kind: "advanced"; readonly record: JournalRecord }
  | { readonly kind: "waiting"; readonly record: JournalRecord;
      readonly reason: "install-unverified" | "delivery-unconfirmed" | "observation-unavailable" }
  | { readonly kind: "claim"; readonly record: JournalRecord; readonly claim: Withdrawal;
      readonly outcome: ClaimOutcome }
  | { readonly kind: "settled"; readonly record: JournalRecord }
  | { readonly kind: "refused"; readonly reason: "missing" | "not-held" | "window-closed" };

export type WorkerStoreFault =
  | "journal-missing" | "journal-exists" | "journal-identity" | "journal-corrupt"
  | "journal-unavailable" | "closed" | "invalid-input";

export class WorkerStoreError extends Error {
  constructor(readonly reason: WorkerStoreFault) { super(reason); this.name = "WorkerStoreError"; }
}

/** One committed revision. Audit trail only; never recovery authority. */
export interface JournalRevision {
  readonly version: number;
  readonly atMs: number;
  readonly generation: number;
  readonly state: JournalState;
  readonly evidence: unknown;
}

interface Stored {
  readonly executionID: string;
  readonly record: JournalRecord;
  readonly plan: ExecutionPlan;
  readonly pending: boolean;
}

const DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS records (
  execution_id TEXT PRIMARY KEY,
  record_ref TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  owner TEXT NOT NULL,
  approval TEXT NOT NULL,
  plan TEXT NOT NULL,
  pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
  generation INTEGER NOT NULL,
  digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
  execution_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL,
  evidence TEXT NOT NULL,
  PRIMARY KEY (execution_id, version)
);
`;

function corrupt(): WorkerStoreError {
  return new WorkerStoreError("journal-corrupt");
}

function storedJson<T>(schema: z.ZodType<T>, text: string): T {
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw corrupt(); }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw corrupt();
  return parsed.data;
}

/** Evidence is what a trusted observer reports and the schema accepts. */
async function verified<T>(schema: z.ZodType<T>, observe: () => Promise<unknown>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(await observe());
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

function revision(next: unknown, proof: unknown): { next: JournalState; proof: unknown } | null {
  const parsed = state.safeParse(next);
  return parsed.success ? { next: parsed.data, proof } : null;
}

// The digest covers the raw stored text, so any silent edit is a mismatch.
function rowDigest(value: StoredRow): string {
  return hash([value.execution_id, value.record_ref, value.version, value.state, value.owner,
    value.approval, value.plan, value.pending]);
}

function sealedRow(executionID: string, record: JournalRecord, plan: ExecutionPlan, pending: boolean): StoredRow {
  const value = {
    execution_id: executionID, record_ref: record.owner.recordRef, version: record.version,
    state: JSON.stringify(record.state), owner: JSON.stringify(record.owner),
    approval: JSON.stringify(record.approval), plan: JSON.stringify(plan), pending: (pending ? 1 : 0) as 0 | 1,
    generation: 0, digest: "",
  };
  return { ...value, digest: rowDigest(value) };
}

function metaOf(db: Database, key: string): string | null {
  let value: string | null | undefined;
  try {
    value = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
  } catch { throw corrupt(); }
  return value ?? null;
}

function createJournal(db: Database): string {
  return db.transaction((): string => {
    db.exec(DDL);
    if (metaOf(db, "journalID") !== null) throw new WorkerStoreError("journal-exists");
    const journalID = randomBytes(16).toString("hex");
    const insert = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    insert.run("schema", SCHEMA);
    insert.run("journalID", journalID);
    insert.run("generation", "0");
    return journalID;
  }).immediate();
}

function existingJournal(db: Database, pinned: string | undefined): string {
  const journalID = metaOf(db, "journalID");
  if (journalID === null || (pinned !== undefined && journalID !== pinned)) {
    throw new WorkerStoreError("journal-identity");
  }
  if (metaOf(db, "schema") !== SCHEMA) throw corrupt();
  return journalID;
}

/** Open a worker journal. Creating and reopening are separate, explicit acts. */
export function openLocalWorkerStore(options: WorkerStoreOptions): LocalWorkerStore {
  const location = path.safeParse(options?.path);
  const who = leaseIdentity.safeParse(options?.owner);
  const create = options?.create === true;
  if (!location.success || !who.success || who.data.workerRef === "unheld" ||
    who.data.lockRef === "unheld" ||
    (options.journalID !== undefined && !ref.safeParse(options.journalID).success) ||
    (create && options.journalID !== undefined)) {
    throw new WorkerStoreError("invalid-input");
  }
  if (create === existsSync(location.data)) {
    throw new WorkerStoreError(create ? "journal-exists" : "journal-missing");
  }
  let db: Database | undefined;
  try {
    db = new Database(location.data, { create, readwrite: true });
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA journal_mode = DELETE");
    const journalID = create ? createJournal(db) : existingJournal(db, options.journalID);
    if (create) chmodSync(location.data, 0o600);
    return new LocalWorkerStore(options.evidence, who.data, db, location.data, journalID);
  } catch (error) {
    try { db?.close(); } catch { /* the opening fault is the useful one */ }
    if (error instanceof WorkerStoreError) throw error;
    if (error instanceof SQLiteError && error.code === "SQLITE_NOTADB") throw corrupt();
    throw new WorkerStoreError("journal-unavailable");
  }
}

export class LocalWorkerStore {
  private lock: Database | null = null;
  private lease: number | null = null;
  private closed = false;
  private readonly lockPath: string;
  readonly journal: WorkerJournal = Object.freeze<WorkerJournal>({
    read: executionID => this.snapshot(executionID),
    isCurrent: expected => this.current(expected),
    compareAndSet: (expected, next) => this.set(expected, next),
    verifiedClaim: expected => this.claimed(expected),
  });

  /** Prefer openLocalWorkerStore, which validates the journal and identity. */
  constructor(
    private readonly evidence: WorkerEvidence,
    private readonly identity: z.infer<typeof leaseIdentity>,
    private readonly db: Database,
    journalPath: string,
    readonly journalID: string,
  ) {
    this.lockPath = `${journalPath}.lock`;
  }

  get owner(): { readonly workerRef: string; readonly lockRef: string } { return this.identity; }

  /** True only while this instance still holds the lease it acquired. */
  get held(): boolean {
    try { return this.fence(); } catch { return false; }
  }

  /** Generation of the held lease, or null. Generations never repeat. */
  get generation(): number | null { return this.lease; }

  /**
   * Take the exclusive lease: an open exclusive transaction on the lock
   * database. Returns false while another holder exists; reads then report
   * the lease as not held. A lost lease is never re-taken implicitly.
   */
  acquire(): boolean {
    this.usable();
    if (this.lock !== null) return this.fence();
    try {
      this.lock = new Database(this.lockPath, { create: true, readwrite: true });
      this.lock.exec("PRAGMA busy_timeout = 0");
      this.lock.exec("PRAGMA synchronous = FULL");
      this.lock.exec("PRAGMA journal_mode = DELETE");
      this.lock.exec("BEGIN EXCLUSIVE");
      this.lock.prepare<{ tables: number }, []>("SELECT count(*) AS tables FROM sqlite_schema").get();
    } catch (error) {
      this.release();
      if (error instanceof WorkerStoreError) throw error;
      return false;
    }
    try {
      this.db.transaction(() => {
        const lease = Number(metaOf(this.db, "generation")) + 1;
        if (!Number.isSafeInteger(lease) || lease < 1) throw corrupt();
        this.db.prepare("UPDATE meta SET value = ? WHERE key = 'generation'").run(String(lease));
        this.lease = lease;
      }).immediate();
    } catch (error) {
      this.release();
      throw error;
    }
    chmodSync(this.lockPath, 0o600);
    return true;
  }

  release(): void {
    const lock = this.lock;
    this.lock = null;
    this.lease = null;
    if (!lock) return;
    try { if (lock.inTransaction) lock.exec("ROLLBACK"); } finally { lock.close(); }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
    this.db.close();
  }

  /**
   * Seal one execution as a ready/v0 record before any effect. Refused, as
   * null, without the live lease, an absent baseline or valid grants, and
   * for an execution ID or record ref that already exists: a consumed ID is
   * never recreated.
   */
  async provision(input: {
    readonly plan: ExecutionPlan; readonly approval: ApprovalBinding; readonly recordRef: string;
  }): Promise<JournalRecord | null> {
    const sealed = executionPlan.safeParse(input?.plan);
    const grant = binding.safeParse(input?.approval);
    const recordRef = ref.safeParse(input?.recordRef);
    if (!sealed.success || !grant.success || !recordRef.success || recordRef.data === "unheld" ||
      grant.data.planDigest !== computePlanDigest(sealed.data)) {
      throw new WorkerStoreError("invalid-input");
    }
    this.usable();
    const lease = this.lease;
    if (lease === null || !this.fence()) return null;
    const t = this.clock();
    if (!(t < grant.data.expiresAtMs && t < grant.data.rollback.expiresAtMs &&
      t <= sealed.data.recoveryDeadlineMs)) return null;
    if (!(await this.absent(sealed.data))) return null;
    const { executionID } = grant.data;
    const ready = record.parse({ approval: grant.data, owner: { ...this.identity, recordRef: recordRef.data },
      version: 0, state: { phase: "ready" } });
    return this.db.transaction((): JournalRecord | null => {
      if (this.lease !== lease || !this.fence()) return null;
      // The evidence await above may have outlived the grants: the sealing
      // gate is re-judged at the trusted clock inside the insertion
      // transaction, and that commit time is what the audit row records.
      const committedAt = this.clock();
      if (!(committedAt < grant.data.expiresAtMs && committedAt < grant.data.rollback.expiresAtMs &&
        committedAt <= sealed.data.recoveryDeadlineMs)) return null;
      const row = sealedRow(executionID, ready, sealed.data, true);
      try {
        this.db.prepare(`INSERT INTO records (execution_id, record_ref, version, state, owner, approval,
          plan, pending, generation, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.execution_id, row.record_ref, row.version, row.state, row.owner, row.approval,
          row.plan, row.pending, lease, row.digest);
      } catch (error) {
        if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_CONSTRAINT")) return null;
        throw error;
      }
      this.db.prepare("INSERT INTO history (execution_id, version, at_ms, generation, state, evidence) " +
        "VALUES (?, ?, ?, ?, ?, ?)").run(executionID, 0, committedAt, lease, row.state, JSON.stringify({ baseline: "absent" }));
      return ready;
    }).immediate();
  }

  /**
   * Reconcile an interrupted execution by at most one legal step, from
   * evidence only. An unverified install stays installing and a missing
   * receipt stays pending. A reverting record yields the independent outcome
   * of its claim, for the resumed caller to act on exactly once.
   */
  async reconcile(executionID: string): Promise<Reconciliation> {
    this.usable();
    const found = this.load(executionID);
    if (!found) return { kind: "refused", reason: "missing" };
    if (!this.holds(found.record)) return { kind: "refused", reason: "not-held" };
    if (!this.windowOpen(found, this.clock())) return { kind: "refused", reason: "window-closed" };
    const current = found.record.state;
    if (current.phase === "reverting") {
      return { kind: "claim", record: found.record, claim: current.claim,
        outcome: await this.outcomeOf(current, found.plan) };
    }
    if (current.phase === "installing") return this.step(executionID, "installed", "install-unverified");
    if (current.phase === "pending") return this.step(executionID, "accepted", "delivery-unconfirmed");
    if (current.phase === "accepted" || (current.phase === "observed" && current.observation.kind === "running")) {
      return this.step(executionID, "observed", "observation-unavailable");
    }
    return { kind: "settled", record: found.record };
  }

  /** Every committed revision of an execution, oldest first. */
  history(executionID: string): readonly JournalRevision[] {
    this.usable();
    return this.db.query<unknown, [string]>("SELECT version, at_ms, generation, state, evidence " +
      "FROM history WHERE execution_id = ? ORDER BY version").all(executionID).map(raw => {
      const parsed = historyRow.safeParse(raw);
      if (!parsed.success) throw corrupt();
      const { version, at_ms, generation, state: text, evidence } = parsed.data;
      return Object.freeze({
        version, atMs: at_ms, generation, state: storedJson(state, text),
        evidence: storedJson(z.unknown(), evidence),
      });
    });
  }

  private usable(): void {
    if (this.closed) throw new WorkerStoreError("closed");
  }

  private clock(): number {
    try { return this.evidence.now(); } catch { return NaN; }
  }

  // Any fault, including a closed store, means the lease is not held.
  private fence(): boolean {
    this.usable();
    try {
      return this.lock !== null && this.lease !== null && this.lock.inTransaction &&
        Number(metaOf(this.db, "generation")) === this.lease;
    } catch { return false; }
  }

  private load(executionID: string): Stored | null {
    const raw = this.db.query<unknown, [string]>("SELECT execution_id, record_ref, version, state, " +
      "owner, approval, plan, pending, generation, digest FROM records WHERE execution_id = ?").get(executionID);
    if (raw === null) return null;
    const parsed = storedRow.safeParse(raw);
    if (!parsed.success) throw corrupt();
    const text = parsed.data;
    const current = storedJson(state, text.state);
    const holder = storedJson(owner, text.owner);
    const grant = storedJson(binding, text.approval);
    const plan = storedJson(executionPlan, text.plan);
    const sealed = record.safeParse({ version: text.version, state: current, owner: holder, approval: grant });
    if (!sealed.success || text.execution_id !== executionID || text.record_ref !== holder.recordRef ||
      text.digest !== rowDigest(text) || text.pending !== (current.phase === "recovered" ? 0 : 1)) {
      throw corrupt();
    }
    return Object.freeze({ executionID, record: sealed.data, plan, pending: text.pending === 1 });
  }

  // The owner triple when this instance holds the live lease for it.
  private holds(target: JournalRecord): JournalRecord["owner"] | null {
    return target.owner.workerRef === this.identity.workerRef &&
      target.owner.lockRef === this.identity.lockRef && this.fence() ? target.owner : null;
  }

  private async snapshot(executionID: string): Promise<JournalSnapshot | null> {
    this.usable();
    const stored = this.load(executionID);
    if (!stored) return null;
    return snapshot.parse({ record: stored.record, held: this.holds(stored.record) ?? unheld,
      pendingRevert: stored.pending });
  }

  private current(expected: JournalRecord): boolean {
    try {
      const parsed = record.safeParse(expected);
      if (!parsed.success) return false;
      const stored = this.load(parsed.data.approval.executionID);
      return stored !== null && isDeepStrictEqual(stored.record, parsed.data) &&
        this.holds(stored.record) !== null;
    } catch { return false; }
  }

  private async set(expected: JournalRecord, next: JournalState): Promise<boolean> {
    const parsed = record.safeParse(expected);
    const sealed = state.safeParse(next);
    if (!parsed.success || !sealed.success) return false;
    this.usable();
    const stored = this.load(parsed.data.approval.executionID);
    // Stale, forged and foreign expectations never reach the observers.
    if (!stored || !isDeepStrictEqual(stored.record, parsed.data) || !this.holds(stored.record)) return false;
    const derived = await this.successor(stored, sealed.data.phase);
    if (!derived || !isDeepStrictEqual(derived.next, sealed.data)) return false;
    return this.commit(stored.executionID, parsed.data, derived.next, derived.proof);
  }

  private async claimed(expected: JournalRecord): Promise<ClaimOutcome> {
    this.usable();
    const parsed = record.safeParse(expected);
    const stored = parsed.success ? this.load(parsed.data.approval.executionID) : null;
    if (!parsed.success || !stored || !isDeepStrictEqual(stored.record, parsed.data) ||
      !this.holds(stored.record)) return "unknown";
    const current = stored.record.state;
    return current.phase === "reverting" ? this.outcomeOf(current, stored.plan) : "unknown";
  }

  private windowOpen(stored: Stored, t: number): boolean {
    return Number.isFinite(t) && t <= stored.plan.recoveryDeadlineMs &&
      t < stored.record.approval.rollback.expiresAtMs;
  }

  // Only deployment needs the deploy grant. Recording evidence and
  // withdrawing stay possible until the recovery window closes, so an
  // expired deploy grant never strands an installed candidate.
  private authorized(stored: Stored, edge: JournalState["phase"], t: number): boolean {
    if (!this.windowOpen(stored, t)) return false;
    const deploying = edge === "installing" || edge === "pending";
    return !deploying || (t < stored.record.approval.expiresAtMs && t < stored.plan.taskDeadlineMs);
  }

  // One immediate transaction: re-check the lease, the exact expected record
  // and the authority, then write the revision and its history together.
  private commit(executionID: string, expected: JournalRecord, next: JournalState, proof: unknown): boolean {
    return this.db.transaction((): boolean => {
      const lease = this.lease;
      if (lease === null || !this.fence()) return false;
      const stored = this.load(executionID);
      if (!stored || !isDeepStrictEqual(stored.record, expected) || !this.holds(stored.record)) return false;
      const t = this.clock();
      if (!this.authorized(stored, next.phase, t)) return false;
      const row = sealedRow(executionID, { ...expected, version: expected.version + 1, state: next },
        stored.plan, next.phase !== "recovered");
      this.db.prepare("UPDATE records SET version = ?, state = ?, owner = ?, approval = ?, pending = ?, " +
        "generation = ?, digest = ? WHERE execution_id = ?").run(
        row.version, row.state, row.owner, row.approval, row.pending, lease, row.digest, executionID);
      this.db.prepare("INSERT INTO history (execution_id, version, at_ms, generation, state, evidence) " +
        "VALUES (?, ?, ?, ?, ?, ?)").run(executionID, row.version, t, lease, row.state,
        JSON.stringify(proof ?? null));
      return true;
    }).immediate();
  }

  /** The single legal successor toward `edge`, with its evidence, or null
   * when stored state or evidence does not yet prove it due. */
  private async successor(
    stored: Stored, edge: JournalState["phase"],
  ): Promise<{ next: JournalState; proof: unknown } | null> {
    const { plan } = stored;
    const { version, state: current, approval } = stored.record;
    const id = attemptFor(plan, approval);
    const withdraw = () => revision({ phase: "reverting", proof: current, claim: "remove" }, null);
    switch (current.phase) {
      case "ready":
        return edge === "installing" ? revision({ phase: "installing" }, null) : null;
      case "installing": {
        if (edge !== "installed") return null;
        const file = await verified(created, () => this.evidence.inspectCreated());
        return file && ownsSlot(plan, file) ? revision({ phase: "installed", file }, file) : null;
      }
      case "installed":
        if (edge === "pending") return revision({ phase: "pending", file: current.file, attempt: id }, null);
        return edge === "reverting" ? withdraw() : null;
      case "pending": {
        if (edge !== "accepted") return null;
        const delivered = await verified(receipt, () => this.evidence.delivery());
        return delivered && isDeepStrictEqual(delivered.attempt, id)
          ? revision({ phase: "accepted", file: current.file, receipt: delivered }, delivered) : null;
      }
      case "accepted":
      case "observed": {
        // A terminal observation is consumed by withdrawal exactly once.
        const terminal = current.phase === "observed" && current.observation.kind !== "running";
        if (edge === "reverting") return terminal ? withdraw() : null;
        if (edge !== "observed" || terminal) return null;
        const seen = await verified(observation, () => this.evidence.observation());
        return seen && seen.priorVersion === version && isDeepStrictEqual(seen.attempt, id) &&
          seen.resumeRef === current.receipt.resumeRef
          ? revision({ phase: "observed", file: current.file, receipt: current.receipt, observation: seen }, seen)
          : null;
      }
      case "reverting": {
        if (edge === "recovered") {
          const baseline = await verified(confirmation, () => this.evidence.baseline());
          return current.claim === "revoke" && await this.outcome("revoke") === "done" &&
            await this.absent(plan) && baseline !== null && confirmedBaseline(plan, baseline)
            ? revision({ phase: "recovered", proof: current.proof }, baseline) : null;
        }
        if (edge !== "reverting") return null;
        // Each claim advances only once its own effect is independently done.
        if (current.claim === "remove") {
          return await this.absent(plan) ? revision({ ...current, claim: "restart" }, "absent") : null;
        }
        if (current.claim === "restart") {
          return await this.outcome("restart") === "done"
            ? revision({ ...current, claim: "revoke" }, "restart-done") : null;
        }
        return null;
      }
      default:
        return null;
    }
  }

  private async absent(plan: ExecutionPlan): Promise<boolean> {
    const seen = await verified(absentSlot, () => this.evidence.inspectTarget());
    return seen !== null && seen.path === `${plan.worktree}/opencode.json`;
  }

  private async outcome(claim: "restart" | "revoke"): Promise<ClaimOutcome> {
    return await verified(claimOutcome, () => this.evidence.claim(claim)) ?? "unknown";
  }

  /** Independent outcome of the withdrawal claim a reverting record holds.
   * Missing proof is unknown, never not-done. */
  private async outcomeOf(current: Reverting, plan: ExecutionPlan): Promise<ClaimOutcome> {
    if (current.claim !== "remove") return this.outcome(current.claim);
    if (await this.absent(plan)) return "done";
    const file = await verified(created, () => this.evidence.inspectCreated());
    // Only the unchanged candidate still in its slot proves that the removal
    // never happened.
    return file !== null && isDeepStrictEqual(file, current.proof.file) ? "not-done" : "unknown";
  }

  private refusal(stored: Stored | null): Extract<Reconciliation, { kind: "refused" }> {
    return !stored ? { kind: "refused", reason: "missing" }
      : !this.holds(stored.record) ? { kind: "refused", reason: "not-held" }
      : { kind: "refused", reason: "window-closed" };
  }

  private async step(
    executionID: string, edge: JournalState["phase"],
    reason: Extract<Reconciliation, { kind: "waiting" }>["reason"],
  ): Promise<Reconciliation> {
    const stored = this.load(executionID);
    const derived = stored ? await this.successor(stored, edge) : null;
    if (stored && derived && this.commit(executionID, stored.record, derived.next, derived.proof)) {
      const after = this.load(executionID);
      return after ? { kind: "advanced", record: after.record } : { kind: "refused", reason: "missing" };
    }
    const found = this.load(executionID);
    return found && this.holds(found.record) && this.windowOpen(found, this.clock())
      ? { kind: "waiting", record: found.record, reason } : this.refusal(found);
  }
}
