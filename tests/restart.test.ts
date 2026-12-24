import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import {
  computePlanDigest,
  rollbackRestart,
  runRestartOnce,
  validatePlan,
  type ActivitySnapshot,
  type ApprovalBinding,
  type Attempt,
  type Confirmation,
  type CreatedFile,
  type ExecutionPlan,
  type JournalRecord,
  type JournalState,
  type RestartPorts,
  type ResumeReceipt,
  type TaskObservation,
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
class Store {
  row: JournalRecord = structuredClone({ version: 0, owner, approval, state: { phase: "ready" } });
  held = { ...owner };
  pendingRevert = true;
  slot: CreatedFile | null = null;
  delivered: ResumeReceipt | null = null;
  observed: TaskObservation | null = null;
  confirmed = false;
  activity: ActivitySnapshot = idle;
  now = 1;
  calls: string[] = [];
  effects: string[] = [];
  hook: (event: string) => void = () => {};

  event(name: string) {
    this.calls.push(name);
    this.hook(name);
  }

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
          : { phase: "reverting", proof: s };
        break;
      case "pending":
        if (!this.delivered || !same(this.delivered, receipt)) return false;
        successor = { phase: "accepted", file, receipt: this.delivered };
        break;
      case "accepted":
      case "observed":
        if (s.phase === "observed" && s.observation.kind !== "running") {
          successor = { phase: "reverting", proof: s };
          break;
        }
        if (!this.observed || !same(this.observed, signal(this.observed.kind, version))) return false;
        successor = { phase: "observed", file, receipt, observation: this.observed };
        break;
      case "reverting":
        if (!this.confirmed || this.slot !== null) return false;
        successor = { phase: "recovered", proof: s.proof };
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

function worker(db: Store): RestartPorts {
  const effect = (name: string, scope: { plan: ExecutionPlan; record: JournalRecord }) => {
    db.effects.push(name);
    if (!same(scope.plan, plan) || !db.current(scope.record) || !same(db.activity, idle) ||
        !Object.isFrozen(scope.plan) || !Object.isFrozen(scope.plan.effects)) throw Error("unsafe effect");
    db.event(name);
  };
  return {
    clock: {
      nowMs: () => db.now,
      sleepMs: async ms => { db.now += ms; db.event("sleep"); },
    },
    activity: { check: async () => { db.event("activity"); return db.activity; } },
    journal: {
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
    },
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
        return { kind: "removed" };
      },
    },
    restart: {
      async restartTarget(scope, phase) {
        effect(`restart:${phase}`, scope);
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
        if (db.row.state.phase !== "pending" || !same(attempt, id) || db.delivered) throw Error("dispatch");
        db.delivered = structuredClone(receipt);
        return structuredClone(db.delivered);
      },
      async observeTask() {
        db.event("observe");
        db.observed = signal("completed", db.row.version);
        return structuredClone(db.observed);
      },
    },
    trust: {
      async revokeAndConfirm(scope) {
        effect("revoke", scope);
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
    expect(db.row).toMatchObject({ version: 9, state: { phase: "recovered" } });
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
