import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import {
  createPromptLifecycle,
  readSession,
  switchModelExplicit,
  type SessionInfo,
  type SessionPrompt,
  type SessionPromptRegistrar,
} from "../src/host";
import { applySlimPreset, readSlimPreset } from "../src/slim";
import { readQuotaSnapshot } from "../src/quota";
import { readDcpSnapshot, readDcpStatus } from "../src/dcp";
import {
  plugin,
  readBackendState,
  type ReadBackendStateContext,
  type ReadBackendStateRequest,
} from "../src/index";

/**
 * Step-4 synthetic replay: one fake host serves the session surface and all
 * three RPC peers for the same session ID. No real host, plugin peer,
 * session store, credentials or network are involved. Declaration checks,
 * these fixture tests, and a real isolated-host run are separate layers:
 * passing here never claims real-host compatibility.
 */

const SESSION_ID = "ses_integration";
const NOW_MS = 1_800_000_000_000;

type HookCallback = (input: SessionPrompt) => Promise<void>;
type RpcHandler = (input: unknown) => Promise<unknown> | unknown;

function makeSession(overrides?: Partial<SessionInfo>): SessionInfo {
  return {
    id: SESSION_ID,
    projectID: "project_integration",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    location: { directory: "/tmp/trophilot-integration-test" },
    model: { id: "model-a", providerID: "provider-a" },
    ...overrides,
  };
}

function freshQuotaSnapshot(sessionID: string, okAtMs = NOW_MS - 1000) {
  return {
    version: 6,
    sessionID,
    sourceScope: "integration-scope",
    providers: [
      {
        providerId: "provider-a",
        label: "Provider A",
        rows: [
          {
            id: "provider-a.row-1",
            providerId: "provider-a",
            label: "Row 1",
            type: "quota",
            method: "remote_api",
            authority: "provider_reported",
            prominence: "primary",
            observedAtMs: NOW_MS - 1000,
          },
        ],
        okAtMs,
        checkedAtMs: NOW_MS - 1000,
        refreshing: false,
      },
    ],
    resetNotices: [],
    generatedAtMs: NOW_MS - 1000,
    serverId: "integration-server",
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
  readonly omitMethods = new Set<string>();
  readonly activeCallbacks = new Set<HookCallback>();
  getCalls = 0;
  switchCalls = 0;
  hookCalls = 0;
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
    };
  }

  registerDefaults(): void {
    this.handlers.set(
      "oh-my-opencode-slim.session-preset.v1.read",
      (input) => ({ ...this.slimState, sessionID: (input as { sessionID?: string })?.sessionID ?? SESSION_ID }),
    );
    this.handlers.set("oh-my-opencode-slim.session-preset.v1.apply", (input) => {
      const request = input as { sessionID: string; presetName: string };
      this.slimState = {
        sessionID: request.sessionID,
        status: "bound",
        presetName: request.presetName,
        selection: "explicit",
        affects: "future-children-only",
      };
      return { ...this.slimState };
    });
    this.handlers.set("slkiser.opencode-quota.snapshot", (input) => ({
      snapshot: freshQuotaSnapshot(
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
          if (host.omitMethods.has(key)) return undefined;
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
      messageID: "msg_integration",
      prompt: { text },
      delivery: "prompt",
    } as unknown as SessionPrompt;
    for (const callback of [...this.activeCallbacks]) {
      await callback(input);
    }
    return input.prompt.text;
  }
}

function rpcCtx(host: SyntheticHost): Plugin.Context {
  return host as unknown as Plugin.Context;
}

/** Session and RPC only, deliberately without SDK storage or controls. */
function fullCtx(host: SyntheticHost): Plugin.Context {
  return { session: host, rpc: host.rpc } as unknown as Plugin.Context;
}

/** Narrow `{ session, rpc }` context accepted by `readBackendState`. */
function backendCtx(host: SyntheticHost): ReadBackendStateContext {
  return { session: host, rpc: host.rpc };
}

const ZERO_COUNTERS = {
  get: 0, switch: 0, hook: 0,
  "slim.read": 0, "slim.apply": 0,
  "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
};

describe("single-component replay on one synthetic session", () => {
  test("host only: prompt + session read touch no RPC peer and write nothing", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const lifecycle = createPromptLifecycle(host);
    expect(await lifecycle.attach()).toBe(true);
    expect(await host.dispatchPrompt("host only")).toBe("host only");
    const read = await readSession(host, SESSION_ID);
    expect(read.ok).toBe(true);
    expect(lifecycle.invocations).toBe(1);
    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 1,
      "slim.read": 0, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
    });
    await lifecycle.dispose();
  });

  test("slim only: read touches no session surface, quota or dcp", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const result = await readSlimPreset(rpcCtx(host), { sessionID: SESSION_ID });
    expect(result.ok).toBe(true);
    expect(host.counters()).toEqual({
      get: 0, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
    });
  });

  test("quota only: snapshot touches no session surface, slim or dcp", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const result = await readQuotaSnapshot(rpcCtx(host), {
      sessionID: SESSION_ID,
      nowMs: NOW_MS,
    });
    expect(result.ok).toBe(true);
    expect(host.counters()).toEqual({
      get: 0, switch: 0, hook: 0,
      "slim.read": 0, "slim.apply": 0,
      "quota.snapshot": 1, "dcp.status": 0, "dcp.snapshot": 0,
    });
  });

  test("dcp only: status + snapshot touch no session surface, slim or quota", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const status = await readDcpStatus(rpcCtx(host));
    const snapshot = await readDcpSnapshot(rpcCtx(host), { sessionID: SESSION_ID });
    expect(status.ok).toBe(true);
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) expect(snapshot.sessionID).toBe(SESSION_ID);
    expect(host.counters()).toEqual({
      get: 0, switch: 0, hook: 0,
      "slim.read": 0, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 1, "dcp.snapshot": 1,
    });
  });
});

describe("combined replay in both orders", () => {
  async function runCombined(order: "forward" | "reverse") {
    const host = new SyntheticHost();
    host.registerDefaults();
    const lifecycle = createPromptLifecycle(host);
    expect(await lifecycle.attach()).toBe(true);
    const modelBefore = host.session.model;

    const steps: Record<string, () => Promise<unknown>> = {
      prompt: async () => host.dispatchPrompt("combined prompt"),
      hostRead: async () => readSession(host, SESSION_ID),
      slimRead: async () => readSlimPreset(rpcCtx(host), { sessionID: SESSION_ID }),
      quota: async () =>
        readQuotaSnapshot(rpcCtx(host), { sessionID: SESSION_ID, nowMs: NOW_MS }),
      dcpStatus: async () => readDcpStatus(rpcCtx(host)),
      dcpSnapshot: async () => readDcpSnapshot(rpcCtx(host), { sessionID: SESSION_ID }),
    };
    const names =
      order === "forward"
        ? ["prompt", "hostRead", "slimRead", "quota", "dcpStatus", "dcpSnapshot"]
        : ["dcpSnapshot", "dcpStatus", "quota", "slimRead", "hostRead", "prompt"];

    const results: Record<string, unknown> = {};
    for (const name of names) {
      results[name] = await steps[name]!();
    }
    const summary = {
      promptText: results["prompt"],
      hostOk: (results["hostRead"] as { ok: boolean }).ok,
      slimOk: (results["slimRead"] as { ok: boolean }).ok,
      quotaOk: (results["quota"] as { ok: boolean }).ok,
      dcpStatusOk: (results["dcpStatus"] as { ok: boolean }).ok,
      dcpSnapshotOk: (results["dcpSnapshot"] as { ok: boolean }).ok,
      invocations: lifecycle.invocations,
      counters: host.counters(),
      modelUnchanged: host.session.model === modelBefore,
    };
    await lifecycle.dispose();
    return summary;
  }

  test("forward and reverse replay produce identical counts, states and prompt", async () => {
    const forward = await runCombined("forward");
    const reverse = await runCombined("reverse");
    expect(reverse).toEqual(forward);
    expect(forward).toEqual({
      promptText: "combined prompt",
      hostOk: true,
      slimOk: true,
      quotaOk: true,
      dcpStatusOk: true,
      dcpSnapshotOk: true,
      invocations: 1,
      counters: {
        get: 1, switch: 0, hook: 1,
        "slim.read": 1, "slim.apply": 0,
        "quota.snapshot": 1, "dcp.status": 1, "dcp.snapshot": 1,
      },
      modelUnchanged: true,
    });
  });
});

describe("no automatic behaviour and explicit writes only", () => {
  test("setup without storage registers only the inert prompt observer", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const cleanup = await plugin.setup(fullCtx(host));
    expect(host.counters()).toEqual({
      get: 0, switch: 0, hook: 1,
      "slim.read": 0, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
    });
    expect(await host.dispatchPrompt("no auto writes")).toBe("no auto writes");
    expect(host.totalRpcAttempts()).toBe(0);
    expect(host.switchCalls).toBe(0);
    await cleanup!();
    await cleanup!();
    expect(host.activeCallbacks.size).toBe(0);
    expect(await host.dispatchPrompt("after cleanup")).toBe("after cleanup");
  });

  test("slim apply is the only slim write and never changes the session model", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const modelBefore = host.session.model;
    const result = await applySlimPreset(rpcCtx(host), {
      sessionID: SESSION_ID,
      presetName: "team-a",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.status).toBe("bound");
      expect(result.state.presetName).toBe("team-a");
      expect(result.state.affects).toBe("future-children-only");
    }
    expect(host.session.model).toBe(modelBefore);
    expect(host.counters()).toEqual({
      get: 0, switch: 0, hook: 0,
      "slim.read": 0, "slim.apply": 1,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
    });
  });

  test("host switch writes once with readback and touches no RPC peer", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const result = await switchModelExplicit(host, {
      sessionID: SESSION_ID,
      model: { id: "model-b", providerID: "provider-b", variant: "high" },
    });
    expect(result.ok).toBe(true);
    expect(host.counters()).toEqual({
      get: 1, switch: 1, hook: 0,
      "slim.read": 0, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
    });
  });
});

describe("missing components", () => {
  test("absent RPC peers fail explicitly once each while host surface still works", async () => {
    const host = new SyntheticHost(); // no handlers registered
    const lifecycle = createPromptLifecycle(host);
    expect(await lifecycle.attach()).toBe(true);
    expect(await host.dispatchPrompt("host survives")).toBe("host survives");
    expect((await readSession(host, SESSION_ID)).ok).toBe(true);

    const slim = await readSlimPreset(rpcCtx(host), { sessionID: SESSION_ID });
    expect(slim).toMatchObject({ ok: false, reason: "unavailable" });

    const quota = await readQuotaSnapshot(rpcCtx(host), {
      sessionID: SESSION_ID,
      nowMs: NOW_MS,
    });
    expect(quota).toMatchObject({ ok: false, reason: "unavailable" });

    const status = await readDcpStatus(rpcCtx(host));
    expect(status).toMatchObject({ ok: false, reason: "method_not_found" });
    const snapshot = await readDcpSnapshot(rpcCtx(host), { sessionID: SESSION_ID });
    expect(snapshot).toMatchObject({ ok: false, reason: "method_not_found" });

    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 1,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 1, "dcp.status": 1, "dcp.snapshot": 1,
    });
    await lifecycle.dispose();
  });

  test("a client that omits dcp.snapshot reports method_not_found without a call", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    host.omitMethods.add("dcp.snapshot");
    expect((await readDcpStatus(rpcCtx(host))).ok).toBe(true);
    const snapshot = await readDcpSnapshot(rpcCtx(host), { sessionID: SESSION_ID });
    expect(snapshot).toMatchObject({ ok: false, reason: "method_not_found" });
    expect(host.rpcAttemptsFor("dcp.snapshot")).toBe(0);
    expect(host.rpcAttemptsFor("dcp.status")).toBe(1);
  });
});

describe("error isolation on the same session", () => {
  test("component errors stay local while other components succeed once each", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    host.handlers.set("oh-my-opencode-slim.session-preset.v1.read", () => ({
      ...host.slimState,
      sessionID: "ses_other",
    }));
    host.handlers.set("slkiser.opencode-quota.snapshot", (input) => ({
      snapshot: freshQuotaSnapshot(
        (input as { sessionID?: string })?.sessionID ?? SESSION_ID,
        NOW_MS - 301_000,
      ),
    }));
    host.handlers.set("dcp.snapshot", () => ({
      manualMode: false,
      canCompress: "yes",
    }));

    expect((await readSession(host, SESSION_ID)).ok).toBe(true);

    const slim = await readSlimPreset(rpcCtx(host), { sessionID: SESSION_ID });
    expect(slim).toMatchObject({ ok: false, reason: "mismatch" });

    const quota = await readQuotaSnapshot(rpcCtx(host), {
      sessionID: SESSION_ID,
      nowMs: NOW_MS,
    });
    expect(quota.ok).toBe(false);
    if (!quota.ok) expect(quota.reason).toBe("stale");

    const snapshot = await readDcpSnapshot(rpcCtx(host), { sessionID: SESSION_ID });
    expect(snapshot).toMatchObject({ ok: false, reason: "invalid_output" });

    expect((await readDcpStatus(rpcCtx(host))).ok).toBe(true);
    expect(
      (await applySlimPreset(rpcCtx(host), { sessionID: SESSION_ID, presetName: "team-a" })).ok,
    ).toBe(true);

    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 1,
      "quota.snapshot": 1, "dcp.status": 1, "dcp.snapshot": 1,
    });
  });
});

describe("readBackendState composition", () => {
  test("without a quota object it reads session, slim and both dcp methods once and never quota", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();

    const result = await readBackendState(backendCtx(host), { sessionID: SESSION_ID });

    expect(result).toEqual({
      ok: true,
      session: host.session,
      slim: {
        ok: true,
        state: {
          sessionID: SESSION_ID,
          status: "unbound",
          presetName: null,
          selection: "default",
          affects: "future-children-only",
        },
      },
      dcp: {
        status: { ok: true, status: { enabled: true } },
        snapshot: { ok: true, sessionID: SESSION_ID, snapshot: dcpSnapshotFixture() },
      },
      quota: { requested: false },
    });
    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 1, "dcp.snapshot": 1,
    });
  });

  test("quota explicitly undefined is also not requested", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      quota: undefined,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.quota).toEqual({ requested: false });
    expect(host.rpcAttemptsFor("slkiser.opencode-quota.snapshot")).toBe(0);
  });

  test("an explicitly passed quota object is read once for the same session", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      quota: { nowMs: NOW_MS },
    });

    expect(result.ok).toBe(true);
    if (result.ok && "ok" in result.quota && result.quota.ok) {
      expect(result.quota.snapshot.sessionID).toBe(SESSION_ID);
      expect(result.quota.providers).toHaveLength(1);
      expect(result.quota.requested.sessionID).toBe(SESSION_ID);
    } else {
      throw new Error("expected a successful explicit quota read");
    }
    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 1, "dcp.status": 1, "dcp.snapshot": 1,
    });
  });

  test("an empty quota object still counts as explicitly requested", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    host.handlers.set("slkiser.opencode-quota.snapshot", (input) => {
      const sessionID = (input as { sessionID?: string })?.sessionID ?? SESSION_ID;
      const atMs = Date.now() - 1000;
      const snapshot = freshQuotaSnapshot(sessionID, atMs);
      snapshot.generatedAtMs = atMs;
      snapshot.providers[0]!.checkedAtMs = atMs;
      snapshot.providers[0]!.rows[0]!.observedAtMs = atMs;
      return { snapshot };
    });

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      quota: {},
    });

    expect(result.ok).toBe(true);
    if (result.ok && "ok" in result.quota) expect(result.quota.ok).toBe(true);
    expect(host.rpcAttemptsFor("slkiser.opencode-quota.snapshot")).toBe(1);
  });

  test("slim, dcp status and dcp snapshot are read in parallel after the session", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    let started = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const arrive = () => {
      started += 1;
      if (started === 3) release();
    };
    host.handlers.set("oh-my-opencode-slim.session-preset.v1.read", async (input) => {
      arrive();
      await gate;
      return { ...host.slimState, sessionID: (input as { sessionID?: string })?.sessionID ?? SESSION_ID };
    });
    host.handlers.set("dcp.status", async () => {
      arrive();
      await gate;
      return { enabled: true };
    });
    host.handlers.set("dcp.snapshot", async () => {
      arrive();
      await gate;
      return dcpSnapshotFixture();
    });

    const result = await readBackendState(backendCtx(host), { sessionID: SESSION_ID });

    expect(started).toBe(3);
    expect(result.ok).toBe(true);
    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 1, "dcp.snapshot": 1,
    });
  });

  test("quota sessionID and signal cannot override the unified ones at runtime", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const evil = new AbortController();
    evil.abort();
    // Type-level probe (never invoked): quota options carry no sessionID.
    const typeLevelProbe = () => {
      // @ts-expect-error quota options cannot carry their own sessionID
      void readBackendState(backendCtx(host), { sessionID: SESSION_ID, quota: { sessionID: "ses_other" } });
    };
    expect(typeof typeLevelProbe).toBe("function");

    const request = {
      sessionID: SESSION_ID,
      quota: { nowMs: NOW_MS, sessionID: "ses_other", signal: evil.signal },
    } as unknown as ReadBackendStateRequest;
    const result = await readBackendState(backendCtx(host), request);

    expect(result.ok).toBe(true);
    if (result.ok && "ok" in result.quota && result.quota.ok) {
      expect(result.quota.requested.sessionID).toBe(SESSION_ID);
      expect(result.quota.snapshot.sessionID).toBe(SESSION_ID);
    } else {
      throw new Error("expected quota to use the unified session and signal");
    }
    expect(result.ok && result.slim.ok).toBe(true);
    expect(host.rpcAttemptsFor("slkiser.opencode-quota.snapshot")).toBe(1);
  });

  test("session mismatch fails concisely and sends no RPC", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    host.session = makeSession({ id: "ses_other" });

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      quota: { nowMs: NOW_MS },
    });

    expect(result).toEqual({ ok: false, reason: "mismatch" });
    expect(host.counters()).toEqual({ ...ZERO_COUNTERS, get: 1 });
  });

  test("session failure is concise and leaks no raw error", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    host.get = async () => {
      host.getCalls += 1;
      throw new Error("secret-runtime-detail");
    };

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      quota: { nowMs: NOW_MS },
    });

    expect(result).toEqual({ ok: false, reason: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("secret-runtime-detail");
    expect(host.counters()).toEqual({ ...ZERO_COUNTERS, get: 1 });
  });

  test("an already-aborted signal fails before the session read and sends no RPC", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const controller = new AbortController();
    controller.abort();

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      signal: controller.signal,
      quota: { nowMs: NOW_MS },
    });

    expect(result).toEqual({ ok: false, reason: "aborted" });
    expect(host.counters()).toEqual(ZERO_COUNTERS);
  });

  test("cancellation during the session read sends no RPC even if the host returns the session", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const controller = new AbortController();
    host.get = async () => {
      host.getCalls += 1;
      controller.abort();
      return host.session;
    };

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      signal: controller.signal,
      quota: { nowMs: NOW_MS },
    });

    expect(result).toEqual({ ok: false, reason: "aborted" });
    expect(host.counters()).toEqual({ ...ZERO_COUNTERS, get: 1 });
  });

  test("cancellation during the component reads surfaces as concise aborted items", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    const controller = new AbortController();
    host.handlers.set("oh-my-opencode-slim.session-preset.v1.read", (input) => {
      controller.abort();
      return { ...host.slimState, sessionID: (input as { sessionID?: string })?.sessionID ?? SESSION_ID };
    });

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      signal: controller.signal,
      quota: { nowMs: NOW_MS },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.slim).toEqual({ ok: false, reason: "aborted" });
      expect(result.dcp.status).toEqual({ ok: false, reason: "aborted" });
      expect(result.dcp.snapshot).toEqual({ ok: false, reason: "aborted" });
      expect(result.quota).toEqual({ ok: false, reason: "aborted" });
      expect(result.session.id).toBe(SESSION_ID);
    }
    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 0, "dcp.status": 0, "dcp.snapshot": 0,
    });
  });

  test("component failures stay local, concise and leak no preset, snapshot or cause", async () => {
    const host = new SyntheticHost();
    host.registerDefaults();
    host.handlers.set("oh-my-opencode-slim.session-preset.v1.read", () => ({
      ...host.slimState,
      sessionID: "ses_other",
    }));
    host.handlers.set("dcp.status", () => {
      throw { type: "rpc.method_not_found", message: "secret-status-detail" };
    });
    host.handlers.set("dcp.snapshot", () => ({
      manualMode: false,
      canCompress: "yes",
    }));
    host.handlers.set("slkiser.opencode-quota.snapshot", (input) => ({
      snapshot: freshQuotaSnapshot(
        (input as { sessionID?: string })?.sessionID ?? SESSION_ID,
        NOW_MS - 301_000,
      ),
    }));

    const result = await readBackendState(backendCtx(host), {
      sessionID: SESSION_ID,
      quota: { nowMs: NOW_MS },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session.id).toBe(SESSION_ID);
      expect(result.slim).toEqual({ ok: false, reason: "mismatch" });
      expect(result.dcp.status).toEqual({ ok: false, reason: "method_not_found" });
      expect(result.dcp.snapshot).toEqual({ ok: false, reason: "invalid_output" });
      expect(result.quota).toEqual({ ok: false, reason: "stale" });
    }
    expect(JSON.stringify(result)).not.toContain("secret-status-detail");
    expect(host.counters()).toEqual({
      get: 1, switch: 0, hook: 0,
      "slim.read": 1, "slim.apply": 0,
      "quota.snapshot": 1, "dcp.status": 1, "dcp.snapshot": 1,
    });
  });

  test("malformed runtime envelopes fail concisely before any call", async () => {
    const cases: Array<unknown> = [
      null,
      { sessionID: SESSION_ID, signal: {} },
      { sessionID: SESSION_ID, quota: null },
      { sessionID: SESSION_ID, quota: "yes" },
      { sessionID: "   " },
    ];
    for (const request of cases) {
      const host = new SyntheticHost();
      host.registerDefaults();
      const result = await readBackendState(
        backendCtx(host),
        request as ReadBackendStateRequest,
      );
      expect(result).toEqual({ ok: false, reason: "invalid_input" });
      expect(host.counters()).toEqual(ZERO_COUNTERS);
    }
  });
});
