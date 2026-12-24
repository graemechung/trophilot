import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import type {
  ModelRefInput,
  SessionInfo,
  SessionPrompt,
  SessionPromptRegistrar,
} from "../../src/host";
import {
  plugin,
  readBackendState,
  type ReadBackendStateContext,
  type ReadBackendStateSuccess,
} from "../../src/index";
import {
  decideSchedule,
  type CatalogEntry,
  type ScheduleDecision,
  type ScheduleInput,
  type ScheduleKind,
  type ScheduleRule,
} from "../../src/scheduling";

/**
 * Joint scheduling acceptance, synthetic and offline only: one fake host
 * serves the session surface and all three RPC peers for the same session.
 * The caller explicitly composes the real `readBackendState` into the real
 * `decideSchedule`, passing `result.quota` unchanged at a fixed clock with a
 * same-session, same-source zhipu five-hour row. Without SDK storage,
 * setup and prompt dispatch alone read and write nothing. Passing here never claims
 * real-host, DCP-compression or Rune compatibility.
 */

const SESSION_ID = "ses_joint";
const SOURCE_SCOPE = "joint-scope";
const NOW_MS = 1_700_000_000_000;
const MODEL_PROVIDER = "zhipuai-coding-plan";

/** The session/request model; the quota provider behind it is `zhipu`. */
const CURRENT: ModelRefInput = { providerID: MODEL_PROVIDER, id: "glm-5.4" };
const TARGET: ModelRefInput = { providerID: MODEL_PROVIDER, id: "glm-5.5" };
const FALLBACK: ModelRefInput = { providerID: "openai", id: "gpt-5" };

const CATALOG: readonly CatalogEntry[] = [
  { providerID: MODEL_PROVIDER, id: "glm-5.4", enabled: true, variants: [] },
  { providerID: MODEL_PROVIDER, id: "glm-5.5", enabled: true, variants: [] },
  { providerID: "openai", id: "gpt-5", enabled: true, variants: [] },
];

const RULES: readonly ScheduleRule[] = [
  {
    id: "quota-5h",
    enabled: true,
    when: { kind: "quota", providerID: MODEL_PROVIDER, minimumPercent: 20 },
    then: TARGET,
  },
];

const HIT: ScheduleDecision = {
  kind: "primary",
  source: "rule",
  reason: "rule_matched",
  ruleID: "quota-5h",
  visited: [{ id: "quota-5h", outcome: { status: "true" } }],
  target: TARGET,
  targetHidden: false,
  wouldChange: true,
  requestOverride: TARGET,
};

const UNKNOWN_ANCHORED: ScheduleDecision = {
  kind: "primary",
  source: "unknown",
  reason: "unknown_anchored",
  ruleID: "quota-5h",
  visited: [{ id: "quota-5h", outcome: { status: "unknown", reason: "read_failed" } }],
  target: null,
  targetHidden: false,
  wouldChange: false,
  requestOverride: null,
};

type HookCallback = (input: SessionPrompt) => Promise<void>;
type RpcHandler = (input: unknown) => Promise<unknown> | unknown;

function makeSession(): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "project_joint",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    location: { directory: "/tmp/trophilot-joint-test" },
    model: { ...CURRENT },
  };
}

/** Same-session, same-source snapshot carrying one fresh zhipu five-hour row. */
function makeZhipuSnapshot(
  overrides: {
    sessionID?: string;
    percentRemaining?: number;
    okAtMs?: number;
    observedAtMs?: number;
  } = {},
) {
  return {
    version: 6,
    sessionID: overrides.sessionID ?? SESSION_ID,
    sourceScope: SOURCE_SCOPE,
    providers: [
      {
        providerId: "zhipu",
        label: "Zhipu Coding Plan",
        rows: [
          {
            id: "zhipu.five_hour",
            providerId: "zhipu",
            account: "account-synthetic",
            label: "5h limit",
            type: "quota",
            method: "remote_api",
            authority: "provider_reported",
            window: "five_hour",
            prominence: "primary",
            percentRemaining: overrides.percentRemaining ?? 40,
            observedAtMs: overrides.observedAtMs ?? NOW_MS - 1000,
            resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
          },
        ],
        okAtMs: overrides.okAtMs ?? NOW_MS - 1000,
        checkedAtMs: NOW_MS - 1000,
        refreshing: false,
      },
    ],
    resetNotices: [],
    generatedAtMs: NOW_MS - 500,
    serverId: "joint-server",
    revision: 1,
  };
}

function dcpSnapshotFixture() {
  return {
    manualMode: false,
    canCompress: true,
    context: {
      system: 10,
      user: 20,
      assistant: 30,
      tools: 40,
      toolCount: 4,
      toolsInContextCount: 3,
      prunedTokens: 0,
      prunedToolCount: 0,
      prunedMessageCount: 0,
      total: 100,
    },
    stats: {
      sessionTokens: 100,
      sessionSummaryTokens: 0,
      sessionDurationMs: 1000,
      sessionTools: 4,
      sessionMessages: 3,
      allTime: {
        totalTokens: 100,
        totalTools: 4,
        totalMessages: 3,
        sessionCount: 1,
      },
    },
  };
}

class SyntheticHost {
  session: SessionInfo = makeSession();
  slimState = {
    sessionID: SESSION_ID,
    status: "unbound",
    presetName: null,
    selection: "default",
    affects: "future-children-only",
  } as unknown as Record<string, unknown>;
  readonly handlers = new Map<string, RpcHandler>();
  readonly activeCallbacks = new Set<HookCallback>();
  getCalls = 0;
  switchCalls = 0;
  hookCalls = 0;
  /** Actual callback executions, counted as the host loop runs each one. */
  callbackRuns = 0;
  quotaSnapshotFor = (sessionID: string) => makeZhipuSnapshot({ sessionID });
  private readonly rpcAttempts = new Map<string, number>();

  rpcAttemptsFor(key: string): number {
    return this.rpcAttempts.get(key) ?? 0;
  }

  totalRpcAttempts(): number {
    let total = 0;
    for (const count of this.rpcAttempts.values()) total += count;
    return total;
  }

  counters() {
    return {
      get: this.getCalls,
      switch: this.switchCalls,
      hook: this.hookCalls,
      "slim.read": this.rpcAttemptsFor("oh-my-opencode-slim.session-preset.v1.read"),
      "slim.apply": this.rpcAttemptsFor("oh-my-opencode-slim.session-preset.v1.apply"),
      "quota.snapshot": this.rpcAttemptsFor("slkiser.opencode-quota.snapshot"),
      "dcp.status": this.rpcAttemptsFor("dcp.status"),
      "dcp.snapshot": this.rpcAttemptsFor("dcp.snapshot"),
      // Every RPC attempt actually made, including any unlisted method such
      // as `dcp.manual` that the fixed keys above would otherwise hide.
      totalRpcAttempts: this.totalRpcAttempts(),
    };
  }

  registerDefaults(): void {
    this.handlers.set(
      "oh-my-opencode-slim.session-preset.v1.read",
      (input) => ({ ...this.slimState, sessionID: (input as { sessionID?: string })?.sessionID ?? SESSION_ID }),
    );
    // No slim.apply handler: an implicit preset write would still be counted
    // as an attempt above (and fail), without needing a write stub here.
    this.handlers.set("slkiser.opencode-quota.snapshot", (input) => ({
      snapshot: this.quotaSnapshotFor(
        (input as { sessionID?: string })?.sessionID ?? SESSION_ID,
      ),
    }));
    this.handlers.set("dcp.status", () => ({ enabled: true }));
    this.handlers.set("dcp.snapshot", () => dcpSnapshotFixture());
  }

  get = async (_input: { readonly sessionID: string }): Promise<SessionInfo> => {
    this.getCalls += 1;
    return this.session;
  };

  switchModel = async (input: {
    readonly sessionID: string;
    readonly model: SessionInfo["model"];
  }): Promise<void> => {
    this.switchCalls += 1;
    this.session = { ...this.session, model: input.model };
  };

  hook: SessionPromptRegistrar["hook"] = (async (
    _name: string,
    callback: HookCallback,
  ) => {
    this.hookCalls += 1;
    this.activeCallbacks.add(callback);
    let disposed = false;
    return {
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        this.activeCallbacks.delete(callback);
      },
    };
  }) as unknown as SessionPromptRegistrar["hook"];

  rpc: Plugin.Context["rpc"] = ((definition: { readonly id: string }) => {
    const id = definition.id;
    const host = this;
    return new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === "events") {
            return {
              subscribe: () => (async function* () {})(),
              on: () => () => {},
            };
          }
          const key = `${id}.${prop}`;
          return async (input: unknown): Promise<unknown> => {
            host.rpcAttempts.set(key, host.rpcAttemptsFor(key) + 1);
            const handler = host.handlers.get(key);
            if (!handler) {
              throw { type: "rpc.method_not_found", message: `${key} not found` };
            }
            return handler(input);
          };
        },
      },
    );
  }) as unknown as Plugin.Context["rpc"];

  /** Models the host loop: callbacks run, then the original prompt continues. */
  async dispatchPrompt(text: string): Promise<string> {
    const input = {
      sessionID: SESSION_ID,
      messageID: "msg_joint",
      prompt: { text },
      delivery: "prompt",
    } as unknown as SessionPrompt;
    for (const callback of [...this.activeCallbacks]) {
      this.callbackRuns += 1;
      await callback(input);
    }
    return input.prompt.text;
  }
}

function fullCtx(host: SyntheticHost): Plugin.Context {
  return { session: host, rpc: host.rpc } as unknown as Plugin.Context;
}

function backendCtx(host: SyntheticHost): ReadBackendStateContext {
  return { session: host, rpc: host.rpc };
}

function scheduleInput(quota: ScheduleInput["quota"], kind: ScheduleKind): ScheduleInput {
  return {
    kind,
    now: new Date(NOW_MS),
    timeZone: "UTC",
    quota,
    current: CURRENT,
    requestModel: CURRENT,
    catalog: CATALOG,
    rules: RULES,
    fallback: FALLBACK,
  };
}

/** The only composition under test: an explicit read, then an explicit decision on `result.quota` as-is. */
async function explicitComposition(
  host: SyntheticHost,
  kind: ScheduleKind = "primary",
): Promise<{ result: ReadBackendStateSuccess; decision: ScheduleDecision }> {
  const result = await readBackendState(backendCtx(host), {
    sessionID: SESSION_ID,
    quota: { nowMs: NOW_MS, sourceScope: SOURCE_SCOPE },
  });
  if (!result.ok) throw new Error(`expected backend state, got ${result.reason}`);
  return { result, decision: decideSchedule(scheduleInput(result.quota, kind)) };
}

// One explicit readBackendState: slim.read + quota.snapshot + dcp.status +
// dcp.snapshot = exactly 4 RPC attempts (the session `get` is not RPC).
const ONE_EACH = {
  get: 1, switch: 0, hook: 0,
  "slim.read": 1, "slim.apply": 0,
  "quota.snapshot": 1, "dcp.status": 1, "dcp.snapshot": 1,
  totalRpcAttempts: 4,
};

describe("joint explicit composition: readBackendState -> decideSchedule", () => {
  test("valid same-session same-source zhipu five-hour quota hits the specified target, with no implicit writes", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const modelBefore = host.session.model;

    const { result, decision } = await explicitComposition(host);

    expect(result.session.model).toEqual(CURRENT);
    if ("ok" in result.quota && result.quota.ok) {
      expect(result.quota.requested).toEqual({
        sessionID: SESSION_ID,
        sourceScope: SOURCE_SCOPE,
        maxAgeMs: 300_000,
        nowMs: NOW_MS,
      });
      expect(result.quota.snapshot.sessionID).toBe(SESSION_ID);
      expect(result.quota.snapshot.sourceScope).toBe(SOURCE_SCOPE);
      expect(result.quota.providers[0]?.rows[0]).toMatchObject({
        providerId: "zhipu",
        window: "five_hour",
        percentRemaining: 40,
      });
    } else {
      throw new Error("expected a successful explicit quota read");
    }
    expect(decision).toEqual(HIT);
    // A decision is only a suggestion: no preset, compression or model write followed from it.
    expect(host.session.model).toBe(modelBefore);
    expect(host.counters()).toEqual(ONE_EACH);
  });

  test("stale or missing quota anchors unknown without fallback, and a slim failure does not block a valid quota hit", async () => {
    // Stale: the adapter reports the quota read failed; slim/dcp still succeed beside it.
    const staleHost = new SyntheticHost();
    staleHost.registerDefaults();
    staleHost.quotaSnapshotFor = (sessionID) =>
      makeZhipuSnapshot({ sessionID, okAtMs: NOW_MS - 301_000, observedAtMs: NOW_MS - 301_000 });
    const stale = await explicitComposition(staleHost);
    expect(stale.result.quota).toEqual({ ok: false, reason: "stale" });
    expect(stale.result.slim.ok).toBe(true);
    expect(stale.result.dcp.status.ok).toBe(true);
    expect(stale.result.dcp.snapshot.ok).toBe(true);
    expect(stale.decision).toEqual(UNKNOWN_ANCHORED);
    expect(staleHost.counters()).toEqual(ONE_EACH);

    // Missing quota peer: the same local failure, the same anchored hold, never the fallback.
    const missingHost = new SyntheticHost();
    missingHost.registerDefaults();
    missingHost.handlers.delete("slkiser.opencode-quota.snapshot");
    const missing = await explicitComposition(missingHost);
    expect(missing.result.quota).toEqual({ ok: false, reason: "unavailable" });
    expect(missing.result.slim.ok).toBe(true);
    expect(missing.result.dcp.status.ok).toBe(true);
    expect(missing.result.dcp.snapshot.ok).toBe(true);
    expect(missing.decision).toEqual(UNKNOWN_ANCHORED);
    expect(missingHost.counters()).toEqual(ONE_EACH);

    // Fault isolation in the other direction: slim mismatches, quota still hits.
    const slimFaultHost = new SyntheticHost();
    slimFaultHost.registerDefaults();
    slimFaultHost.handlers.set("oh-my-opencode-slim.session-preset.v1.read", () => ({
      ...slimFaultHost.slimState,
      sessionID: "ses_other",
    }));
    const isolated = await explicitComposition(slimFaultHost);
    expect(isolated.result.slim).toEqual({ ok: false, reason: "mismatch" });
    expect(isolated.decision).toEqual(HIT);
    expect(slimFaultHost.counters()).toEqual(ONE_EACH);
    expect(slimFaultHost.switchCalls).toBe(0);
  });

  test("compaction is skipped with no candidate and the prompt is unchanged before and after", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const modelBefore = host.session.model;
    const cleanup = await plugin.setup(fullCtx(host));

    expect(await host.dispatchPrompt("keep this text")).toBe("keep this text");
    expect(host.callbackRuns).toBe(1);

    const { decision } = await explicitComposition(host, "compaction");
    expect(decision).toEqual({
      kind: "compaction",
      source: "skipped",
      reason: "not_primary",
      ruleID: null,
      visited: [],
      target: null,
      targetHidden: false,
      wouldChange: false,
      requestOverride: null,
    });

    expect(await host.dispatchPrompt("keep this text")).toBe("keep this text");
    expect(host.callbackRuns).toBe(2);
    expect(host.session.model).toBe(modelBefore);
    expect(host.counters()).toEqual({ ...ONE_EACH, hook: 1 });
    await cleanup!();
  });

  test("no plugin, load, cleanup and reload count actual callbacks and all RPC attempts without stacking", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const prompt = "same prompt text";

    // No plugin: the prompt passes through, no callback runs, no RPC is attempted.
    expect(host.activeCallbacks.size).toBe(0);
    expect(await host.dispatchPrompt(prompt)).toBe(prompt);
    expect(host.callbackRuns).toBe(0);
    expect(host.totalRpcAttempts()).toBe(0);

    // Load (one plugin): exactly one registration; dispatch observes once and writes nothing.
    const firstCleanup = await plugin.setup(fullCtx(host));
    expect(host.activeCallbacks.size).toBe(1);
    expect(await host.dispatchPrompt(prompt)).toBe(prompt);
    expect(host.callbackRuns).toBe(1);
    expect(host.totalRpcAttempts()).toBe(0);
    expect(host.switchCalls).toBe(0);

    // Cleanup (twice, idempotent): no callback runs again.
    await firstCleanup!();
    await firstCleanup!();
    expect(host.activeCallbacks.size).toBe(0);
    expect(await host.dispatchPrompt(prompt)).toBe(prompt);
    expect(host.callbackRuns).toBe(1);

    // Reload: one fresh registration, never a stack; one dispatch adds exactly one run.
    const secondCleanup = await plugin.setup(fullCtx(host));
    expect(host.activeCallbacks.size).toBe(1);
    expect(host.hookCalls).toBe(2);
    expect(await host.dispatchPrompt(prompt)).toBe(prompt);
    expect(host.callbackRuns).toBe(2);

    await secondCleanup!();
    expect(host.activeCallbacks.size).toBe(0);
    expect(await host.dispatchPrompt(prompt)).toBe(prompt);
    expect(host.callbackRuns).toBe(2);
    expect(host.counters()).toEqual({
      get: 0, switch: 0, hook: 2,
      "slim.read": 0, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
      totalRpcAttempts: 0,
    });
  });
});
