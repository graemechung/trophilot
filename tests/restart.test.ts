import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import {
  computePlanDigest,
  createInMemoryExecutionLedger,
  rollbackRestart,
  runRestartOnce,
  type ApprovalBinding,
  type RecoveryInfo,
  type RestartPlan,
  type RestartPorts,
} from "../scripts/restart-core";

/**
 * Synthetic injected ports only. Nothing here touches a real host,
 * desktop, service, configuration, credential, background job or live
 * session; every "effect" is a recorded fake call and the fake clock
 * only advances virtual time.
 */

const NOW = 1_700_000_000_000;
const PACKAGE_DIGEST = "a".repeat(64);
const INSTALLED_DIGEST = "b".repeat(64);
const CREATED_PATH = "/synthetic/worktree/.opencode/plugins/trophilot.json";

function makePlan(overrides: Partial<RestartPlan> = {}): RestartPlan {
  return {
    sessionID: "ses_restart_test",
    appName: "Synthetic App",
    appBundleID: "com.example.synthetic",
    cliRef: "/synthetic/bin/opencode",
    worktree: "/synthetic/worktree",
    packageDigest: PACKAGE_DIGEST,
    packageName: "trophilot",
    packageVersion: "0.0.0",
    taskRef: "small-task-ref",
    authorizationChannelRef: "synthetic-manual-channel",
    taskDeadlineMs: NOW + 60_000,
    recoveryDeadlineMs: NOW + 300_000,
    ...overrides,
  };
}

function makeApproval(
  plan: RestartPlan,
  overrides: Partial<ApprovalBinding> = {},
): ApprovalBinding {
  return {
    executionID: "exec-restart-1",
    planDigest: computePlanDigest(plan),
    expiresAtMs: NOW + 30_000,
    ...overrides,
  };
}

function makeRecoveryInfo(
  plan: RestartPlan,
  overrides: Partial<RecoveryInfo> = {},
): RecoveryInfo {
  return {
    executionID: "exec-restart-1",
    planDigest: computePlanDigest(plan),
    sessionID: plan.sessionID,
    worktree: plan.worktree,
    createdPath: CREATED_PATH,
    installedDigest: INSTALLED_DIGEST,
    workerRef: "worker-1",
    lockRef: "lock-1",
    recordRef: "record-1",
    recoveryDeadlineMs: plan.recoveryDeadlineMs,
    stage: "restart",
    ...overrides,
  };
}

type Behavior = {
  activity?: (callIndex: number) => unknown;
  readiness?: unknown;
  inspect?: unknown;
  install?: unknown;
  digest?: unknown;
  remove?: unknown;
  restart?: (input: { phase: "install" | "rollback" }, callIndex: number) => unknown;
  auth?: unknown;
  load?: unknown;
  resume?: unknown;
  observe?: (callIndex: number) => unknown;
  trust?: unknown;
  onRestart?: () => void;
};

function makePorts(behavior: Behavior = {}) {
  const calls: string[] = [];
  const state = { now: NOW, activityCalls: 0, observeCalls: 0, restartCalls: 0 };
  const ledger = createInMemoryExecutionLedger();

  const resolve = async (value: unknown): Promise<never> => value as never;

  const ports = {
    clock: {
      nowMs: () => state.now,
      sleepMs: async (ms: number) => {
        state.now += ms;
        calls.push(`sleep:${ms}`);
      },
    },
    activity: {
      check: async () => {
        calls.push("activity");
        state.activityCalls++;
        const value = behavior.activity
          ? behavior.activity(state.activityCalls)
          : { target: "idle", otherActive: false };
        return resolve(value);
      },
    },
    recovery: {
      ensureReady: async () => {
        calls.push("recovery");
        return resolve(
          behavior.readiness ?? {
            kind: "ready",
            workerRef: "worker-1",
            lockRef: "lock-1",
            recordRef: "record-1",
          },
        );
      },
    },
    files: {
      inspectTarget: async () => {
        calls.push("inspect");
        return resolve(behavior.inspect ?? { kind: "absent" });
      },
      install: async () => {
        calls.push("install");
        const value =
          behavior.install !== undefined
            ? typeof behavior.install === "function"
              ? (behavior.install as () => unknown)()
              : behavior.install
            : { kind: "created", createdPath: CREATED_PATH, contentDigest: INSTALLED_DIGEST };
        return resolve(value);
      },
      readCreatedDigest: async () => {
        calls.push("digest");
        return resolve(behavior.digest ?? { kind: "ok", digest: INSTALLED_DIGEST });
      },
      removeCreated: async () => {
        calls.push("remove");
        return resolve(behavior.remove ?? { kind: "removed" });
      },
    },
    restart: {
      restartTarget: async (input: { phase: "install" | "rollback" }) => {
        calls.push(`restart:${input.phase}`);
        state.restartCalls++;
        behavior.onRestart?.();
        const value = behavior.restart
          ? behavior.restart(input, state.restartCalls)
          : { kind: "ok" };
        return resolve(value);
      },
    },
    desktop: {
      awaitAuthorization: async () => {
        calls.push("auth");
        return resolve(behavior.auth ?? { kind: "approved" });
      },
    },
    plugin: {
      verifyLoaded: async () => {
        calls.push("load");
        return resolve(behavior.load ?? { kind: "loaded", packageDigest: PACKAGE_DIGEST });
      },
    },
    resume: {
      resumeOnce: async () => {
        calls.push("resume");
        return resolve(behavior.resume ?? { kind: "accepted", resumeRef: "resume-1" });
      },
      observeTask: async () => {
        calls.push("observe");
        state.observeCalls++;
        const value = behavior.observe
          ? behavior.observe(state.observeCalls)
          : { kind: "completed" };
        return resolve(value);
      },
    },
    trust: {
      revokeAndConfirm: async () => {
        calls.push("trust");
        return resolve(behavior.trust ?? { kind: "revoked-confirmed" });
      },
    },
    ledger,
  } as unknown as RestartPorts;

  const count = (name: string) =>
    calls.filter((call) => call === name || call.startsWith(`${name}:`)).length;

  return { ports, calls, state, ledger, count };
}

async function runOk(behavior: Behavior = {}, planOverrides: Partial<RestartPlan> = {}) {
  const fake = makePorts(behavior);
  const plan = makePlan(planOverrides);
  const result = await runRestartOnce(plan, makeApproval(plan), fake.ports, {
    pollIntervalMs: 5_000,
  });
  return { ...fake, plan, result };
}

describe("restart state machine: normal path", () => {
  test("resumes once, waits for completion, and succeeds only on the signal", async () => {
    const { result, calls, count } = await runOk({
      observe: (n) => ({ kind: n < 3 ? "running" : "completed" }),
    });
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.resume).toBe("resumed");
    expect(result.packageDigest).toBe(PACKAGE_DIGEST);
    // Final success requires the default rollback to be confirmed.
    expect(result.rolledBack).toBe(true);
    expect(result.recovered).toBe(true);
    expect(count("remove")).toBe(1);
    expect(count("restart:rollback")).toBe(1);
    expect(count("trust")).toBe(1);
    expect(result.recoveryInfo.workerRef).toBe("worker-1");
    expect(count("resume")).toBe(1);
    expect(count("observe")).toBe(3);
    const order = ["install", "restart:install", "auth", "load", "resume"];
    const positions = order.map((name) => calls.indexOf(name));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(positions.every((p) => p >= 0)).toBe(true);
  });

  test("skips resume when the target task is already running at pre-resume check", async () => {
    const { result, count } = await runOk({
      // Activity calls: first gate, install gate, restart gate, auth
      // gate are idle; the pre-resume probe (#5) sees the running task;
      // rollback gates after completion are idle again.
      activity: (n) =>
        n === 5 ? { target: "busy", otherActive: false } : { target: "idle", otherActive: false },
    });
    expect(result.status).toBe("succeeded");
    if (result.status !== "succeeded") return;
    expect(result.resume).toBe("already-running");
    expect(result.recovered).toBe(true);
    expect(count("resume")).toBe(0);
  });
});

describe("restart state machine: approval, deadlines and one-time ID", () => {
  test("rejects a binding mismatch before any port side effect", async () => {
    const fake = makePorts();
    const plan = makePlan();
    const result = await runRestartOnce(
      plan,
      makeApproval(plan, { planDigest: "0".repeat(64) }),
      fake.ports,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("APPROVAL_BINDING_MISMATCH");
    expect(fake.calls).toEqual([]);
  });

  test("rejects an expired approval without consuming the execution", async () => {
    const fake = makePorts();
    const plan = makePlan();
    const result = await runRestartOnce(
      plan,
      makeApproval(plan, { expiresAtMs: NOW - 1 }),
      fake.ports,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("APPROVAL_EXPIRED");
    expect(fake.count("activity")).toBe(0);
    expect(fake.count("install")).toBe(0);
  });

  test("rejects a run started at/after the task deadline", async () => {
    const fake = makePorts();
    const plan = makePlan({ taskDeadlineMs: NOW - 1_000, recoveryDeadlineMs: NOW + 60_000 });
    const result = await runRestartOnce(plan, makeApproval(plan), fake.ports);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("TASK_DEADLINE_EXCEEDED");
    expect(fake.count("install")).toBe(0);
  });

  test("consumes the execution ID once; a replay changes nothing", async () => {
    const fake = makePorts();
    const plan = makePlan();
    const approval = makeApproval(plan);
    const first = await runRestartOnce(plan, approval, fake.ports);
    expect(first.status).toBe("succeeded");
    const snapshot = [...fake.calls];
    const second = await runRestartOnce(plan, approval, fake.ports);
    expect(second.status).toBe("failed");
    if (second.status !== "failed") return;
    expect(second.code).toBe("DUPLICATE_EXECUTION");
    expect(second.stage).toBe("approval");
    expect(fake.calls).toEqual(snapshot);
  });

  test("rejects an invalid plan (recovery deadline not after task deadline)", async () => {
    const fake = makePorts();
    const plan = makePlan({ taskDeadlineMs: NOW + 60_000, recoveryDeadlineMs: NOW + 60_000 });
    const result = await runRestartOnce(plan, makeApproval(plan), fake.ports);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("PLAN_INVALID");
    expect(fake.count("install")).toBe(0);
  });
});

describe("restart state machine: activity and recovery gates", () => {
  test("stops before install when the target session is busy", async () => {
    const { result, count } = await runOk({
      activity: () => ({ target: "busy", otherActive: false }),
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("ACTIVITY_BUSY");
    expect(result.installed).toBe(false);
    expect(count("recovery")).toBe(0);
    expect(count("install")).toBe(0);
  });

  test("stops when activity is unknown or malformed", async () => {
    for (const activity of [
      () => ({ target: "unknown", otherActive: false }),
      () => undefined,
      () => ({ target: "idle", otherActive: "unknown" }),
    ]) {
      const { result, count } = await runOk({ activity });
      expect(result.status).toBe("failed");
      if (result.status !== "failed") return;
      expect(result.code).toBe("ACTIVITY_UNKNOWN");
      expect(count("install")).toBe(0);
    }
  });

  test("stops when another session is active", async () => {
    const { result, count } = await runOk({
      activity: () => ({ target: "idle", otherActive: true }),
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("OTHER_ACTIVE_SESSIONS");
    expect(count("install")).toBe(0);
  });

  test("treats a merely submitted recovery job as not ready", async () => {
    const { result, count } = await runOk({ readiness: { kind: "submitted" } });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("RECOVERY_NOT_READY");
    expect(result.recovered).toBe(false);
    expect(count("install")).toBe(0);
    expect(count("restart:install")).toBe(0);
  });

  test("requires worker, lock and persisted record refs for readiness", async () => {
    const { result, count } = await runOk({
      readiness: { kind: "ready", workerRef: "worker-1", lockRef: "lock-1" },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("RECOVERY_NOT_READY");
    expect(count("install")).toBe(0);
  });

  test("stops on a pre-existing target instead of overwriting it", async () => {
    const { result, count } = await runOk({ inspect: { kind: "exists" } });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("INSTALL_CONFLICT");
    expect(count("install")).toBe(0);
    expect(count("restart:install")).toBe(0);
  });
});

describe("restart state machine: failures and rollback boundaries", () => {
  test("restart failure rolls back in order and confirms recovery", async () => {
    const { result, calls, count } = await runOk({
      restart: (input) => (input.phase === "install" ? { kind: "failed" } : { kind: "ok" }),
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("RESTART_FAILED");
    expect(result.rolledBack).toBe(true);
    expect(result.recovered).toBe(true);
    expect(count("remove")).toBe(1);
    expect(count("restart:rollback")).toBe(1);
    expect(count("trust")).toBe(1);
    expect(calls.indexOf("remove")).toBeLessThan(calls.indexOf("restart:rollback"));
    // Activity re-checked before removal and again before rollback restart.
    expect(count("activity")).toBeGreaterThanOrEqual(4);
  });

  test("desktop authorization blocked rolls back without resuming", async () => {
    const { result, count } = await runOk({ auth: { kind: "blocked" } });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("DESKTOP_AUTHORIZATION_BLOCKED");
    expect(result.recovered).toBe(true);
    expect(count("resume")).toBe(0);
  });

  test("unconfirmed plugin load rolls back without resuming", async () => {
    const { result, count } = await runOk({
      load: { kind: "loaded", packageDigest: "c".repeat(64) },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("PLUGIN_LOAD_UNCONFIRMED");
    expect(count("resume")).toBe(0);
  });

  test("a lost resume receipt is never retried and rolls back", async () => {
    const { result, count } = await runOk({ resume: { kind: "unknown" } });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("RESUME_RECEIPT_UNKNOWN");
    expect(result.recovered).toBe(true);
    expect(count("resume")).toBe(1);
    expect(count("observe")).toBe(0);
  });

  test("a failed task rolls back after its failure signal", async () => {
    const { result, count } = await runOk({ observe: () => ({ kind: "failed" }) });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("TASK_FAILED");
    expect(count("resume")).toBe(1);
    expect(result.recovered).toBe(true);
  });

  test("waits until the task deadline instead of interrupting immediately", async () => {
    const { result, state, count } = await runOk(
      { observe: () => ({ kind: "running" }) },
      { taskDeadlineMs: NOW + 25_000, recoveryDeadlineMs: NOW + 300_000 },
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("TASK_DEADLINE_EXCEEDED");
    expect(result.stage).toBe("task-wait");
    expect(count("observe")).toBeGreaterThan(1);
    expect(count("resume")).toBe(1);
    expect(state.now).toBeGreaterThanOrEqual(NOW + 25_000);
    expect(result.recovered).toBe(true);
  });

  test("external modification blocks rollback and retains recovery info", async () => {
    const { result, count } = await runOk({
      restart: (input) => (input.phase === "install" ? { kind: "failed" } : { kind: "ok" }),
      digest: { kind: "ok", digest: "c".repeat(64) },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("EXTERNAL_MODIFICATION");
    expect(result.stage).toBe("rollback");
    expect(result.recovered).toBe(false);
    expect(count("remove")).toBe(0);
    expect(result.recoveryInfo?.createdPath).toBe(CREATED_PATH);
    expect(result.recoveryInfo?.installedDigest).toBe(INSTALLED_DIGEST);
  });

  test("another active session appearing at rollback time blocks rollback", async () => {
    const { result, count } = await runOk({
      activity: (n) =>
        n >= 3 ? { target: "idle", otherActive: true } : { target: "idle", otherActive: false },
      restart: (input) => (input.phase === "install" ? { kind: "failed" } : { kind: "ok" }),
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("OTHER_ACTIVE_SESSIONS");
    expect(result.stage).toBe("rollback");
    expect(result.recovered).toBe(false);
    expect(count("remove")).toBe(0);
    expect(count("restart:rollback")).toBe(0);
    expect(result.recoveryInfo?.createdPath).toBe(CREATED_PATH);
  });

  test("an expired recovery window forbids rollback", async () => {
    const fake = makePorts({
      restart: (input) => (input.phase === "install" ? { kind: "failed" } : { kind: "ok" }),
    });
    const original = fake.ports.restart.restartTarget;
    fake.ports.restart.restartTarget = async (input) => {
      const value = await original(input);
      if (input.phase === "install") fake.state.now = NOW + 300_001;
      return value;
    };
    const plan = makePlan();
    const result = await runRestartOnce(plan, makeApproval(plan), fake.ports);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("ROLLBACK_WINDOW_EXPIRED");
    expect(result.recovered).toBe(false);
    expect(fake.count("remove")).toBe(0);
    expect(fake.count("restart:rollback")).toBe(0);
    expect(result.recoveryInfo?.createdPath).toBe(CREATED_PATH);
  });

  test("unprovable trust revocation is reported as not recovered", async () => {
    const { result, count } = await runOk({
      restart: (input) => (input.phase === "install" ? { kind: "failed" } : { kind: "ok" }),
      trust: { kind: "not-confirmed" },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("ROLLBACK_TRUST_UNCONFIRMED");
    expect(result.rolledBack).toBe(true);
    expect(result.recovered).toBe(false);
    expect(count("remove")).toBe(1);
  });

  test("standalone rollbackRestart re-checks and removes only the created file", async () => {
    const fake = makePorts();
    const plan = makePlan();
    const recoveryInfo: RecoveryInfo = {
      executionID: "exec-restart-1",
      planDigest: computePlanDigest(plan),
      sessionID: plan.sessionID,
      worktree: plan.worktree,
      createdPath: CREATED_PATH,
      installedDigest: INSTALLED_DIGEST,
      workerRef: "worker-1",
      lockRef: "lock-1",
      recordRef: "record-1",
      recoveryDeadlineMs: plan.recoveryDeadlineMs,
      stage: "restart",
    };
    const result = await rollbackRestart(plan, recoveryInfo, fake.ports);
    expect(result.status).toBe("rolled-back");
    expect(fake.count("remove")).toBe(1);
    expect(fake.count("restart:rollback")).toBe(1);
    expect(fake.count("recovery")).toBe(1);
    // Gates before removal, rollback restart and trust revocation.
    expect(fake.count("activity")).toBe(4);
  });
});

describe("review regressions: gates, late completion, uncertain writes", () => {
  test("a target that becomes busy after install is not restart-interrupted", async () => {
    const { result, count } = await runOk({
      activity: (n) =>
        n >= 3 ? { target: "busy", otherActive: false } : { target: "idle", otherActive: false },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    // Activity calls 1-2 idle (first/install gates); call 3 is the gate
    // immediately before restart, and rollback gates stay busy.
    expect(result.code).toBe("ROLLBACK_BLOCKED_ACTIVITY");
    expect(result.stage).toBe("rollback");
    expect(count("install")).toBe(1);
    expect(count("restart:install")).toBe(0);
    expect(count("remove")).toBe(0);
    expect(result.recovered).toBe(false);
    expect(result.recoveryInfo?.createdPath).toBe(CREATED_PATH);
  });

  test("a target that becomes busy before authorization is not authorized/resumed", async () => {
    const { result, count } = await runOk({
      activity: (n) =>
        n >= 4 ? { target: "busy", otherActive: false } : { target: "idle", otherActive: false },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(count("restart:install")).toBe(1);
    expect(count("auth")).toBe(0);
    expect(count("resume")).toBe(0);
    expect(count("remove")).toBe(0);
    expect(result.recovered).toBe(false);
  });

  test("a restart that overruns the task deadline stops before authorization", async () => {
    const holder: { fake?: ReturnType<typeof makePorts> } = {};
    const fake = makePorts({
      restart: (input) => {
        if (input.phase === "install" && holder.fake) holder.fake.state.now = NOW + 61_000;
        return { kind: "ok" };
      },
    });
    holder.fake = fake;
    const plan = makePlan();
    const result = await runRestartOnce(
      plan,
      makeApproval(plan, { expiresAtMs: NOW + 120_000 }),
      fake.ports,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("TASK_DEADLINE_EXCEEDED");
    expect(result.stage).toBe("desktop-authorization");
    expect(fake.count("auth")).toBe(0);
    expect(fake.count("resume")).toBe(0);
    expect(result.recovered).toBe(true);
  });

  test("a completion arriving after the task deadline is not success", async () => {
    const holder: { fake?: ReturnType<typeof makePorts> } = {};
    const fake = makePorts({
      observe: () => {
        if (holder.fake) holder.fake.state.now = NOW + 61_000;
        return { kind: "completed" };
      },
    });
    holder.fake = fake;
    const plan = makePlan();
    const result = await runRestartOnce(
      plan,
      makeApproval(plan, { expiresAtMs: NOW + 120_000 }),
      fake.ports,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("TASK_DEADLINE_EXCEEDED");
    expect(result.stage).toBe("task-wait");
    expect(fake.count("remove")).toBe(1);
    expect(result.recovered).toBe(true);
  });

  test("timely completion with blocked rollback is failure, not success", async () => {
    const { result, count } = await runOk({
      digest: { kind: "ok", digest: "c".repeat(64) },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.stage).toBe("rollback");
    expect(result.code).toBe("EXTERNAL_MODIFICATION");
    expect(result.recovered).toBe(false);
    expect(count("remove")).toBe(0);
    expect(result.recoveryInfo?.createdPath).toBe(CREATED_PATH);
    expect(result.recoveryInfo?.installedDigest).toBe(INSTALLED_DIGEST);
  });

  test("an uncertain install write is neither assumed recovered nor blind-deleted", async () => {
    for (const install of [
      () => {
        throw new Error("boom");
      },
      () => ({ kind: "created" }),
      () => undefined,
    ]) {
      const { result, count } = await runOk({ install });
      expect(result.status).toBe("failed");
      if (result.status !== "failed") return;
      expect(result.code).toBe("INSTALL_FAILED");
      expect(result.stage).toBe("install");
      expect(result.recovered).toBe(false);
      expect(result.installed).toBe(true);
      expect(result.recoveryInfo?.installUncertain).toBe(true);
      expect(count("remove")).toBe(0);
      expect(count("restart:install")).toBe(0);
    }
  });

  test("an explicit install failure receipt creates nothing and needs no deletion", async () => {
    const { result, count } = await runOk({ install: { kind: "failed" } });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("INSTALL_FAILED");
    expect(result.recovered).toBe(true);
    expect(result.installed).toBe(false);
    expect(count("remove")).toBe(0);
  });

  test("standalone rollback rejects a recovery record mismatched to the plan", async () => {
    const fake = makePorts();
    const plan = makePlan();
    const result = await rollbackRestart(
      plan,
      makeRecoveryInfo(plan, { planDigest: "0".repeat(64) }),
      fake.ports,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("APPROVAL_BINDING_MISMATCH");
    expect(fake.count("remove")).toBe(0);
    expect(fake.count("activity")).toBe(0);
    expect(fake.count("recovery")).toBe(0);
  });

  test("standalone rollback requires the persisted lock/reference record", async () => {
    const fake = makePorts();
    const plan = makePlan();
    const result = await rollbackRestart(
      plan,
      makeRecoveryInfo(plan, { lockRef: null }),
      fake.ports,
    );
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("RECOVERY_NOT_READY");
    expect(fake.count("remove")).toBe(0);
    expect(fake.count("recovery")).toBe(0);
  });

  test("standalone rollback re-confirms recovery readiness holding the same lock", async () => {
    const fake = makePorts({ readiness: { kind: "submitted" } });
    const plan = makePlan();
    const result = await rollbackRestart(plan, makeRecoveryInfo(plan), fake.ports);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("RECOVERY_NOT_READY");
    expect(fake.count("recovery")).toBe(1);
    expect(fake.count("remove")).toBe(0);
  });

  for (const gate of [1, 2, 3, 4]) {
    test(`rollback stops after activity gate ${gate} crosses the deadline`, async () => {
      const plan = makePlan();
      const info = makeRecoveryInfo(plan);
      for (const now of [plan.recoveryDeadlineMs + 1, NaN]) {
        const fake = makePorts({
          activity(n) {
            if (n === gate) fake.state.now = now;
            return { target: "idle", otherActive: false };
          },
        });
        expect(await rollbackRestart(plan, info, fake.ports)).toMatchObject({
          status: "failed", stage: "rollback", code: "ROLLBACK_WINDOW_EXPIRED",
          recovered: false, rolledBack: gate > 2, recoveryInfo: info,
        });
        expect(fake.calls).toEqual([
          "recovery", "activity", "digest", "activity", "remove",
          "activity", "restart:rollback", "activity",
        ].slice(0, gate * 2));
      }
    });
  }

  test("the recovery deadline itself is inclusive", async () => {
    const plan = makePlan();
    const fake = makePorts();
    fake.state.now = plan.recoveryDeadlineMs;
    expect(await rollbackRestart(plan, makeRecoveryInfo(plan), fake.ports))
      .toMatchObject({ status: "rolled-back", recovered: true });
  });

  test("a late busy response retains the activity error", async () => {
    const plan = makePlan();
    const fake = makePorts({
      activity() {
        fake.state.now = plan.recoveryDeadlineMs + 1;
        return { target: "busy", otherActive: false };
      },
    });
    expect(await rollbackRestart(plan, makeRecoveryInfo(plan), fake.ports))
      .toMatchObject({ code: "ROLLBACK_BLOCKED_ACTIVITY", recovered: false });
    expect(fake.calls).toEqual(["recovery", "activity"]);
  });

  for (const installFails of [false, true]) {
    test(`late trust receipt cannot prove recovery (install failure: ${installFails})`, async () => {
      const plan = makePlan();
      for (const confirmed of [true, false]) {
        const fake = makePorts({
          restart: ({ phase }) => ({ kind: installFails && phase === "install" ? "failed" : "ok" }),
          trust: { kind: confirmed ? "revoked-confirmed" : "not-confirmed" },
        });
        const revoke = fake.ports.trust.revokeAndConfirm;
        fake.ports.trust.revokeAndConfirm = async (input) => {
          const result = await revoke(input);
          fake.state.now = plan.recoveryDeadlineMs + 1;
          return result;
        };
        expect(await runRestartOnce(plan, makeApproval(plan), fake.ports)).toMatchObject({
          status: "failed", stage: "rollback", rolledBack: true, recovered: false,
          code: confirmed ? "ROLLBACK_WINDOW_EXPIRED" : "ROLLBACK_TRUST_UNCONFIRMED",
          recoveryInfo: { createdPath: CREATED_PATH },
        });
        expect(fake.count("observe")).toBe(installFails ? 0 : 1);
        expect(fake.count("trust")).toBe(1);
      }
    });
  }

  test("standalone rollback re-checks activity before trust revocation", async () => {
    const fake = makePorts({
      // Gates: start, pre-remove, pre-restart idle; pre-revoke busy.
      activity: (n) =>
        n >= 4 ? { target: "busy", otherActive: false } : { target: "idle", otherActive: false },
    });
    const plan = makePlan();
    const result = await rollbackRestart(plan, makeRecoveryInfo(plan), fake.ports);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.code).toBe("ROLLBACK_BLOCKED_ACTIVITY");
    expect(result.rolledBack).toBe(true);
    expect(result.recovered).toBe(false);
    expect(fake.count("remove")).toBe(1);
    expect(fake.count("restart:rollback")).toBe(1);
    expect(fake.count("trust")).toBe(0);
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
