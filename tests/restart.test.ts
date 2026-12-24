import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import {
  computePlanDigest,
  openLocalWorkerStore,
  rollbackRestart,
  runRestartOnce,
  validatePlan,
  WorkerStoreError,
  type ActivitySnapshot,
  type ApprovalBinding,
  type Attempt,
  type ClaimOutcome,
  type Confirmation,
  type CreatedFile,
  type ExecutionPlan,
  type JournalRecord,
  type JournalState,
  type LocalWorkerStore,
  type RestartPorts,
  type ResumeReceipt,
  type TaskObservation,
  type Withdrawal,
  type WorkerEvidence,
  type WorkerJournal,
} from "../scripts/restart-core";

const plan: ExecutionPlan = {
  sessionID: "ses_restart_test",
  appName: "Synthetic App",
  appBundleID: "com.example.synthetic",
  cliRef: "/synthetic/bin/opencode",
  worktree: "/synthetic/worktree",
  packageDigest: "a".repeat(64),
  packageName: "trophilot",
  packageVersion: "0.0.0",
  taskRef: "small-task-ref",
  authorizationChannelRef: "synthetic-manual-channel",
  serviceRef: "service-1",
  packageOrigin: "/synthetic/reviewed",
  manifestDigest: "b".repeat(64),
  desktopApprovalHash: "c".repeat(64),
  configDigest: "d".repeat(64),
  baselineRef: "baseline-1",
  taskDeadlineMs: 10,
  recoveryDeadlineMs: 20,
  effects: ["install", "restart", "authorize", "resume", "remove", "rollback-restart", "revoke"],
};
const executionID = "exec-restart-1";
const planDigest = computePlanDigest(plan);
const approval: ApprovalBinding = {
  executionID, planDigest, expiresAtMs: 9, approvalRef: "deploy",
  rollback: { executionID, planDigest, expiresAtMs: 21, approvalRef: "withdraw" },
};
const owner = { workerRef: "worker-1", lockRef: "lock-1", recordRef: "record-1" };
const file: CreatedFile = {
  kind: "created", createdPath: "/synthetic/worktree/opencode.json",
  fileID: "device:inode:generation", contentDigest: plan.configDigest,
  exclusive: true, regular: true, nonLink: true,
};
const idle = { target: "idle", otherActive: false } as const;
const busy = { target: "busy", otherActive: false } as const;
const operationID = createHash("sha256")
  .update(JSON.stringify(["resume", executionID, planDigest])).digest("hex");
const id: Attempt = {
  executionID, operationID, attemptID: `${operationID}:1`, sessionID: plan.sessionID, taskRef: plan.taskRef,
};
const receipt: ResumeReceipt = { kind: "accepted", attempt: id, resumeRef: "service-receipt-1" };
const signal = (kind: TaskObservation["kind"], priorVersion = 4): TaskObservation => ({
  kind, priorVersion, attempt: id, resumeRef: receipt.resumeRef,
});
const confirmation: Confirmation = {
  appName: plan.appName, appBundleID: plan.appBundleID, cliRef: plan.cliRef,
  serviceRef: plan.serviceRef, sessionID: plan.sessionID, worktree: plan.worktree,
  appHealthy: true, serviceHealthy: true, originalSessionRestored: true,
  candidateAbsent: true, baselineRef: plan.baselineRef, baselineRestored: true,
};

// In-memory model only. This store, including independent service evidence,
// outlives each disposable worker and caller. It is NOT durable storage.
class World {
  slot: CreatedFile | null = null;
  delivered: ResumeReceipt | null = null;
  observed: TaskObservation | null = null;
  confirmed = false;
  restarted: ClaimOutcome = "not-done";
  revoked: ClaimOutcome = "not-done";
  activity: ActivitySnapshot = idle;
  now = 1;
  calls: string[] = [];
  effects: string[] = [];
  acts: string[] = [];
  hook: (event: string) => void = () => {};

  event(name: string) {
    this.calls.push(name);
    this.hook(name);
  }
}

class Store extends World {
  row: JournalRecord = structuredClone({ version: 0, owner, approval, state: { phase: "ready" } });
  held = { ...owner };
  pendingRevert = true;

  current(expected: JournalRecord) {
    return same(this.row, expected) && same(this.held, this.row.owner) &&
      this.pendingRevert === (this.row.state.phase !== "recovered");
  }

  // Derive allowable successors from stored state, not a caller-provided
  // copy of the next record. A commit and its version increment are atomic.
  commit(expected: JournalRecord, next: JournalState): boolean {
    if (!this.current(expected) || !this.pendingRevert) return false;
    const { state: s, version } = this.row;
    if (!Number.isFinite(this.now) || this.now > plan.recoveryDeadlineMs ||
        this.now >= this.row.approval.rollback.expiresAtMs) return false;
    let successor: JournalState;
    switch (s.phase) {
      case "ready":
        successor = { phase: "installing" };
        break;
      case "installing":
        if (!same(this.slot, file)) return false;
        successor = { phase: "installed", file };
        break;
      case "installed":
        successor = next.phase === "pending"
          ? { phase: "pending", file, attempt: id }
          : { phase: "reverting", proof: s, claim: "remove" };
        break;
      case "pending":
        if (!this.delivered || !same(this.delivered, receipt)) return false;
        successor = { phase: "accepted", file, receipt: this.delivered };
        break;
      case "accepted":
      case "observed":
        if (s.phase === "observed" && s.observation.kind !== "running") {
          successor = { phase: "reverting", proof: s, claim: "remove" };
          break;
        }
        if (!this.observed || !same(this.observed, signal(this.observed.kind, version))) return false;
        successor = { phase: "observed", file, receipt, observation: this.observed };
        break;
      case "reverting":
        if (this.slot !== null) return false;
        if (s.claim === "remove") successor = { ...s, claim: "restart" };
        else if (s.claim === "restart") successor = { ...s, claim: "revoke" };
        else {
          if (!this.confirmed) return false;
          successor = { phase: "recovered", proof: s.proof };
        }
        break;
      default:
        return false;
    }
    if (!same(next, successor)) return false;
    this.row = structuredClone({ ...this.row, version: version + 1, state: successor });
    this.pendingRevert = next.phase !== "recovered";
    return true;
  }
}

function memoryJournal(db: Store): WorkerJournal {
  return {
    async read(key) {
      db.event(`read:${db.row.state.phase}`);
      if (key !== db.row.approval.executionID) return null;
      return structuredClone({ record: db.row, held: db.held, pendingRevert: db.pendingRevert });
    },
    isCurrent: expected => db.current(expected),
    async compareAndSet(expected, next) {
      db.event(`cas:${next.phase}`);
      const committed = db.commit(expected, next);
      if (committed) db.event(`committed:${next.phase}`);
      return committed;
    },
  };
}

function fenced(db: World, journal: WorkerJournal): RestartPorts {
  const effect = (name: string, scope: { plan: ExecutionPlan; record: JournalRecord }) => {
    db.effects.push(name);
    if (!same(scope.plan, plan) || !journal.isCurrent(scope.record) || !same(db.activity, idle) ||
        !Object.isFrozen(scope.plan) || !Object.isFrozen(scope.plan.effects)) throw Error("unsafe effect");
    db.event(name);
  };
  return {
    clock: {
      nowMs: () => db.now,
      sleepMs: async ms => { db.now += ms; db.event("sleep"); },
    },
    activity: { check: async () => { db.event("activity"); return db.activity; } },
    journal,
    files: {
      async inspectTarget() {
        db.event("inspect");
        return db.slot ? { kind: "exists" } : { kind: "absent", nonLink: true, path: file.createdPath };
      },
      async install(scope) {
        effect("install", scope);
        if (db.slot) return { kind: "conflict" };
        db.slot = { ...file };
        return { ...db.slot };
      },
      async inspectCreated() {
        db.event("inspect-file");
        return db.slot ? { ...db.slot } : { kind: "missing" };
      },
      async removeCreated(scope, expected) {
        effect("remove", scope);
        if (!same(db.slot, expected) || !same(expected, file)) return { kind: "changed" };
        db.slot = null;
        db.acts.push("remove");
        return { kind: "removed" };
      },
    },
    restart: {
      async restartTarget(scope, phase) {
        effect(`restart:${phase}`, scope);
        if (phase === "rollback") { db.restarted = "done"; db.acts.push("restart:rollback"); }
        return { kind: "ok" };
      },
    },
    desktop: {
      async awaitAuthorization(scope) {
        effect("authorize", scope);
        return { kind: "approved", desktopApprovalHash: plan.desktopApprovalHash };
      },
    },
    plugin: {
      async verifyLoaded() {
        db.event("load");
        const { packageDigest, packageOrigin, manifestDigest, packageName, packageVersion, serviceRef, sessionID } = plan;
        return { kind: "loaded", packageDigest, packageOrigin, manifestDigest, packageName,
          packageVersion, serviceRef, sessionID };
      },
    },
    resume: {
      async resumeOnce(scope, attempt) {
        effect("resume", scope);
        if (scope.record.state.phase !== "pending" || !same(attempt, id) || db.delivered) throw Error("dispatch");
        db.delivered = structuredClone(receipt);
        return structuredClone(db.delivered);
      },
      async observeTask(scope) {
        db.event("observe");
        db.observed = signal("completed", scope.record.version);
        return structuredClone(db.observed);
      },
    },
    trust: {
      async revokeAndConfirm(scope) {
        effect("revoke", scope);
        db.revoked = "done";
        db.acts.push("revoke");
        return { kind: "revoked-confirmed" };
      },
    },
    recovery: {
      async confirm() {
        db.event("confirm");
        db.confirmed = true;
        return { ...confirmation };
      },
    },
  };
}

function worker(db: Store): RestartPorts {
  return fenced(db, memoryJournal(db));
}

function evidence(db: World): WorkerEvidence {
  return {
    async inspectTarget() {
      return db.slot ? { kind: "exists" } : { kind: "absent", nonLink: true, path: file.createdPath };
    },
    async inspectCreated() {
      return db.slot ? { ...db.slot } : { kind: "missing" };
    },
    async delivery() {
      return db.delivered ? structuredClone(db.delivered) : null;
    },
    async observation() {
      return db.observed ? structuredClone(db.observed) : null;
    },
    async claim(claim) {
      return claim === "restart" ? db.restarted : db.revoked;
    },
    async baseline() {
      return db.confirmed ? { ...confirmation } : null;
    },
    now: () => db.now,
  };
}

function resumable(db: Store): WorkerJournal {
  return {
    ...memoryJournal(db),
    async verifiedClaim(expected) {
      const state = db.row.state;
      if (state.phase !== "reverting" || !same(db.row, expected)) return "unknown";
      const claim: Withdrawal = state.claim;
      if (claim === "remove") {
        return db.slot === null ? "done" : same(db.slot, file) ? "not-done" : "unknown";
      }
      return claim === "restart" ? db.restarted : db.revoked;
    },
  };
}

type CrashPoint = readonly ["claim" | "effect" | "recovered",
  "remove" | "restart" | "revoke" | null, "before" | "after"];

function crashing(db: World, ports: RestartPorts, [at, which, when]: CrashPoint): RestartPorts {
  const copy: RestartPorts = {
    ...ports,
    journal: { ...ports.journal },
    files: { ...ports.files },
    restart: { ...ports.restart },
    trust: { ...ports.trust },
  };
  if (at === "effect") {
    const name = which === "remove" ? "remove" : which === "restart" ? "restart:rollback" : "revoke";
    if (when === "before") {
      db.hook = event => { if (event === name) throw Error("lost worker"); };
      return copy;
    }
    if (which === "remove") {
      const original = copy.files.removeCreated;
      copy.files.removeCreated = async (scope, expected) => {
        await original(scope, expected);
        throw Error("lost worker");
      };
    } else if (which === "restart") {
      const original = copy.restart.restartTarget;
      copy.restart.restartTarget = async (scope, phase) => {
        const result = await original(scope, phase);
        if (phase === "rollback") throw Error("lost worker");
        return result;
      };
    } else {
      const original = copy.trust.revokeAndConfirm;
      copy.trust.revokeAndConfirm = async scope => {
        await original(scope);
        throw Error("lost worker");
      };
    }
    return copy;
  }
  const original = copy.journal.compareAndSet;
  copy.journal.compareAndSet = async (expected, next) => {
    const hit = at === "recovered"
      ? next.phase === "recovered"
      : next.phase === "reverting" && next.claim === which;
    if (!hit) return original(expected, next);
    if (when === "before") throw Error("lost worker");
    await original(expected, next);
    throw Error("lost worker");
  };
  return copy;
}

function setOutcome(world: World, which: Withdrawal, outcome: ClaimOutcome) {
  if (which === "remove") {
    world.slot = outcome === "done" ? null : outcome === "not-done" ? { ...file } : { ...file, fileID: "foreign" };
  } else if (which === "restart") world.restarted = outcome;
  else world.revoked = outcome;
}

const run = (db: Store, ports = worker(db)) =>
  runRestartOnce(plan, db.row.approval, ports, { pollIntervalMs: 1, maxPolls: 10 });
const rollback = (db: Store) => rollbackRestart(plan, executionID, worker(db));
const blocked = { status: "failed", recovered: false };
const beforeDispatch = ["install", "restart:install", "authorize"];
const submitted = [...beforeDispatch, "resume"];
const reversed = ["remove", "restart:rollback", "revoke"];

async function crashAfter(phase: JournalState["phase"]) {
  const db = new Store();
  db.hook = event => { if (event === `committed:${phase}`) throw Error("lost worker acknowledgment"); };
  expect(await run(db)).toMatchObject(blocked);
  db.hook = () => {};
  expect(db.row.state.phase).toBe(phase);
  return db;
}

describe("worker-owned restart protocol", () => {
  test("durable pending precedes one dispatch; completion and confirmed withdrawal precede success", async () => {
    const db = new Store();
    const ports = worker(db);
    ports.resume.observeTask = async () => {
      db.observed = signal(db.row.version < 6 ? "running" : "completed", db.row.version);
      return db.observed;
    };
    expect(await run(db, ports)).toMatchObject({
      status: "succeeded", resume: "resumed", recovered: true, rolledBack: true, planDigest, executionID,
    });
    expect(db.now).toBe(3);
    expect(db.effects).toEqual([...submitted, ...reversed]);
    expect(db.calls.indexOf("committed:pending")).toBeLessThan(db.calls.indexOf("resume"));
    expect(db.calls.indexOf("confirm")).toBeLessThan(db.calls.indexOf("committed:recovered"));
    expect(db.row).toMatchObject({ version: 11, state: { phase: "recovered" } });
    expect(await run(db)).toMatchObject({ ...blocked, code: "DUPLICATE_EXECUTION" });
    expect(await rollback(db)).toMatchObject(blocked);
    expect(db.effects).toEqual([...submitted, ...reversed]);
  });

  test("two recreated workers racing the same version cannot both dispatch or remove", async () => {
    const db = new Store();
    const runs = await Promise.all([run(db), run(db)]);
    expect(runs.filter(r => r.status === "succeeded")).toHaveLength(1);
    expect(db.effects).toEqual([...submitted, ...reversed]);
    const second = await crashAfter("installed");
    const stale = structuredClone(second.row);
    const attempts = await Promise.all([rollback(second), rollback(second)]);
    expect(attempts.filter(r => r.recovered)).toHaveLength(1);
    expect(second.effects).toEqual(["install", ...reversed]);
    expect(await worker(second).journal.compareAndSet(stale, { phase: "pending", file, attempt: id })).toBe(false);
  });

  test("CAS refusal or a false acknowledgment is not durable pending", async () => {
    for (const ack of [false, true]) {
      const db = new Store();
      const ports = worker(db);
      const cas = ports.journal.compareAndSet;
      ports.journal.compareAndSet = (row, next) =>
        next.phase === "pending" ? Promise.resolve(ack) : cas(row, next);
      expect(await run(db, ports)).toMatchObject(blocked);
      expect(db.row.state.phase).toBe("installed");
      expect(db.effects).toEqual(beforeDispatch);
    }
  });

  for (const phase of ["installing", "pending", "accepted", "reverting"] as const) {
    test(`lost ${phase} acknowledgment cannot be replayed or treated as terminal`, async () => {
      const db = await crashAfter(phase);
      const prior = [...db.effects];
      expect(await run(db)).toMatchObject(blocked);
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(prior);
      expect(db.effects).not.toContain("remove");
    });
  }

  test("dispatch crashes after delivery; only worker reconciliation permits a later rollback", async () => {
    const db = new Store();
    const ports = worker(db);
    const dispatch = ports.resume.resumeOnce;
    ports.resume.resumeOnce = async (...args) => { await dispatch(...args); throw Error("crash"); };
    expect(await run(db, ports)).toMatchObject({
      ...blocked, recoveryInfo: { record: { version: 3, state: { phase: "pending", attempt: id } } },
    });
    expect(db.delivered).toEqual(receipt);
    expect(db.row.state).toEqual({ phase: "pending", file, attempt: id });
    expect(await rollback(db)).toMatchObject(blocked);
    expect(await run(db)).toMatchObject(blocked);
    expect(db.effects).toEqual(submitted);
    expect(db.commit(db.row, { phase: "accepted", file, receipt })).toBe(true);
    expect(await rollback(db)).toMatchObject(blocked);
    const stale = structuredClone(db.row);
    db.observed = signal("running");
    expect(db.commit(db.row, { phase: "observed", file, receipt, observation: db.observed })).toBe(true);
    expect(db.commit(stale, { phase: "installed", file })).toBe(false);
    expect(db.commit(db.row, { phase: "installed", file })).toBe(false);
    expect(await rollback(db)).toMatchObject(blocked);
    db.observed = signal("completed", 5);
    expect(db.commit(db.row, { phase: "observed", file, receipt, observation: db.observed })).toBe(true);
    expect(await rollback(db)).toMatchObject({ status: "rolled-back", recovered: true });
    expect(db.effects).toEqual([...submitted, ...reversed]);
  });

  test("bad grant, scope, metadata, effects or preview-only plan stops before effects", async () => {
    for (const changes of [
      { packageName: {} }, { packageName: null }, { packageName: "../trophilot" },
      { packageName: "" }, { packageVersion: 1 }, { worktree: "/x/../other" },
      { worktree: "/" }, { worktree: "/other/" }, { worktree: "relative" },
      { effects: plan.effects.slice(1) }, { serviceRef: undefined }, { packageOrigin: "relative" },
      { manifestDigest: "bad" }, { authorizationChannelRef: "unconfirmed" }, { recoveryDeadlineMs: 10 },
    ]) {
      const bad = { ...plan, ...changes } as ExecutionPlan;
      const db = new Store();
      expect(await runRestartOnce(bad, approval, worker(db))).toMatchObject({ ...blocked, code: "PLAN_INVALID" });
      expect(db.calls).toEqual([]);
    }
    expect(validatePlan({ ...plan, packageName: 1 as never })).toContain("packageName-invalid");
    for (const changes of [{ expiresAtMs: 1 }, { planDigest: "f".repeat(64) }, { executionID: "other" }]) {
      const db = new Store();
      expect(await runRestartOnce(plan, { ...approval, ...changes }, worker(db))).toMatchObject(blocked);
      expect(db.calls).toEqual([]);
    }
    for (const key of ["serviceRef", "packageOrigin", "manifestDigest", "configDigest",
      "baselineRef", "desktopApprovalHash", "worktree", "sessionID"] as const) {
      const changed = { ...plan, [key]: key.endsWith("Digest") || key.endsWith("Hash") ? "f".repeat(64) : "/other" };
      expect(computePlanDigest(changed)).not.toBe(planDigest);
      const db = new Store();
      expect(await runRestartOnce(changed, approval, worker(db))).toMatchObject(blocked);
      expect(db.calls).toEqual([]);
    }
    for (const rollback of [
      undefined, { ...approval.rollback, approvalRef: approval.approvalRef },
      { ...approval.rollback, executionID: "other" }, { ...approval.rollback, planDigest: "0".repeat(64) },
      { ...approval.rollback, expiresAtMs: 1 }, { ...approval.rollback, approvalRef: "not-provisioned" },
    ]) {
      const db = new Store();
      expect(await runRestartOnce(plan, { ...approval, rollback } as ApprovalBinding, worker(db))).toMatchObject(blocked);
      expect(db.effects).toEqual([]);
    }
  });

  test("original plan, nested effects and both grants cannot drift during awaits", async () => {
    const db = new Store();
    const input = structuredClone(plan);
    const grant = structuredClone(approval);
    db.hook = event => {
      if (event !== "activity") return;
      Object.assign(input, { worktree: "/other", serviceRef: "other", manifestDigest: "other", packageOrigin: "/other" });
      Object.assign(input.effects, { 0: "other" });
      Object.assign(grant, { executionID: "other", expiresAtMs: 0 });
      Object.assign(grant.rollback, { approvalRef: "other", expiresAtMs: 0 });
    };
    expect(await runRestartOnce(input, grant, worker(db))).toMatchObject({ status: "succeeded", executionID, planDigest });
    expect(db.effects).toEqual([...submitted, ...reversed]);
  });

  test("missing worker, stale live lease or missing pending revert blocks all target writes", async () => {
    for (const change of ["missing", "submitted", "lock", "worker", "record", "pending"]) {
      const db = new Store();
      const ports = worker(db);
      if (change === "missing") ports.journal.read = async () => null;
      if (change === "submitted") ports.journal.read = async () => ({ kind: "submitted" } as never);
      if (change === "lock") db.held.lockRef = "other";
      if (change === "worker") db.held.workerRef = "other";
      if (change === "record") db.held.recordRef = "other";
      if (change === "pending") db.pendingRevert = false;
      expect(await run(db, ports)).toMatchObject(blocked);
      expect(db.effects).toEqual([]);
    }
  });
});

describe("delivery and evidence", () => {
  test("unknown, failed, already-running, malformed or foreign receipt stays pending", async () => {
    for (const result of [
      null, { kind: "unknown" }, { kind: "failed" }, { kind: "already-running" },
      { kind: "accepted", attempt: id }, { ...receipt, resumeRef: "" },
      ...Object.keys(id).map(key => ({ ...receipt, attempt: { ...id, [key]: "other" } })),
    ]) {
      const db = new Store();
      const ports = worker(db);
      const dispatch = ports.resume.resumeOnce;
      ports.resume.resumeOnce = async (...args) => { await dispatch(...args); return result as never; };
      expect(await run(db, ports)).toMatchObject({ ...blocked, code: "RESUME_RECEIPT_UNKNOWN" });
      expect(db.row.state.phase).toBe("pending");
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(submitted);
      expect(db.calls).not.toContain("observe");
    }
  });

  test("running then stale, contradictory, missing or foreign observation cannot unlock either path", async () => {
    const completed = signal("completed", 5);
    for (const result of [
      { kind: "unknown" }, { kind: "completed" }, signal("completed"), signal("failed", 6),
      { ...completed, kind: "not-delivered" }, { ...completed, resumeRef: "" },
      { ...completed, resumeRef: "other" }, { ...completed, attempt: { ...id, taskRef: "other" } },
      { ...completed, attempt: { ...id, attemptID: "stale" } },
    ]) {
      const db = new Store();
      const ports = worker(db);
      ports.resume.observeTask = async () => {
        if (db.row.version === 4) return db.observed = signal("running");
        return result as never;
      };
      expect(await run(db, ports)).toMatchObject({ ...blocked, code: "TASK_OBSERVATION_UNKNOWN" });
      expect(db.row).toMatchObject({ version: 5, state: { observation: { kind: "running" } } });
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(submitted);
    }
  });

  test("a failed task permits recovery but never task success", async () => {
    const db = new Store();
    const ports = worker(db);
    ports.resume.observeTask = async () => db.observed = signal("failed");
    expect(await run(db, ports)).toMatchObject({
      status: "failed", stage: "task-wait", code: "TASK_FAILED", recovered: true, rolledBack: true,
    });
    expect(db.effects).toEqual([...submitted, ...reversed]);
  });

  test("a running task at expiry or polling limit is not interrupted", async () => {
    for (const maxPolls of [1, 20]) {
      const db = new Store();
      const ports = worker(db);
      ports.resume.observeTask = async () => db.observed = signal("running", db.row.version);
      expect(await runRestartOnce(plan, approval, ports, { maxPolls, pollIntervalMs: 1 })).toMatchObject(blocked);
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(submitted);
      expect(db.now).toBe(maxPolls === 1 ? 1 : approval.expiresAtMs);
    }
  });

  test("standalone recovery rejects stale or contradictory terminal evidence", async () => {
    for (const change of [
      { priorVersion: 3 }, { resumeRef: "other" }, { resumeRef: undefined },
      { kind: "not-delivered" }, { kind: "running" }, { attempt: { ...id, sessionID: "other" } },
    ]) {
      const db = await crashAfter("observed");
      db.row = { ...db.row, state: { ...db.row.state, observation: { ...signal("completed"), ...change } } as JournalState };
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(submitted);
    }
  });
});

describe("exclusive config and recovery", () => {
  test("only the absent, non-link direct slot can be installed", async () => {
    for (const result of [
      { kind: "exists" }, { kind: "unknown" }, { kind: "absent" },
      { kind: "absent", path: "/other", nonLink: true },
      { kind: "absent", path: file.createdPath, nonLink: false },
    ]) {
      const db = new Store();
      const ports = worker(db);
      ports.files.inspectTarget = async () => result as never;
      expect(await run(db, ports)).toMatchObject(blocked);
      expect(db.effects).toEqual([]);
    }
  });

  test("wrong-slot or uncertain creation can neither restart nor authorize deletion", async () => {
    for (const result of [
      undefined, { kind: "created" }, { ...file, createdPath: "/other" },
      { ...file, contentDigest: "e".repeat(64) }, { ...file, nonLink: false },
      { ...file, exclusive: false }, { ...file, regular: false }, { ...file, fileID: "" },
    ]) {
      const db = new Store();
      const ports = worker(db);
      const install = ports.files.install;
      ports.files.install = async scope => {
        await install(scope);
        if (!result) throw Error("unknown write");
        return result as never;
      };
      expect(await run(db, ports)).toMatchObject({ ...blocked, installed: true, recoveryInfo: { installUncertain: true } });
      expect(db.row.state.phase).toBe("installing");
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(["install"]);
    }
  });

  test("synthetic caller claims, wrong plan, wrong-slot and uncertain worker records are not authority", async () => {
    const db = await crashAfter("installed");
    expect(await rollbackRestart(plan, { ...db.row, createdPath: "/other" } as never, worker(db))).toMatchObject(blocked);
    expect(await rollbackRestart({ ...plan, worktree: "/other" }, executionID, worker(db))).toMatchObject(blocked);
    expect(await rollbackRestart(plan, "other", worker(db))).toMatchObject(blocked);
    for (const change of [
      { file: { ...file, createdPath: "/other" } }, { file: { ...file, nonLink: false } },
      { file: { ...file, contentDigest: "f".repeat(64) } }, { installUncertain: true },
      { phase: "installed", delivery: "none" },
    ]) {
      db.row = { ...db.row, state: { phase: "installed", file, ...change } as JournalState };
      expect(await rollback(db)).toMatchObject(blocked);
    }
    expect(db.effects).toEqual(["install"]);
  });

  test("same-content replacement, links and byte changes block both rollback paths", async () => {
    for (const change of [{ fileID: "replacement" }, { nonLink: false }, { contentDigest: "e".repeat(64) }]) {
      const db = new Store();
      db.hook = event => {
        if (event === "committed:observed") db.slot = { ...file, ...change } as CreatedFile;
      };
      expect(await run(db)).toMatchObject({ ...blocked, code: "EXTERNAL_MODIFICATION" });
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(submitted);
    }
    const db = await crashAfter("installed");
    db.hook = event => { if (event === "remove") db.slot = { ...file, fileID: "race" }; };
    expect(await rollback(db)).toMatchObject({ ...blocked, rolledBack: false });
    expect(db.slot?.fileID).toBe("race");
  });

  test("file replacement during durable pending blocks dispatch", async () => {
    const db = new Store();
    db.hook = event => {
      if (event === "committed:pending") db.slot = { ...file, fileID: "replacement" };
    };
    expect(await run(db)).toMatchObject({ ...blocked, code: "EXTERNAL_MODIFICATION" });
    expect(await rollback(db)).toMatchObject(blocked);
    expect(db.effects).toEqual(beforeDispatch);
  });

  test("restart, authorization and package failures withdraw without dispatch", async () => {
    for (const phase of ["restart", "authorization", "load"]) {
      const db = new Store();
      const ports = worker(db);
      if (phase === "restart") ports.restart.restartTarget = async (_, mode) => ({
        kind: mode === "install" ? "failed" : "ok",
      });
      if (phase === "authorization") ports.desktop.awaitAuthorization = async () => ({ kind: "blocked" });
      if (phase === "load") {
        const load = ports.plugin.verifyLoaded;
        ports.plugin.verifyLoaded = async scope => ({ ...await load(scope), packageOrigin: "/other" });
      }
      expect(await run(db, ports)).toMatchObject({ status: "failed", recovered: true, rolledBack: true });
      expect(db.effects).not.toContain("resume");
      expect(db.effects).toContain("remove");
      expect(db.effects).toContain("revoke");
      expect(db.calls).toContain("confirm");
    }
  });

  test("revocation and independent app/service/session/absence/baseline evidence are mandatory", async () => {
    for (const key of ["trust", "absent", ...Object.keys(confirmation)]) {
      const db = new Store();
      const ports = worker(db);
      if (key === "trust") ports.trust.revokeAndConfirm = async () => ({ kind: "not-confirmed" });
      else if (key === "absent") db.hook = event => { if (event === "revoke") db.slot = file; };
      else ports.recovery.confirm = async () => ({
        ...confirmation, [key]: typeof confirmation[key as keyof Confirmation] === "boolean" ? false : "other",
      });
      expect(await run(db, ports)).toMatchObject({ ...blocked, stage: "rollback", rolledBack: true });
      expect(db.row.state.phase).toBe("reverting");
      expect(await rollback(db)).toMatchObject(blocked);
    }
  });
});

describe("interrupted withdrawal", () => {
  const resume = (db: Store) => rollbackRestart(plan, executionID, fenced(db, resumable(db)));

  test("each withdrawal effect happens at most once across a crash and its resume", async () => {
    const points: CrashPoint[] = [
      ["claim", "remove", "after"],
      ["effect", "remove", "before"],
      ["effect", "remove", "after"],
      ["claim", "restart", "after"],
      ["effect", "restart", "before"],
      ["effect", "restart", "after"],
      ["claim", "revoke", "after"],
      ["effect", "revoke", "before"],
      ["effect", "revoke", "after"],
    ];
    for (const point of points) {
      const db = await crashAfter("installed");
      expect(await rollbackRestart(plan, executionID, crashing(db, worker(db), point)))
        .toMatchObject(blocked);
      db.hook = () => {};
      expect(db.row.state).toMatchObject({ phase: "reverting", claim: point[1] });
      expect(await resume(db)).toMatchObject({ status: "rolled-back", recovered: true });
      expect(db.acts).toEqual(reversed);
      expect(db.row).toMatchObject({ version: 6, state: { phase: "recovered" } });
    }
    const db = await crashAfter("installed");
    expect(await rollbackRestart(plan, executionID, crashing(db, worker(db), ["recovered", null, "after"])))
      .toMatchObject(blocked);
    db.hook = () => {};
    expect(db.row).toMatchObject({ version: 6, state: { phase: "recovered" } });
    expect(db.acts).toEqual(reversed);
    expect(await resume(db)).toMatchObject({ ...blocked, code: "ROLLBACK_FAILED" });
    expect(db.acts).toEqual(reversed);
  });

  test("an unknown outcome stops without effects and resumes once evidence resolves", async () => {
    for (const which of ["remove", "restart", "revoke"] as Withdrawal[]) {
      for (const resolve of ["done", "not-done"] as ClaimOutcome[]) {
        const db = await crashAfter("installed");
        expect(await rollbackRestart(plan, executionID, crashing(db, worker(db), ["claim", which, "after"])))
          .toMatchObject(blocked);
        db.hook = () => {};
        const acts = [...db.acts];
        const prior = structuredClone(db.row);
        setOutcome(db, which, "unknown");
        expect(await resume(db)).toMatchObject({ ...blocked, code: "ROLLBACK_FAILED" });
        expect(db.acts).toEqual(acts);
        expect(db.row).toEqual(prior);
        setOutcome(db, which, resolve);
        expect(await resume(db)).toMatchObject({ status: "rolled-back", recovered: true });
        const expected = resolve === "not-done"
          ? [...reversed]
          : which === "remove"
            ? ["restart:rollback", "revoke"]
            : which === "restart"
              ? ["remove", "revoke"]
              : ["remove", "restart:rollback"];
        expect(db.acts).toEqual(expected);
        expect(db.row).toMatchObject({ version: 6, state: { phase: "recovered" } });
      }
    }
  });

  test("a claim reported done is never repeated; absence is re-established first", async () => {
    const db = await crashAfter("installed");
    expect(await rollbackRestart(plan, executionID, crashing(db, worker(db), ["effect", "remove", "before"])))
      .toMatchObject(blocked);
    db.hook = () => {};
    const ports = fenced(db, { ...memoryJournal(db), verifiedClaim: async () => "done" as ClaimOutcome });
    expect(await rollbackRestart(plan, executionID, ports))
      .toMatchObject({ ...blocked, code: "ROLLBACK_FAILED" });
    expect(db.acts).toEqual([]);
    expect(db.slot).toEqual(file);
    expect(db.row.state).toEqual({ phase: "reverting", proof: { phase: "installed", file }, claim: "remove" });
  });

  test("a resumed withdrawal is still fenced by activity, the lease and the window", async () => {
    const db = await crashAfter("installed");
    expect(await rollbackRestart(plan, executionID, crashing(db, worker(db), ["claim", "restart", "after"])))
      .toMatchObject(blocked);
    db.hook = () => {};
    const acts = [...db.acts];
    db.activity = busy;
    expect(await resume(db)).toMatchObject({ ...blocked, code: "ROLLBACK_BLOCKED_ACTIVITY" });
    db.activity = idle;
    db.held.lockRef = "other";
    expect(await resume(db)).toMatchObject({ ...blocked, code: "RECOVERY_NOT_READY" });
    db.held.lockRef = owner.lockRef;
    db.pendingRevert = false;
    expect(await resume(db)).toMatchObject({ ...blocked, code: "RECOVERY_NOT_READY" });
    db.pendingRevert = true;
    db.now = 21;
    expect(await resume(db)).toMatchObject({ ...blocked, code: "ROLLBACK_WINDOW_EXPIRED" });
    expect(db.acts).toEqual(acts);
    expect(db.row.state).toMatchObject({ phase: "reverting", claim: "restart" });
    db.now = 1;
    expect(await resume(db)).toMatchObject({ status: "rolled-back", recovered: true });
    expect(db.acts).toEqual(reversed);
  });
});

describe("last-await guards and windows", () => {
  for (const activity of [busy, { target: "unknown", otherActive: false }, { target: "idle", otherActive: true },
    { target: "idle", otherActive: "unknown" }, {}] as ActivitySnapshot[]) {
    test(`activity ${JSON.stringify(activity)} blocks even after worker waits`, async () => {
      for (const [event, expected] of [
        ["activity", []], ["committed:installing", []], ["read:installed", ["install"]],
        ["restart:install", ["install", "restart:install"]], ["load", beforeDispatch],
        ["committed:pending", beforeDispatch], ["read:pending", beforeDispatch],
        ["read:reverting", submitted], ["remove", [...submitted, "remove"]],
        ["restart:rollback", [...submitted, "remove", "restart:rollback"]],
      ] as const) {
        const db = new Store();
        db.hook = name => { if (name === event) db.activity = activity; };
        expect(await run(db)).toMatchObject(blocked);
        expect(db.effects).toEqual([...expected]);
      }
    });
  }

  test("lock or pending-revert drift during the final activity await fences dispatch and rollback", async () => {
    for (const phase of ["pending", "reverting"]) {
      for (const drift of ["lock", "pending"]) {
        const db = new Store();
        db.hook = event => {
          if (event === "activity" && db.row.state.phase === phase) {
            if (drift === "lock") db.held.lockRef = "other";
            else db.pendingRevert = false;
          }
        };
        expect(await run(db)).toMatchObject(blocked);
        expect(await rollback(db)).toMatchObject(blocked);
        expect(db.effects).toEqual(phase === "pending" ? beforeDispatch : submitted);
      }
    }
  });

  test("expired approval, task, rollback or nonfinite time fails closed after slow calls", async () => {
    for (const t of [9, 10, 21, NaN]) {
      for (const [event, expected] of [
        ["activity", []], ["committed:installing", []], ["install", ["install"]],
        ["restart:install", ["install", "restart:install"]], ["authorize", beforeDispatch],
        ["load", beforeDispatch], ["read:pending", beforeDispatch], ["resume", submitted], ["observe", submitted],
      ] as const) {
        const db = new Store();
        if (t === 10) db.row = { ...db.row, approval: { ...approval, expiresAtMs: 12 } };
        db.hook = name => { if (name === event) db.now = t; };
        const result = await run(db);
        expect(result).toMatchObject(blocked);
        expect(db.effects).toEqual([...expected]);
        if (event === "install") expect(result.recoveryInfo?.createdFile).toEqual(file);
        if (event === "authorize") expect(db.calls).not.toContain("load");
        if (event === "resume") {
          expect(db.calls).not.toContain("observe");
          expect(db.row.state.phase).toBe("pending");
          expect(result.recoveryInfo?.receipt).toEqual(receipt);
        }
        if (event === "resume" || event === "observe") expect(await rollback(db)).toMatchObject(blocked);
      }
    }
  });

  test("late failure and completion are both nonterminal for the worker", async () => {
    for (const kind of ["failed", "completed"] as const) {
      const db = new Store();
      const ports = worker(db);
      ports.resume.observeTask = async () => {
        db.now = approval.expiresAtMs;
        return signal(kind);
      };
      expect(await run(db, ports)).toMatchObject({ ...blocked, code: "APPROVAL_EXPIRED" });
      expect(db.row.state.phase).toBe("accepted");
      expect(await rollback(db)).toMatchObject(blocked);
      expect(db.effects).toEqual(submitted);
    }
  });

  test("rollback deadline is inclusive, separate withdrawal approval expiry is exclusive", async () => {
    const db = await crashAfter("installed");
    db.now = plan.recoveryDeadlineMs;
    expect(await rollback(db)).toMatchObject({ status: "rolled-back", recovered: true });
    const expired = await crashAfter("installed");
    expired.row = { ...expired.row, approval: { ...approval, rollback: { ...approval.rollback, expiresAtMs: 15 } } };
    expired.now = 15;
    expect(await rollback(expired)).toMatchObject({ ...blocked, code: "ROLLBACK_WINDOW_EXPIRED" });
    expect(expired.effects).toEqual(["install"]);
  });

  test("late removal, restart, trust, confirmation and final worker waits never report recovery", async () => {
    for (const t of [21, NaN]) {
      for (const [event, count] of [
        ["read:installed", 0], ["read:reverting", 0], ["remove", 1], ["restart:rollback", 2],
        ["revoke", 3], ["confirm", 3], ["committed:recovered", 3], ["read:recovered", 3],
      ] as const) {
        const db = await crashAfter("installed");
        db.hook = name => { if (name === event) db.now = t; };
        expect(await rollback(db)).toMatchObject({
          ...blocked, code: "ROLLBACK_WINDOW_EXPIRED", rolledBack: count > 0,
        });
        expect(db.effects).toEqual(["install", ...reversed.slice(0, count)]);
      }
    }
  });
});

function buildTarGz(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write(body.length.toString(8).padStart(11, "0"), 124, 12, "utf8");
    header.write("0", 156, 1, "utf8");
    header.write("ustar\0", 257, 6, "utf8");
    chunks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

async function runCli(args: string[]) {
  const script = path.join(import.meta.dir, "..", "scripts", "restart.ts");
  const proc = Bun.spawn([process.execPath, "run", script, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function previewArgs(packagePath: string): string[] {
  return [
    "--session",
    "ses_restart_secret_9999",
    "--app",
    "Synthetic App",
    "--bundle-id",
    "com.example.synthetic",
    "--cli",
    "/synthetic/bin/opencode",
    "--worktree",
    "/synthetic/worktree",
    "--package",
    packagePath,
    "--task",
    "small-task-ref",
    "--task-deadline",
    "2099-01-01T00:00:00.000Z",
    "--recovery-deadline",
    "2099-01-02T00:00:00.000Z",
  ];
}

describe("restart CLI: offline preview only", () => {
  test("preview reads the real package digest and prints a redacted manifest", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trophilot-restart-test-"));
    const packagePath = path.join(dir, "trophilot-0.0.0.tgz");
    const bytes = buildTarGz({
      "package/package.json": JSON.stringify({ name: "trophilot", version: "0.0.0" }),
      "package/dist/index.js": "export {};\n",
    });
    writeFileSync(packagePath, bytes);
    const { code, stdout, stderr } = await runCli(previewArgs(packagePath));
    expect(code).toBe(0);
    expect(stderr).toBe("");
    const manifest = JSON.parse(stdout) as Record<string, any>;
    expect(manifest["mode"]).toBe("preview");
    expect(manifest["live"]).toBe(false);
    expect(manifest["status"]).toBe("preview-only");
    expect(manifest["package"]["sha256"]).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(manifest["package"]["sizeBytes"]).toBe(bytes.length);
    expect(manifest["package"]["packageName"]).toBe("trophilot");
    expect(manifest["package"]["packageVersion"]).toBe("0.0.0");
    expect(manifest["package"]["tarEntryCount"]).toBe(2);
    expect(typeof manifest["planDigest"]).toBe("string");
    expect(manifest["approval"]["cliApprovalAccepted"]).toBe(false);
    expect(JSON.stringify(manifest["toVerify"])).toContain("recovery worker");
    expect(JSON.stringify(manifest["toVerify"])).toContain("authorization channel");
    // Redaction: the full session ID passed on the CLI is not echoed.
    expect(stdout).not.toContain("ses_restart_secret_9999");
    expect(manifest["target"]["sessionTail"]).toBe("9999");
  });

  test("preview of a non-tar package marks its contents unverified", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trophilot-restart-test-"));
    const packagePath = path.join(dir, "candidate.tgz");
    writeFileSync(packagePath, "not a tar archive");
    const { code, stdout } = await runCli(previewArgs(packagePath));
    expect(code).toBe(0);
    const manifest = JSON.parse(stdout) as Record<string, any>;
    expect(manifest["package"]["tarEntryCount"]).toBeNull();
    expect(JSON.stringify(manifest["toVerify"])).toContain("archive contents");
  });

  test("live mode is refused with exit 2 and never claims success", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trophilot-restart-test-"));
    const packagePath = path.join(dir, "candidate.tgz");
    writeFileSync(packagePath, "not a tar archive");
    const { code, stdout } = await runCli([...previewArgs(packagePath), "--live"]);
    expect(code).toBe(2);
    expect(stdout).toContain("NO_PROVABLE_LIVE_EXECUTOR");
    expect(stdout).not.toContain("succeeded");
  });

  test("the CLI accepts no forgeable approval flag", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trophilot-restart-test-"));
    const packagePath = path.join(dir, "candidate.tgz");
    writeFileSync(packagePath, "not a tar archive");
    const { code, stderr } = await runCli([...previewArgs(packagePath), "--approved", "yes"]);
    expect(code).toBe(1);
    expect(stderr).toContain("unknown flag");
  });

  test("missing explicit target arguments fail closed", async () => {
    const { code, stderr } = await runCli([]);
    expect(code).toBe(1);
    expect(stderr).toContain("missing required flags");
  });

  test("a recovery deadline not after the task deadline is rejected", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trophilot-restart-test-"));
    const packagePath = path.join(dir, "candidate.tgz");
    writeFileSync(packagePath, "not a tar archive");
    const args = previewArgs(packagePath);
    const idx = args.indexOf("--recovery-deadline");
    args[idx + 1] = "2099-01-01T00:00:00.000Z";
    const { code, stderr } = await runCli(args);
    expect(code).toBe(1);
    expect(stderr).toContain("recoveryDeadline-not-after-taskDeadline");
  });
});

describe("durable local worker store", () => {
  const identity = { workerRef: "worker-1", lockRef: "lock-1" };
  const recordRef = "record-1";
  const location = (dir: string) => path.join(dir, "journal.db");
  const dirOf = () => mkdtempSync(path.join(tmpdir(), "trophilot-restart-worker-"));

  function open(dir: string, world: World,
      extra: { journalID?: string; create?: boolean; owner?: { workerRef: string; lockRef: string } } = {}) {
    return openLocalWorkerStore({
      path: location(dir),
      evidence: evidence(world),
      owner: extra.owner ?? identity,
      ...(extra.journalID !== undefined ? { journalID: extra.journalID } : {}),
      ...(extra.create !== undefined ? { create: extra.create } : {}),
    });
  }

  const fresh = (dir: string, world: World) => open(dir, world, { create: true });

  async function sealed(dir: string, world: World, grant: ApprovalBinding = approval) {
    const store = fresh(dir, world);
    expect(store.acquire()).toBe(true);
    const ready = await store.provision({ plan, approval: grant, recordRef });
    expect(ready).toMatchObject({
      version: 0, state: { phase: "ready" }, owner: { ...identity, recordRef }, approval: grant,
    });
    return { store, ready: ready! };
  }

  async function reopen(dir: string, world: World, journalID: string) {
    const store = open(dir, world, { journalID });
    expect(store.acquire()).toBe(true);
    return { store, ports: fenced(world, store.journal) };
  }

  const row = async (store: LocalWorkerStore) => (await store.journal.read(executionID))!.record;

  async function installed(store: LocalWorkerStore, world: World, ready: JournalRecord) {
    expect(await store.journal.compareAndSet(ready, { phase: "installing" })).toBe(true);
    world.slot = { ...file };
    expect(await store.journal.compareAndSet(await row(store), { phase: "installed", file })).toBe(true);
    return row(store);
  }

  function reason(fn: () => unknown) {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(WorkerStoreError);
      return (error as WorkerStoreError).reason;
    }
    throw Error("expected a WorkerStoreError");
  }

  async function stdoutLine(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + timeoutMs;
    try {
      while (!text.includes("\n")) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw Error("child did not report its lease");
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(Error("child did not report its lease")), remaining)),
        ]);
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    return text.split("\n")[0]!;
  }

  test("a full run is durable, replay-proof and keeps its audit history", async () => {
    const dir = dirOf();
    const world = new World();
    const { store } = await sealed(dir, world);
    const journalID = store.journalID;
    expect(store.generation).toBe(1);
    const result = await runRestartOnce(plan, approval, fenced(world, store.journal),
      { pollIntervalMs: 1, maxPolls: 10 });
    expect(result).toMatchObject({
      status: "succeeded", recovered: true, rolledBack: true, executionID, planDigest,
    });
    expect(world.effects).toEqual([...submitted, ...reversed]);
    expect(await row(store)).toMatchObject({ version: 9, state: { phase: "recovered" } });
    const revisions = store.history(executionID);
    expect(revisions.map(r => r.version)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(revisions[4]!.evidence).toEqual(receipt);
    expect(revisions[7]!.evidence).toBe("absent");
    expect(revisions[8]!.evidence).toBe("restart-done");
    expect(revisions[9]!.evidence).toEqual(confirmation);
    store.close();

    const { store: again } = await reopen(dir, world, journalID);
    expect(again.generation).toBe(2);
    expect(await again.journal.read(executionID)).toMatchObject({
      record: { version: 9 }, held: owner, pendingRevert: false,
    });
    expect(await runRestartOnce(plan, approval, fenced(world, again.journal),
      { pollIntervalMs: 1, maxPolls: 10 })).toMatchObject({ ...blocked, code: "DUPLICATE_EXECUTION" });
    expect(await rollbackRestart(plan, executionID, fenced(world, again.journal))).toMatchObject(blocked);
    again.release();
    again.release();
    expect(again.acquire()).toBe(true);
    expect(again.generation).toBe(3);
    expect(again.acquire()).toBe(true);
    expect(again.generation).toBe(3);
    again.close();
  });

  test("the lease excludes other instances and foreign identities", async () => {
    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world);
    const other = open(dir, new World());
    expect(other.acquire()).toBe(false);
    expect(other.held).toBe(false);
    expect(other.generation).toBeNull();
    const snapshot = await other.journal.read(executionID);
    expect(snapshot!.record).toMatchObject({ version: 0, state: { phase: "ready" } });
    expect(snapshot!.held).toEqual({ workerRef: "unheld", lockRef: "unheld", recordRef: "unheld" });
    expect(snapshot!.pendingRevert).toBe(true);
    expect(other.journal.isCurrent(ready)).toBe(false);
    expect(await other.journal.compareAndSet(ready, { phase: "installing" })).toBe(false);
    const foreign = {
      ...approval, executionID: "exec-other",
      rollback: { ...approval.rollback, executionID: "exec-other" },
    };
    expect(await other.provision({ plan, approval: foreign, recordRef: "record-2" })).toBeNull();
    expect(await other.reconcile(executionID)).toEqual({ kind: "refused", reason: "not-held" });
    expect(await other.journal.verifiedClaim?.(ready)).toBe("unknown");
    store.close();

    const stranger = open(dir, new World(), {
      owner: { workerRef: "worker-2", lockRef: "lock-2" },
    });
    expect(stranger.acquire()).toBe(true);
    const seen = await stranger.journal.read(executionID);
    expect(seen!.held).toEqual({ workerRef: "unheld", lockRef: "unheld", recordRef: "unheld" });
    expect(await stranger.journal.compareAndSet(ready, { phase: "installing" })).toBe(false);
    expect(await stranger.reconcile(executionID)).toEqual({ kind: "refused", reason: "not-held" });
    stranger.close();

    expect(other.acquire()).toBe(true);
    expect(await other.reconcile(executionID)).toMatchObject({
      kind: "settled", record: { version: 0, state: { phase: "ready" } },
    });
    other.close();
  });

  test("provision seals plan and grants, requires an absent baseline and never recreates", async () => {
    const dir = dirOf();
    const world = new World();
    world.slot = { ...file };
    const store = fresh(dir, world);
    expect(store.acquire()).toBe(true);
    expect(await store.provision({ plan, approval, recordRef })).toBeNull();
    expect(await store.journal.read(executionID)).toBeNull();
    world.slot = null;
    world.now = 9;
    expect(await store.provision({ plan, approval, recordRef })).toBeNull();
    world.now = 21;
    expect(await store.provision({ plan, approval, recordRef })).toBeNull();
    world.now = NaN;
    expect(await store.provision({ plan, approval, recordRef })).toBeNull();
    world.now = 8;
    const ready = await store.provision({ plan, approval, recordRef });
    expect(ready).toMatchObject({
      version: 0, state: { phase: "ready" }, owner: { ...identity, recordRef }, approval,
    });
    expect(await store.provision({ plan, approval, recordRef: "record-2" })).toBeNull();
    const foreign = {
      ...approval, executionID: "exec-other",
      rollback: { ...approval.rollback, executionID: "exec-other" },
    };
    expect(await store.provision({ plan, approval: foreign, recordRef })).toBeNull();
    store.close();

    for (const input of [
      { plan: { ...plan, sessionID: "" } as ExecutionPlan, approval, recordRef },
      { plan, approval: { ...approval, planDigest: "e".repeat(64) }, recordRef },
      { plan, approval, recordRef: "" },
      { plan, approval, recordRef: "unheld" },
    ]) {
      const invalidDir = dirOf();
      const invalidStore = fresh(invalidDir, new World());
      expect(invalidStore.acquire()).toBe(true);
      await expect(invalidStore.provision(input))
        .rejects.toMatchObject({ name: "WorkerStoreError", reason: "invalid-input" });
      invalidStore.close();
    }
  });

  test("provision revalidates every window at commit time, not before the evidence await", async () => {
    async function advancingProvision(advanceTo: number, grant: ApprovalBinding = approval) {
      const dir = dirOf();
      const world = new World();
      const advancing: WorkerEvidence = {
        ...evidence(world),
        async inspectTarget() {
          world.now = advanceTo;
          return { kind: "absent", nonLink: true, path: file.createdPath };
        },
      };
      const store = openLocalWorkerStore({
        path: location(dir), evidence: advancing, owner: identity, create: true,
      });
      expect(store.acquire()).toBe(true);
      const ready = await store.provision({ plan, approval: grant, recordRef });
      return { store, ready };
    }

    // Inside every window at commit time: sealed, and the audit row carries
    // the commit-time clock (8), not the pre-await clock (1).
    const early = await advancingProvision(8);
    expect(early.ready).toMatchObject({ version: 0, state: { phase: "ready" } });
    expect(early.store.history(executionID)).toMatchObject([{ version: 0, atMs: 8 }]);
    early.store.close();

    // Deploy expiry is exclusive, recovery/rollback expiry are long past:
    // nothing is sealed, the execution ID is not consumed, no history exists.
    for (const t of [9, 25]) {
      const expired = await advancingProvision(t);
      expect(expired.ready).toBeNull();
      expect(await expired.store.journal.read(executionID)).toBeNull();
      expect(expired.store.history(executionID)).toEqual([]);
      expired.store.close();
    }

    // Recovery deadline is inclusive at commit time; one past it refuses.
    const lateGrant = {
      ...approval, expiresAtMs: 30, rollback: { ...approval.rollback, expiresAtMs: 31 },
    };
    const atDeadline = await advancingProvision(20, lateGrant);
    expect(atDeadline.ready).toMatchObject({ version: 0, state: { phase: "ready" } });
    expect(atDeadline.store.history(executionID)).toMatchObject([{ version: 0, atMs: 20 }]);
    atDeadline.store.close();
    const pastDeadline = await advancingProvision(21, lateGrant);
    expect(pastDeadline.ready).toBeNull();
    expect(await pastDeadline.store.journal.read(executionID)).toBeNull();
    expect(pastDeadline.store.history(executionID)).toEqual([]);
    pastDeadline.store.close();
  });

  test("opening refuses identity, existence and input faults fail-closed", () => {
    const dir = dirOf();
    const world = new World();
    const store = fresh(dir, world);
    const journalID = store.journalID;
    store.close();
    expect(reason(() => open(dir, world, { journalID: "0".repeat(32) }))).toBe("journal-identity");
    open(dir, world).close();
    expect(reason(() => open(dirOf(), world))).toBe("journal-missing");
    expect(reason(() => open(dir, world, { create: true }))).toBe("journal-exists");
    expect(reason(() => open(dirOf(), world, { create: true, journalID: "a".repeat(32) })))
      .toBe("invalid-input");
    expect(reason(() => openLocalWorkerStore({
      path: "relative.db", evidence: evidence(world), owner: identity,
    }))).toBe("invalid-input");
    expect(reason(() => openLocalWorkerStore({
      path: location(dir), evidence: evidence(world),
      owner: { workerRef: "unheld", lockRef: "lock-1" },
    }))).toBe("invalid-input");
    const garbageDir = dirOf();
    writeFileSync(location(garbageDir), "garbage");
    expect(reason(() => open(garbageDir, world))).toBe("journal-corrupt");
  });

  test("compare-and-set admits only the one evidence-backed successor", async () => {
    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world);
    const cas = (expected: JournalRecord, next: JournalState) =>
      store.journal.compareAndSet(expected, next);
    expect(await cas(ready, { phase: "installed", file })).toBe(false);
    expect(await cas(ready, { phase: "pending", file, attempt: id })).toBe(false);
    expect(await cas(ready, { phase: "reverting", proof: { phase: "installed", file }, claim: "remove" }))
      .toBe(false);
    expect(await cas({ ...ready, version: 1 }, { phase: "installing" })).toBe(false);
    expect(await cas({ ...ready, owner: { ...owner, workerRef: "worker-2" } }, { phase: "installing" }))
      .toBe(false);
    expect(await cas({ ...ready, approval: { ...approval, approvalRef: "other" } }, { phase: "installing" }))
      .toBe(false);
    expect(await cas({ ...ready, extra: 1 } as unknown as JournalRecord, { phase: "installing" })).toBe(false);
    expect(await cas(null as unknown as JournalRecord, { phase: "installing" })).toBe(false);

    expect(await cas(ready, { phase: "installing" })).toBe(true);
    let current = await row(store);
    expect(await cas(current, { phase: "installed", file })).toBe(false);
    world.slot = { ...file, fileID: "foreign" };
    expect(await cas(current, { phase: "installed", file })).toBe(false);
    world.slot = { ...file };
    expect(await cas(current, { phase: "installed", file: { ...file, fileID: "foreign" } })).toBe(false);
    expect(await cas(current, { phase: "installed", file })).toBe(true);
    current = await row(store);

    expect(await cas(current, {
      phase: "pending", file, attempt: { ...id, attemptID: `${operationID}:9` },
    })).toBe(false);
    expect(await cas(current, {
      phase: "pending", file: { ...file, fileID: "foreign" }, attempt: id,
    })).toBe(false);
    expect(await cas(current, { phase: "pending", file, attempt: id })).toBe(true);
    current = await row(store);

    expect(await cas(current, { phase: "accepted", file, receipt })).toBe(false);
    world.delivered = { ...receipt, attempt: { ...id, attemptID: `${operationID}:9` } };
    expect(await cas(current, { phase: "accepted", file, receipt })).toBe(false);
    world.delivered = structuredClone(receipt);
    expect(await cas(current, { phase: "accepted", file, receipt: { ...receipt, resumeRef: "other" } }))
      .toBe(false);
    expect(await cas(current, { phase: "accepted", file, receipt })).toBe(true);
    current = await row(store);

    expect(await cas(current, {
      phase: "observed", file, receipt, observation: signal("running", 4),
    })).toBe(false);
    world.observed = signal("running", 3);
    expect(await cas(current, {
      phase: "observed", file, receipt, observation: world.observed,
    })).toBe(false);
    world.observed = { ...signal("running", 4), resumeRef: "other" };
    expect(await cas(current, {
      phase: "observed", file, receipt, observation: world.observed,
    })).toBe(false);
    world.observed = { ...signal("running", 4), attempt: { ...id, attemptID: `${operationID}:9` } };
    expect(await cas(current, {
      phase: "observed", file, receipt, observation: world.observed,
    })).toBe(false);
    world.observed = signal("running", 4);
    expect(await cas(current, {
      phase: "observed", file, receipt, observation: world.observed,
    })).toBe(true);
    current = await row(store);

    expect(await cas(current, {
      phase: "reverting",
      proof: { phase: "observed", file, receipt, observation: signal("running", 4) },
      claim: "remove",
    })).toBe(false);
    world.observed = signal("completed", 5);
    expect(await cas(current, {
      phase: "observed", file, receipt, observation: world.observed,
    })).toBe(true);
    current = await row(store);
    expect(await cas(current, {
      phase: "observed", file, receipt, observation: signal("completed", 6),
    })).toBe(false);
    expect(await cas(current, {
      phase: "reverting",
      proof: { phase: "observed", file, receipt, observation: signal("completed", 5) },
      claim: "remove",
    })).toBe(true);
    current = await row(store);

    expect(await cas(current, {
      phase: "reverting", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) }, claim: "restart",
    })).toBe(false);
    world.slot = null;
    expect(await cas(current, {
      phase: "reverting", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) }, claim: "restart",
    })).toBe(true);
    current = await row(store);
    expect(await cas(current, {
      phase: "reverting", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) }, claim: "revoke",
    })).toBe(false);
    world.restarted = "done";
    expect(await cas(current, {
      phase: "reverting", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) }, claim: "revoke",
    })).toBe(true);
    current = await row(store);
    expect(await cas(current, { phase: "recovered", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) } })).toBe(false);
    world.revoked = "done";
    expect(await cas(current, { phase: "recovered", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) } })).toBe(false);
    world.confirmed = true;
    world.slot = { ...file };
    expect(await cas(current, { phase: "recovered", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) } })).toBe(false);
    world.slot = null;
    expect(await cas(current, { phase: "recovered", proof: { phase: "observed", file, receipt, observation: signal("completed", 5) } })).toBe(true);
    current = await row(store);
    expect(current).toMatchObject({ version: 10, state: { phase: "recovered" } });
    expect(await cas(current, { phase: "installing" })).toBe(false);
    expect((await store.journal.read(executionID))!.pendingRevert).toBe(false);
    store.close();
  });

  test("authority is judged at the trusted clock on every transition", async () => {
    for (const t of [1, 9, 10, 20, 21, NaN]) {
      const dir = dirOf();
      const world = new World();
      const { store, ready } = await sealed(dir, world);
      world.now = t;
      expect(await store.journal.compareAndSet(ready, { phase: "installing" })).toBe(t === 1);
      store.close();

      const evidenceDir = dirOf();
      const evidenceWorld = new World();
      const sealedEvidence = await sealed(evidenceDir, evidenceWorld);
      expect(await sealedEvidence.store.journal.compareAndSet(sealedEvidence.ready,
        { phase: "installing" })).toBe(true);
      evidenceWorld.slot = { ...file };
      evidenceWorld.now = t;
      expect(await sealedEvidence.store.journal.compareAndSet(await row(sealedEvidence.store),
        { phase: "installed", file })).toBe([1, 9, 10, 20].includes(t));
      sealedEvidence.store.close();
    }

    const grant = { ...approval, rollback: { ...approval.rollback, expiresAtMs: 5 } };
    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world, grant);
    expect(await store.journal.compareAndSet(ready, { phase: "installing" })).toBe(true);
    world.slot = { ...file };
    world.now = 4;
    expect(await store.journal.compareAndSet(await row(store), { phase: "installed", file })).toBe(true);
    world.now = 5;
    expect(await store.journal.compareAndSet(await row(store), { phase: "pending", file, attempt: id }))
      .toBe(false);
    expect(await store.reconcile(executionID)).toEqual({ kind: "refused", reason: "window-closed" });
    store.close();

    const lateWorld = new World();
    lateWorld.now = 5;
    const late = open(dirOf(), lateWorld, { create: true });
    expect(late.acquire()).toBe(true);
    expect(await late.provision({ plan, approval: grant, recordRef })).toBeNull();
    late.close();
  });

  test("silent row edits are corrupt and a forged generation fences the instance", async () => {
    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world);
    expect(await store.journal.compareAndSet(ready, { phase: "installing" })).toBe(true);
    const current = await row(store);
    const raw = new Database(location(dir), { create: false, readwrite: true });
    raw.prepare("UPDATE records SET version = 99 WHERE execution_id = ?").run(executionID);
    raw.close();
    await expect(store.journal.read(executionID))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "journal-corrupt" });
    await expect(store.journal.compareAndSet(current, { phase: "installed", file }))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "journal-corrupt" });
    await expect(store.reconcile(executionID))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "journal-corrupt" });
    expect(store.journal.isCurrent(current)).toBe(false);
    store.close();

    const fencedDir = dirOf();
    const fencedWorld = new World();
    const { store: fencedStore, ready: fencedReady } = await sealed(fencedDir, fencedWorld);
    const forged = new Database(location(fencedDir), { create: false, readwrite: true });
    forged.prepare("UPDATE meta SET value = '999' WHERE key = 'generation'").run();
    forged.close();
    expect(fencedStore.held).toBe(false);
    const seen = await fencedStore.journal.read(executionID);
    expect(seen!.held).toEqual({ workerRef: "unheld", lockRef: "unheld", recordRef: "unheld" });
    expect(await fencedStore.journal.compareAndSet(fencedReady, { phase: "installing" })).toBe(false);
    expect(await fencedStore.reconcile(executionID)).toEqual({ kind: "refused", reason: "not-held" });
    const foreign = {
      ...approval, executionID: "exec-other",
      rollback: { ...approval.rollback, executionID: "exec-other" },
    };
    expect(await fencedStore.provision({ plan, approval: foreign, recordRef: "record-2" })).toBeNull();
    expect(fencedStore.acquire()).toBe(false);
    fencedStore.close();
  });

  test("a closed store refuses everything", async () => {
    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world);
    store.close();
    store.close();
    expect(reason(() => store.acquire())).toBe("closed");
    expect(reason(() => store.history(executionID))).toBe("closed");
    await expect(store.journal.read(executionID))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "closed" });
    await expect(store.journal.compareAndSet(ready, { phase: "installing" }))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "closed" });
    await expect(store.journal.verifiedClaim?.(ready))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "closed" });
    await expect(store.provision({ plan, approval, recordRef: "record-2" }))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "closed" });
    await expect(store.reconcile(executionID))
      .rejects.toMatchObject({ name: "WorkerStoreError", reason: "closed" });
    expect(store.journal.isCurrent(ready)).toBe(false);
    expect(store.held).toBe(false);
    expect(await rollbackRestart(plan, executionID, fenced(world, store.journal)))
      .toMatchObject({ ...blocked, code: "PORT_UNAVAILABLE" });
  });

  test("reconciliation advances only on independent evidence and never resends", async () => {
    for (const late of [false, true]) {
      const dir = dirOf();
      const world = new World();
      const { store, ready } = await sealed(dir, world);
      expect(await store.journal.compareAndSet(ready, { phase: "installing" })).toBe(true);
      world.slot = { ...file };
      if (late) world.now = 12;
      expect(await store.reconcile(executionID)).toMatchObject({
        kind: "advanced", record: { version: 2, state: { phase: "installed", file } },
      });
      expect(await rollbackRestart(plan, executionID, fenced(world, store.journal)))
        .toMatchObject({ status: "rolled-back", recovered: true });
      expect(world.acts).toEqual(reversed);
      store.close();
    }

    const stuckDir = dirOf();
    const stuckWorld = new World();
    const stuck = await sealed(stuckDir, stuckWorld);
    expect(await stuck.store.journal.compareAndSet(stuck.ready, { phase: "installing" })).toBe(true);
    expect(await stuck.store.reconcile(executionID)).toMatchObject({
      kind: "waiting", reason: "install-unverified", record: { version: 1 },
    });
    expect(await runRestartOnce(plan, approval, fenced(stuckWorld, stuck.store.journal),
      { pollIntervalMs: 1, maxPolls: 10 })).toMatchObject({ ...blocked, code: "DUPLICATE_EXECUTION" });
    expect(await rollbackRestart(plan, executionID, fenced(stuckWorld, stuck.store.journal)))
      .toMatchObject(blocked);
    stuckWorld.slot = { ...file, contentDigest: "e".repeat(64) };
    expect(await stuck.store.reconcile(executionID)).toMatchObject({
      kind: "waiting", reason: "install-unverified",
    });
    stuck.store.close();

    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world);
    await installed(store, world, ready);
    expect(await store.journal.compareAndSet(await row(store),
      { phase: "pending", file, attempt: id })).toBe(true);
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "waiting", reason: "delivery-unconfirmed",
    });
    world.delivered = { ...receipt, attempt: { ...id, attemptID: `${operationID}:9` } };
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "waiting", reason: "delivery-unconfirmed",
    });
    world.delivered = structuredClone(receipt);
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "advanced", record: { version: 4, state: { phase: "accepted" } },
    });
    world.observed = signal("running", 3);
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "waiting", reason: "observation-unavailable",
    });
    world.observed = signal("running", 4);
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "advanced", record: { version: 5, state: { phase: "observed" } },
    });
    world.observed = signal("completed", 5);
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "advanced", record: { version: 6, state: { phase: "observed" } },
    });
    expect(await store.reconcile(executionID)).toMatchObject({
      kind: "settled", record: { version: 6 },
    });
    expect(await store.reconcile("exec-missing")).toEqual({ kind: "refused", reason: "missing" });
    store.release();
    expect(await store.reconcile(executionID)).toEqual({ kind: "refused", reason: "not-held" });
    expect(store.acquire()).toBe(true);
    world.now = 21;
    expect(await store.reconcile(executionID)).toEqual({ kind: "refused", reason: "window-closed" });
    world.now = 1;
    expect(await rollbackRestart(plan, executionID, fenced(world, store.journal)))
      .toMatchObject({ status: "rolled-back", recovered: true });
    expect(world.acts).toEqual(reversed);
    store.close();
  });

  test("an interrupted withdrawal resumes from evidence across a reopen", async () => {
    for (const which of ["remove", "restart", "revoke"] as Withdrawal[]) {
      for (const outcome of ["done", "not-done", "unknown"] as ClaimOutcome[]) {
        const dir = dirOf();
        const world = new World();
        const { store, ready } = await sealed(dir, world);
        await installed(store, world, ready);
        const first = await rollbackRestart(plan, executionID,
          crashing(world, fenced(world, store.journal), ["claim", which, "after"]));
        expect(first).toMatchObject(blocked);
        const crashed = await row(store);
        expect(crashed.state).toEqual({
          phase: "reverting", proof: { phase: "installed", file }, claim: which,
        });
        const soFar = which === "remove" ? [] : which === "restart" ? ["remove"] : ["remove", "restart:rollback"];
        expect(world.acts).toEqual(soFar);
        expect(await store.reconcile(executionID)).toMatchObject({
          kind: "claim", claim: which, outcome: "not-done",
        });
        const generation = store.generation;
        const journalID = store.journalID;
        setOutcome(world, which, "unknown");
        store.close();

        const { store: again } = await reopen(dir, world, journalID);
        expect(again.generation!).toBeGreaterThan(generation!);
        if (outcome === "unknown") {
          expect(await rollbackRestart(plan, executionID, fenced(world, again.journal)))
            .toMatchObject({ ...blocked, code: "ROLLBACK_FAILED" });
          expect(world.acts).toEqual(soFar);
          expect(await row(again)).toEqual(crashed);
          setOutcome(world, which, "done");
        } else {
          setOutcome(world, which, outcome);
        }
        expect(await rollbackRestart(plan, executionID, fenced(world, again.journal)))
          .toMatchObject({ status: "rolled-back", recovered: true });
        const expected = outcome === "not-done"
          ? [...reversed]
          : which === "remove"
            ? ["restart:rollback", "revoke"]
            : which === "restart"
              ? ["remove", "revoke"]
              : ["remove", "restart:rollback"];
        expect(world.acts).toEqual(expected);
        expect(await row(again)).toMatchObject({ version: 6, state: { phase: "recovered" } });
        again.close();
      }
    }

    const dir = dirOf();
    const world = new World();
    const { store, ready } = await sealed(dir, world);
    await installed(store, world, ready);
    expect(await rollbackRestart(plan, executionID,
      crashing(world, fenced(world, store.journal), ["recovered", null, "after"]))).toMatchObject(blocked);
    expect(await row(store)).toMatchObject({ version: 6, state: { phase: "recovered" } });
    expect(world.acts).toEqual(reversed);
    const journalID = store.journalID;
    store.close();
    const { store: again, ports } = await reopen(dir, world, journalID);
    expect(await rollbackRestart(plan, executionID, ports))
      .toMatchObject({ ...blocked, code: "ROLLBACK_FAILED" });
    expect(world.acts).toEqual(reversed);
    expect(await row(again)).toMatchObject({ version: 6, state: { phase: "recovered" } });
    again.close();
  });

  test("a killed worker's lease is taken over at the next generation", async () => {
    const dir = dirOf();
    const world = new World();
    const creator = fresh(dir, world);
    const journalID = creator.journalID;
    creator.close();
    const script = path.join(dir, "worker.ts");
    const core = path.join(import.meta.dir, "..", "scripts", "restart-core.ts");
    writeFileSync(script, [
      `import { openLocalWorkerStore } from ${JSON.stringify(core)};`,
      "const evidence = {",
      "  async inspectTarget() { return { kind: \"absent\", path: \"/synthetic/worktree/opencode.json\", nonLink: true }; },",
      "  async inspectCreated() { return { kind: \"missing\" }; },",
      "  async delivery() { return null; },",
      "  async observation() { return null; },",
      "  async claim() { return \"unknown\"; },",
      "  async baseline() { return null; },",
      "  now: () => 1,",
      "};",
      "const store = openLocalWorkerStore({ path: process.argv[2]!, journalID: process.argv[3]!,",
      "  evidence, owner: { workerRef: \"worker-1\", lockRef: \"lock-1\" } });",
      "if (!store.acquire()) { console.log(\"REFUSED\"); process.exit(3); }",
      "const ready = await store.provision({ plan: JSON.parse(process.argv[4]!),",
      "  approval: JSON.parse(process.argv[5]!), recordRef: \"record-1\" });",
      "const ok = ready !== null && await store.journal.compareAndSet(ready, { phase: \"installing\" });",
      "if (!ok) { console.log(\"FAILED\"); process.exit(4); }",
      "console.log(\"HELD \" + store.generation);",
      "await Bun.stdin.text();",
      "",
    ].join("\n"));
    const child = Bun.spawn([process.execPath, "run", script, location(dir), journalID,
      JSON.stringify(plan), JSON.stringify(approval)],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    let parent: LocalWorkerStore | undefined;
    try {
      const line = await stdoutLine(child.stdout, 15000);
      const match = /^HELD (\d+)$/.exec(line.trim());
      expect(match).not.toBeNull();
      const generation = Number(match![1]);
      parent = open(dir, world, { journalID });
      expect(parent.acquire()).toBe(false);
      const snapshot = await parent.journal.read(executionID);
      expect(snapshot).toMatchObject({
        record: { version: 1, state: { phase: "installing" } },
        held: { workerRef: "unheld", lockRef: "unheld", recordRef: "unheld" },
      });
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(parent.acquire()).toBe(true);
      expect(parent.generation).toBe(generation + 1);
      expect(await parent.reconcile(executionID)).toMatchObject({
        kind: "waiting", reason: "install-unverified",
      });
      world.slot = { ...file };
      expect(await parent.journal.compareAndSet(snapshot!.record, { phase: "installed", file })).toBe(true);
      expect(await rollbackRestart(plan, executionID, fenced(world, parent.journal)))
        .toMatchObject({ status: "rolled-back", recovered: true });
      expect(world.acts).toEqual(reversed);
    } finally {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
      await child.exited.catch(() => undefined);
      parent?.close();
    }
  });

  test("the journal and lock files are private", async () => {
    const dir = dirOf();
    const world = new World();
    const { store } = await sealed(dir, world);
    expect(existsSync(location(dir) + ".lock")).toBe(true);
    expect(statSync(location(dir)).mode & 0o777).toBe(0o600);
    expect(statSync(location(dir) + ".lock").mode & 0o777).toBe(0o600);
    store.close();
  });
});
