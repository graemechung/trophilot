import { expect, test } from "bun:test";
import { controlSessionIDSchema, type RuntimeContext } from "../src/control-contract";
import type { SessionInfo } from "../src/host";
import { parsePresetConfig } from "../src/presets";
import { QUOTA_RPC_ID } from "../src/quota";
import { classifySession, createRuntime } from "../src/runtime";
import { slimSessionPresetRpcID } from "../src/slim";

const id = "ses_test";
const key = `trophilot.v1.auto.${id}`;
const once = { action: "apply-once" } as const;
const preview = { action: "preview" } as const;
const status = { action: "status" } as const;
// Trusted, correlated callers only: opt the runtime into status evidence.
const inspect = { evidence: true } as const;
const start = Date.parse("2026-12-23T16:59:30Z");

// Policy v2: a fixed zhipu-led default and an explicit gpt-led rule. The Slim
// names ("base", "fast") are mappings, never decision presets.
const teams = {
  base: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } },
  fast: {
    deep: { model: "openai/gpt-5.2", variant: "high" },
    coordinator: { model: "openai/gpt-5.2", variant: "high" },
  },
};

function policy(auto: boolean, quota: boolean) {
  const config = parsePresetConfig(JSON.stringify({
    version: 2, auto,
    presets: {
      default: { slim: "base", roles: teams.base },
      "gpt-led": { slim: "fast", roles: teams.fast },
    },
    maxAgeMs: 1000,
    rules: [{
      preset: "gpt-led",
      time: { timeZone: "UTC", start: 540, end: 1020 },
      quota: quota ? { providerId: "openai", rowId: "openai.week", minPercentRemaining: 20 } : undefined,
    }],
  }));
  if (!config) throw new Error("invalid fixture");
  return config;
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

// What Slim reports for the team: complete, absent, or a wrong variant.
type Team = boolean | "variant";

function fixture(
  auto = false,
  quota = false,
  timeoutMs = 500,
  session: { parentID?: string | null; model?: object } = {},
) {
  const config = policy(auto, quota);
  const timers = new Map<() => void, number>();
  const storage = new Map<string, unknown>();
  const calls: string[] = [];
  const applied: string[] = [];
  const fake = {
    now: start, percent: 50, preset: "private", bound: true, mismatch: false,
    session: { ...session } as { parentID?: string | null; model?: object },
    team: true as Team, receipt: true as Team, readback: true as Team,
    read: async () => {}, apply: async () => {}, save: async () => {},
    verify: async () => {}, load: async () => {}, quota: async () => {},
  };
  const state = (sessionID: string, presetName: string, team: Team) => {
    const roles: Record<string, { model: string; variant: string }> = teams[presetName as keyof typeof teams] ?? {};
    return {
      sessionID, affects: "future-children-only",
      status: fake.bound ? "bound" : "unbound",
      presetName: fake.bound ? presetName : null,
      ...(team === false || !fake.bound ? {} : { team: {
        agentModels: Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, r.model])),
        agentVariants: Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, team === "variant" ? "low" : r.variant])),
        inheritance: {},
      } }),
    };
  };
  const ctx = {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        await fake.verify();
        return { id: fake.mismatch ? "other" : sessionID, ...fake.session };
      },
    },
    storage: {
      async get(k: string) {
        await fake.load();
        return storage.get(k);
      },
      async set(k: string, value: boolean) {
        calls.push("save");
        await fake.save();
        storage.set(k, value);
      },
    },
    rpc(def: { id: string }) {
      if (def.id === QUOTA_RPC_ID) return {
        async snapshot({ sessionID }: { sessionID: string }) {
          calls.push("quota");
          await fake.quota();
          return { snapshot: {
            sessionID, version: 6, resetNotices: [], serverId: "private",
            generatedAtMs: fake.now, revision: 0,
            providers: [{
              providerId: "openai", label: "private", okAtMs: fake.now, refreshing: false,
              rows: [{
                id: "openai.week", providerId: "openai", label: "private", type: "quota",
                method: "remote_api", authority: "provider_reported", prominence: "primary",
                percentRemaining: fake.percent,
              }],
            }],
          } };
        },
      };
      if (def.id !== slimSessionPresetRpcID) throw new Error("unexpected RPC");
      return {
        async read({ sessionID }: { sessionID: string }) {
          calls.push("read");
          await fake.read();
          // A read after a write is the independent read-back.
          return state(sessionID, fake.preset, applied.length > 0 ? fake.readback : fake.team);
        },
        async apply({ sessionID, presetName }: { sessionID: string; presetName: string }) {
          calls.push("apply");
          applied.push(sessionID);
          await fake.apply();
          fake.preset = presetName;
          fake.bound = true;
          return state(sessionID, presetName, fake.receipt);
        },
      };
    },
  } as unknown as RuntimeContext;
  const runtime = createRuntime(ctx, config, {
    now: () => fake.now, timeoutMs,
    schedule(callback, delay) {
      timers.set(callback, delay);
      return () => { timers.delete(callback); };
    },
  });
  async function tick() {
    const [[callback, delay]] = [...timers];
    timers.delete(callback);
    fake.now += delay;
    callback();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { runtime, fake, calls, applied, timers, storage, tick, ctx };
}
type Fake = ReturnType<typeof fixture>["fake"];

test("preview has no persistent or scheduling effects; once ignores auto and verifies the write", async () => {
  const { runtime, calls, timers, storage } = fixture();
  await runtime.activity(id);
  expect(calls).toEqual([]);
  const prior = await runtime.control(id, status);
  expect((await runtime.control(id, preview)).decision.preset).toBe("gpt-led");
  expect(await runtime.control(id, status)).toEqual(prior);
  expect(storage.size + timers.size).toBe(0);
  expect((await runtime.control(id, once)).decision.result).toBe("applied");
  expect((await runtime.control(id, once)).decision.result).toBe("unchanged");
  expect(calls).toEqual(["read", "read", "apply", "read", "read"]);
});

test("strict per-session overrides persist and disabling cancels minute polling", async () => {
  const { runtime, calls, timers, storage, tick } = fixture();
  await runtime.control(id, { action: "auto", enabled: true });
  expect(storage.get(key)).toBe(true);
  expect((await runtime.control("other", status)).enabled).toBe(false);
  await Promise.all([runtime.activity(id), runtime.activity(id)]);
  expect(calls).toEqual(["save", "read", "apply", "read"]);
  expect([...timers.values()]).toEqual([30_000]);
  await tick();
  expect((await runtime.control(id, status)).recent[0].preset).toBe("default");
  expect([...timers.values()]).toEqual([60_000]);
  await runtime.control(id, { action: "auto", enabled: false });
  expect(storage.get(key)).toBe(false);
  expect(timers.size).toBe(0);
});

test("quota is reread on wakes; dispose cancels polling and rejects new work", async () => {
  const { runtime, calls, timers, tick, fake } = fixture(true, true);
  fake.now -= 120_000;
  await runtime.activity(id);
  expect(fake.preset).toBe("fast");
  fake.percent = 5;
  await tick();
  expect(fake.preset).toBe("base");
  expect(calls.filter(c => c === "quota")).toHaveLength(2);
  runtime.dispose();
  expect(timers.size).toBe(0);
  expect((await runtime.control(id, once)).decision.result).toBe("hold");
});

test("unverified session, malformed override and absent configuration cannot authorize writes", async () => {
  const { runtime, fake, calls, timers, storage, ctx } = fixture(true);
  fake.mismatch = true;
  await runtime.control(id, once);
  await runtime.control(id, { action: "auto", enabled: true });
  fake.mismatch = false;
  storage.set(key, "true");
  await runtime.activity(id);
  await runtime.control(id, once);
  storage.set(key, true);
  await createRuntime(ctx, undefined).control(id, once);
  expect(calls).toEqual([]);
  expect(timers.size).toBe(0);
});

for (const quota of [false, true]) {
  test(`recheck ${quota ? "quota freshness" : "time window"} after pre-read`, async () => {
    const { runtime, fake, calls } = fixture(true, quota);
    fake.read = async () => { fake.now += quota ? 1001 : 30_000; };
    expect((await runtime.control(id, once)).decision.result).toBe("hold");
    expect(calls).not.toContain("apply");
  });
}

test("disable supersedes in-flight activity, even if the pre-read ignores abort", async () => {
  const { runtime, fake, calls, timers } = fixture(true);
  const entered = gate(), blocked = gate();
  fake.read = () => { entered.release(); return blocked.wait; };
  const running = runtime.activity(id);
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: false });
  blocked.release();
  await running;
  expect(calls).toEqual(["read", "save"]);
  expect(timers.size).toBe(0);
});

test("a late pre-read cannot advance to apply after timeout", async () => {
  const { runtime, fake, calls } = fixture(false, false, 30);
  const blocked = gate();
  fake.read = () => blocked.wait;
  expect((await runtime.control(id, once)).decision.reason).toBe("timeout");
  blocked.release();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(calls).toEqual(["read"]);
});

test("a synchronous peer that stalls the timer cannot beat the monotonic deadline", async () => {
  const { runtime, fake, calls } = fixture(false, false, 30);
  fake.read = async () => {
    const until = performance.now() + 40;
    while (performance.now() < until) { /* deliberately block timer dispatch */ }
  };
  expect((await runtime.control(id, once)).decision.reason).toBe("timeout");
  expect(calls).toEqual(["read"]);
});

test("a minute wake during pre-read runs the new decision immediately after settlement", async () => {
  const { runtime, fake, calls, timers, tick } = fixture(true);
  const entered = gate(), blocked = gate();
  fake.read = () => { entered.release(); return blocked.wait; };
  const running = runtime.activity(id);
  await entered.wait;
  await tick();
  expect(calls).toEqual(["read"]);
  blocked.release();
  await running;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(fake.preset).toBe("base");
  expect(calls).toEqual(["read", "read", "apply", "read"]);
  expect([...timers.values()]).toEqual([60_000]);
});

test("a wake queued behind a timed-out apply waits for real settlement", async () => {
  const { runtime, fake, calls, tick } = fixture(true, false, 30);
  const blocked = gate();
  fake.apply = () => blocked.wait;
  await runtime.activity(id);
  await tick();
  expect(calls).toEqual(["read", "apply", "read"]);
  blocked.release();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(fake.preset).toBe("base");
  expect(calls).toEqual(["read", "apply", "read", "read", "apply", "read"]);
});

test("a disable during apply cannot be superseded by a late receipt", async () => {
  const { runtime, fake, timers, storage } = fixture(true);
  const entered = gate(), blocked = gate();
  fake.apply = () => { entered.release(); return blocked.wait; };
  const running = runtime.activity(id);
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: false });
  blocked.release();
  await running;
  expect(storage.get(key)).toBe(false);
  expect(timers.size).toBe(0);
  const result = await runtime.control(id, status);
  expect(result.enabled).toBe(false);
  expect(result.recent.map(d => d.reason)).toEqual(["auto disabled"]);
});

test("a matching readback cannot validate quota that expired during the write", async () => {
  const { runtime, fake, calls } = fixture(false, true);
  fake.apply = async () => { fake.now += 1001; };
  expect((await runtime.control(id, once)).decision.result).toBe("failed");
  expect(calls).toEqual(["quota", "read", "apply", "read"]);
});

for (const cancel of [false, true]) {
  test(`${cancel ? "cancellation" : "timeout"} cannot unlock a pending apply`, async () => {
    const { runtime, fake, calls } = fixture(false, false, 30);
    const entered = gate(), blocked = gate();
    fake.apply = () => { entered.release(); return blocked.wait; };
    const controller = new AbortController();
    const running = runtime.control(id, once, controller.signal);
    await entered.wait;
    if (cancel) controller.abort();
    expect((await running).decision.result).not.toBe("applied");
    expect((await runtime.control(id, once)).decision.result).toBe("hold");
    expect(calls).toEqual(["read", "apply", "read"]);
    blocked.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await runtime.control(id, once)).decision.result).toBe("unchanged");
  });
}

for (const timeout of [false, true]) {
  test(`disable wins behind ${timeout ? "timed-out" : "pending"} enable without overlapping writes`, async () => {
    const { runtime, fake, calls, storage, timers } = fixture(true, false, 30);
    const entered = gate(), blocked = gate(), disabling = gate(), finish = gate();
    let saving = 0, peak = 0;
    fake.save = async () => {
      peak = Math.max(peak, ++saving);
      if (!storage.has(key)) {
        entered.release();
        await blocked.wait;
      } else {
        disabling.release();
        await finish.wait;
      }
      saving--;
    };
    const enable = runtime.control(id, { action: "auto", enabled: true });
    await entered.wait;
    if (timeout) expect((await enable).decision.reason).toBe("timeout");
    await runtime.control(id, { action: "auto", enabled: false });
    await runtime.control(id, { action: "auto", enabled: false });
    await runtime.activity(id);
    expect(calls).toEqual(["save"]);
    blocked.release();
    await enable;
    await disabling.wait;
    expect(storage.get(key)).toBe(true);
    expect((await runtime.control(id, status)).enabled).toBe(false);
    await runtime.activity(id);
    expect(timers.size).toBe(0);
    finish.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    await runtime.activity(id);
    expect(storage.get(key)).toBe(false);
    expect(peak).toBe(1);
    expect(calls).toEqual(["save", "save"]);
    expect(timers.size).toBe(0);
  });
}

test("disable while enable is verifying prevents even a transient enable write", async () => {
  const { runtime, fake, storage, timers, calls } = fixture(true);
  const entered = gate(), blocked = gate();
  fake.verify = () => { entered.release(); return blocked.wait; };
  const enabling = runtime.control(id, { action: "auto", enabled: true });
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: false });
  blocked.release();
  await enabling;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(storage.get(key)).toBe(false);
  expect(calls).toEqual(["save"]);
  expect(timers.size).toBe(0);
});

test("dispose cancels deferred work even when the outstanding save later settles", async () => {
  const { runtime, fake, calls, timers } = fixture();
  const entered = gate(), blocked = gate();
  fake.save = () => { entered.release(); return blocked.wait; };
  const enable = runtime.control(id, { action: "auto", enabled: true });
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: false });
  runtime.dispose();
  blocked.release();
  await enable;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(calls).toEqual(["save"]);
  expect(timers.size).toBe(0);
});

test("a root that loses its proof during the final setting read is not reported unchanged", async () => {
  const { runtime, fake, calls, applied } = fixture();
  fake.preset = "fast";
  let loads = 0;
  // The final setting read is where the binding stops proving the target.
  fake.load = async () => { if (loads++ === 1) fake.team = false; };
  expect(await runtime.control(id, once)).toMatchObject({
    decision: { result: "failed", reason: "evidence mismatch" },
  });
  expect(calls).toEqual(["read"]);
  expect(applied).toEqual([]);
});

test("a root that becomes a same-name mismatch during the final setting read is not written over", async () => {
  const { runtime, fake, calls, applied } = fixture();
  fake.preset = "private";
  let loads = 0;
  fake.load = async () => {
    if (loads++ === 1) {
      fake.preset = "fast";
      fake.team = false;
    }
  };
  expect(await runtime.control(id, once)).toMatchObject({
    decision: { result: "failed", reason: "evidence mismatch" },
  });
  expect(calls).toEqual(["read"]);
  expect(applied).toEqual([]);
});

test("a root switch reads its proof after the final setting read and next to the write", async () => {
  const { runtime, fake, calls, applied } = fixture();
  const order: string[] = [];
  fake.load = async () => { order.push("load"); };
  fake.read = async () => { order.push("read"); };
  fake.apply = async () => { order.push("apply"); };
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "applied" } });
  expect(order).toEqual(["load", "load", "read", "apply", "read"]);
  expect(calls).toEqual(["read", "apply", "read"]);
  expect(applied).toEqual([id]);
});

test("a disable landing in a root's final read still prevents the write", async () => {
  const { runtime, fake, calls, timers, storage } = fixture(true);
  const entered = gate(), blocked = gate();
  let loads = 0;
  fake.load = async () => { loads += 1; };
  fake.read = () => { entered.release(); return blocked.wait; };
  const running = runtime.activity(id);
  await entered.wait;
  // The setting was already re-read when this, the last read before a write, began.
  expect(loads).toBe(2);
  await runtime.control(id, { action: "auto", enabled: false });
  blocked.release();
  await running;
  expect(calls).toEqual(["read", "save"]);
  expect(storage.get(key)).toBe(false);
  expect(timers.size).toBe(0);
});

test("a failure rechecking storage before apply denies the write but retains the next wake", async () => {
  const { runtime, fake, timers, calls, tick } = fixture(true);
  await runtime.activity(id);
  let reads = 0;
  fake.load = async () => {
    if (++reads === 2) throw new Error("private");
  };
  await tick();
  // The storage recheck precedes the final Slim read, so its failure denies
  // the write before that read: the wake adds no call, but polling is retained.
  expect(calls).toEqual(["read", "apply", "read"]);
  expect([...timers.values()]).toEqual([60_000]);
  await tick();
  expect(fake.preset).toBe("base");
});

for (const stage of ["verify", "load"] as const) {
  test(`minute polling recovers after transient ${stage} failure and stops on verified disable`, async () => {
    const { runtime, fake, timers, calls, storage, tick } = fixture(true);
    await runtime.activity(id);
    fake[stage] = async () => { throw new Error("private"); };
    await tick();
    expect(calls).toEqual(["read", "apply", "read"]);
    expect([...timers.values()]).toEqual([60_000]);
    fake[stage] = async () => {};
    await tick();
    expect(fake.preset).toBe("base");
    expect([...timers.values()]).toEqual([60_000]);
    storage.set(key, false);
    await tick();
    expect(timers.size).toBe(0);
  });
}

test("readback mismatch and thrown RPC details are redacted from bounded, isolated history", async () => {
  const { runtime, fake, calls } = fixture();
  fake.read = async () => { fake.preset = "private"; };
  expect((await runtime.control(id, once)).decision.result).toBe("failed");
  fake.apply = async () => { throw new Error("private"); };
  for (let i = 0; i < 12; i++) await runtime.control(id, once);
  expect(calls.slice(-3)).toEqual(["read", "apply", "read"]);
  const result = await runtime.control(id, status);
  expect(result.recent).toHaveLength(10);
  expect(JSON.stringify(result)).not.toContain("private");
  result.recent[0].reason = "private";
  expect(JSON.stringify(await runtime.control(id, status))).not.toContain("private");
  expect((await runtime.control("other", status)).recent).toEqual([]);
});

test("tracked sessions and their wakeups are bounded", async () => {
  const { runtime, timers } = fixture(true);
  for (let i = 0; i < 70; i++) await runtime.activity(`ses_${i}`);
  expect(timers.size).toBe(64);
  runtime.dispose();
  expect(timers.size).toBe(0);
});

test("a decision preset is always the logical policy name and applies through its mapped Slim preset", async () => {
  const { runtime, fake, calls } = fixture();
  const applied = await runtime.control(id, once);
  expect(applied.decision).toMatchObject({ result: "applied", reason: "rule matched", preset: "gpt-led" });
  expect(JSON.stringify(applied)).not.toMatch(/fast|base|zhipu|openai|gpt-5/);
  expect(fake.preset).toBe("fast");
  fake.now += 30_000;
  expect(await runtime.control(id, once)).toMatchObject({
    decision: { result: "applied", reason: "fallback", preset: "default" },
  });
  expect(fake.preset).toBe("base");
  expect(calls).toEqual(["read", "apply", "read", "read", "apply", "read"]);
});

test("an unbound child blocks apply-once, preview and activity: no write, no continuation", async () => {
  const { runtime, fake, calls, applied, storage, timers } = fixture(true, false, 500, { parentID: "ses_parent" });
  fake.bound = false;
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "child unbound" } });
  expect(await runtime.control(id, preview)).toMatchObject({ decision: { result: "hold", reason: "child unbound" } });
  await runtime.activity(id);
  expect(calls).toEqual(["read", "read", "read"]);
  expect(applied).toEqual([]);
  expect(storage.size + timers.size).toBe(0);
});

test("a child preview as the very first control works on its own, with no tracked session", async () => {
  for (const [bound, preset, team, reads, decision] of [
    [false, "private", true, 1, { result: "hold", reason: "child unbound" }],
    [true, "private", true, 1, { result: "hold", reason: "child bound" }],
    [true, "fast", false, 1, { result: "failed", reason: "evidence mismatch" }],
    [true, "base", true, 2, { result: "selected", preset: "gpt-led" }],
    [true, "fast", true, 2, { result: "unchanged", preset: "gpt-led" }],
  ] as const) {
    const { runtime, fake, calls, applied, storage, timers } = fixture(true, false, 500, { parentID: "ses_parent" });
    fake.bound = bound;
    fake.preset = preset;
    fake.team = team;
    expect(await runtime.control(id, preview)).toMatchObject({ decision });
    expect(calls).toEqual(Array<string>(reads).fill("read"));
    expect(applied).toEqual([]);
    expect(storage.size + timers.size).toBe(0);
  }
});

test("a child bound to a configured mapping fails closed without its exact roles and is unchanged with them", async () => {
  const { runtime, fake, calls, applied, timers } = fixture(true, false, 500, { parentID: "ses_parent" });
  fake.preset = "fast";
  fake.team = false;
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
  fake.team = "variant";
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
  expect(calls).toEqual(["read", "read"]);
  fake.team = true;
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "unchanged", preset: "gpt-led" } });
  expect(await runtime.control(id, preview)).toMatchObject({ decision: { result: "unchanged", preset: "gpt-led" } });
  await runtime.activity(id);
  // A proven child is read twice per control: its own binding, then the pre-read.
  expect(calls).toEqual(Array<string>(8).fill("read"));
  expect(applied).toEqual([]);
  // A proven child keeps its minute polling, exactly as a root does.
  expect(timers.size).toBe(1);
});

test("a child bound to a preset the policy does not map is held, never rebound", async () => {
  const { runtime, fake, calls, applied, storage, timers } = fixture(true, false, 500, { parentID: "ses_parent" });
  fake.preset = "private";
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "child bound" } });
  expect(await runtime.control(id, preview)).toMatchObject({ decision: { result: "hold", reason: "child bound" } });
  await runtime.activity(id);
  expect(calls).toEqual(["read", "read", "read"]);
  expect(applied).toEqual([]);
  expect(storage.size + timers.size).toBe(0);
});

test("a bound child switches its own future team once its binding is proven, never its parent", async () => {
  const parent = "ses_parent";
  const { runtime, fake, calls, applied } = fixture(false, false, 500, { parentID: parent });
  fake.preset = "base";
  const switched = await runtime.control(id, once);
  expect(switched.decision).toMatchObject({ result: "applied", reason: "rule matched", preset: "gpt-led" });
  // Only the child's own session was named, and only for its future children.
  expect(applied).toEqual([id]);
  expect(JSON.stringify(switched)).not.toContain(parent);
  expect(fake.preset).toBe("fast");
  expect(calls).toEqual(["read", "read", "apply", "read"]);
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "unchanged", preset: "gpt-led" } });
});

test("a child's switch needs the same receipt and read-back proof as a root's", async () => {
  for (const [stage, reason] of [["receipt", "apply unconfirmed"], ["readback", "readback mismatch"]] as const) {
    for (const team of [false, "variant"] as const) {
      const { runtime, fake, calls, applied } = fixture(false, false, 500, { parentID: "ses_parent" });
      fake.preset = "base";
      fake[stage] = team;
      expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason } });
      expect(calls).toEqual(["read", "read", "apply", "read"]);
      expect(applied).toEqual([id]);
    }
  }
});

test("a child still revalidates a moved decision instead of reporting unchanged", async () => {
  const { runtime, fake, calls, applied } = fixture(true, false, 500, { parentID: "ses_parent" });
  fake.preset = "fast";
  // The child's binding passes its check; the decision moves before the pre-read.
  let reads = 0;
  fake.read = async () => { if (reads++ === 1) fake.now += 30_000; };
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "decision expired" } });
  expect(calls).toEqual(["read", "read"]);
  expect(applied).toEqual([]);
});

test("a child whose binding moves between its check and the write is stopped before any apply", async () => {
  const moves: [move: (fake: Fake) => void, decision: { result: string; reason: string }][] = [
    [fake => { fake.bound = false; }, { result: "hold", reason: "child unbound" }],
    [fake => { fake.preset = "private"; }, { result: "hold", reason: "child bound" }],
    [fake => { fake.preset = "fast"; fake.team = false; }, { result: "failed", reason: "evidence mismatch" }],
  ];
  for (const [move, decision] of moves) {
    const { runtime, fake, calls, applied } = fixture(false, false, 500, { parentID: "ses_parent" });
    fake.preset = "base";
    // The first read passes the check; the binding moves before the pre-read.
    let reads = 0;
    fake.read = async () => { if (reads++ === 1) move(fake); };
    expect(await runtime.control(id, once)).toMatchObject({ decision });
    expect(calls).toEqual(["read", "read"]);
    expect(applied).toEqual([]);
  }
});

test("a child's binding is read after the final setting read, next to the write", async () => {
  const moves: [move: (fake: Fake) => void, decision: { result: string; reason: string }][] = [
    [fake => { fake.bound = false; }, { result: "hold", reason: "child unbound" }],
    [fake => { fake.preset = "private"; }, { result: "hold", reason: "child bound" }],
    [fake => { fake.preset = "fast"; fake.team = false; }, { result: "failed", reason: "evidence mismatch" }],
  ];
  // The child passes its first check. Its binding moves during the setting
  // re-read that precedes the write: that must still be seen before any apply.
  for (const [move, decision] of moves) {
    const { runtime, fake, calls, applied, timers } = fixture(false, false, 500, { parentID: "ses_parent" });
    fake.preset = "base";
    let loads = 0;
    fake.load = async () => { if (loads++ === 1) move(fake); };
    expect(await runtime.control(id, once)).toMatchObject({ decision });
    expect(calls).toEqual(["read", "read"]);
    expect(applied).toEqual([]);
    expect(timers.size).toBe(0);
  }
  // The order itself: for a child the binding read is the last await before
  // the apply, and no setting read follows it.
  const { runtime, fake, calls, applied } = fixture(false, false, 500, { parentID: "ses_parent" });
  fake.preset = "base";
  const order: string[] = [];
  fake.load = async () => { order.push("load"); };
  fake.read = async () => { order.push("read"); };
  fake.apply = async () => { order.push("apply"); };
  expect((await runtime.control(id, once)).decision.result).toBe("applied");
  expect(order).toEqual(["load", "read", "load", "read", "apply", "read"]);
  expect(calls).toEqual(["read", "read", "apply", "read"]);
  expect(applied).toEqual([id]);
});

test("an unbound child is judged before quota: it keeps its own reason and polling ends", async () => {
  const { runtime, fake, calls, applied, timers } = fixture(true, true, 500, { parentID: "ses_parent" });
  fake.bound = false;
  fake.quota = async () => { throw new Error("private"); };
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "child unbound" } });
  await runtime.activity(id);
  expect(calls).toEqual(["read", "read"]);
  expect(applied).toEqual([]);
  expect(timers.size).toBe(0);
  // Status agrees: the child's own reason decides apply, the quota hold sits beside it.
  expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
    evidence: {
      session: "child", slim: { status: "unbound" }, target: null, hold: "quota unavailable",
      apply: { eligible: false, reason: "unbound child" },
    },
  });
});

test("a proven child is held by quota like a root and keeps polling through it", async () => {
  const { runtime, fake, calls, applied, timers } = fixture(true, true, 500, { parentID: "ses_parent" });
  fake.preset = "fast";
  fake.quota = async () => { throw new Error("private"); };
  await runtime.activity(id);
  expect((await runtime.control(id, status)).recent[0]).toMatchObject({ result: "hold", reason: "quota unavailable" });
  expect(calls).toEqual(["read", "quota"]);
  expect(applied).toEqual([]);
  expect(timers.size).toBe(1);
});

test("a preview never stops polling or writes, even once the child became blocked", async () => {
  const { runtime, fake, calls, applied, storage, timers } = fixture(true, false, 500, { parentID: "ses_parent" });
  fake.preset = "fast";
  await runtime.activity(id);
  expect(timers.size).toBe(1);
  fake.bound = false;
  expect(await runtime.control(id, preview)).toMatchObject({ decision: { result: "hold", reason: "child unbound" } });
  expect(timers.size).toBe(1);
  expect(applied).toEqual([]);
  expect(storage.size).toBe(0);
  expect(calls).toEqual(["read", "read", "read"]);
  // Only a control that is not read-only ends the continuation.
  await runtime.activity(id);
  expect(timers.size).toBe(0);
});

test("a session that is neither root nor child is never written, not even its auto setting", async () => {
  for (const parentID of ["", "  ", id, "x".repeat(257), null]) {
    const { runtime, calls, applied, storage, timers } = fixture(true, false, 500, { parentID });
    expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "hold", reason: "invalid session" } });
    expect(await runtime.control(id, { action: "auto", enabled: true })).toMatchObject({
      decision: { result: "hold", reason: "invalid session" },
    });
    await runtime.activity(id);
    expect(calls).toEqual([]);
    expect(applied).toEqual([]);
    expect(storage.size + timers.size).toBe(0);
    // Status stays available and reports the classification.
    expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
      decision: { result: "hold", reason: "auto enabled" },
      evidence: {
        session: "invalid", model: null, slim: { status: "unavailable" }, roles: null,
        target: null, hold: null, apply: { eligible: false, reason: "invalid" },
      },
    });
  }
});

test("a root already bound to the mapped preset fails closed without complete evidence", async () => {
  const { runtime, fake, calls, applied } = fixture();
  fake.preset = "fast";
  fake.team = false;
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
  fake.team = "variant";
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
  expect(await runtime.control(id, preview)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
  expect(calls).toEqual(["read", "read", "read"]);
  expect(applied).toEqual([]);
});

test("the receipt and the independent read-back each need every critical role", async () => {
  const cases = [["receipt", "apply unconfirmed"], ["readback", "readback mismatch"]] as const;
  for (const [stage, reason] of cases) {
    for (const team of [false, "variant"] as const) {
      const { runtime, fake, calls } = fixture();
      fake[stage] = team;
      expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason } });
      // An ambiguous or unconfirmed write is still observed, never repeated.
      expect(calls).toEqual(["read", "apply", "read"]);
    }
  }
});

test("status evidence is opt-in and read-only; plain status stays free of extra reads", async () => {
  const { runtime, calls, storage, timers } = fixture(true);
  const plain = await runtime.control(id, status);
  expect(plain).not.toHaveProperty("evidence");
  expect((await runtime.control(id, preview)).decision.preset).toBe("gpt-led");
  expect((await runtime.control(id, once)).decision.result).toBe("applied");
  expect(calls).toEqual(["read", "read", "apply", "read"]);
  expect(await runtime.control(id, status, undefined, { evidence: false })).not.toHaveProperty("evidence");
  expect(calls).toHaveLength(4);
  expect((await runtime.control(id, status, undefined, inspect)).evidence).toMatchObject({ session: "root" });
  expect(calls.slice(4)).toEqual(["read"]);
  expect(storage.size + timers.size).toBe(0);
});

test("status evidence reports the current native model apart from the binding and its critical roles", async () => {
  const { runtime, fake } = fixture(true, false, 500, { model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" } });
  const evidence = async () => (await runtime.control(id, status, undefined, inspect)).evidence!;
  expect(await evidence()).toEqual({
    session: "root",
    model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" },
    slim: { status: "bound", presetName: "private" },
    roles: [
      { role: "deep", status: "missing", expected: { model: "openai/gpt-5.2", variant: "high" }, observed: { model: null, variant: null } },
      { role: "coordinator", status: "missing", expected: { model: "openai/gpt-5.2", variant: "high" }, observed: { model: null, variant: null } },
    ],
    target: { preset: "gpt-led", reason: "rule matched", slim: "fast" },
    hold: null,
    apply: { eligible: true },
  });
  fake.preset = "fast";
  fake.team = "variant";
  expect((await evidence()).roles).toEqual([
    { role: "deep", status: "mismatch", expected: { model: "openai/gpt-5.2", variant: "high" }, observed: { model: "openai/gpt-5.2", variant: "low" } },
    { role: "coordinator", status: "mismatch", expected: { model: "openai/gpt-5.2", variant: "high" }, observed: { model: "openai/gpt-5.2", variant: "low" } },
  ]);
  fake.team = true;
  expect(await evidence()).toMatchObject({
    model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" },
    slim: { status: "bound", presetName: "fast" },
    roles: [{ role: "deep", status: "match" }, { role: "coordinator", status: "match" }],
    apply: { eligible: true },
  });
  fake.session = {};
  expect((await evidence()).model).toBeNull();
});

test("status evidence withholds unsafe values whole instead of echoing them", async () => {
  const { runtime, fake } = fixture(true, false, 500, { model: { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "private secret" } });
  const evidence = async () => JSON.stringify((await runtime.control(id, status, undefined, inspect)).evidence);
  expect(await evidence()).not.toContain("secret");
  expect((await runtime.control(id, status, undefined, inspect)).evidence!.model).toBeNull();
  fake.preset = "private secret";
  fake.session = { model: { providerID: "zhipuai-coding-plan", id: "glm-5.4" } };
  const hidden = (await runtime.control(id, status, undefined, inspect)).evidence!;
  expect(hidden.slim).toEqual({ status: "bound", presetName: null });
  expect(hidden.model).toEqual({ providerID: "zhipuai-coding-plan", id: "glm-5.4" });
  expect(JSON.stringify(hidden)).not.toContain("secret");
});

test("status evidence reports a policy hold or the fallback and withholds apply without a target", async () => {
  const { runtime, fake } = fixture(true, true);
  const evidence = async () => (await runtime.control(id, status, undefined, inspect)).evidence!;
  fake.percent = 5;
  expect(await evidence()).toMatchObject({
    target: { preset: "default", reason: "fallback", slim: "base" },
    hold: null,
    roles: [{ role: "deep", status: "missing", expected: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } }],
    apply: { eligible: true },
  });
  fake.quota = async () => { throw new Error("private"); };
  expect(await evidence()).toMatchObject({
    target: null, hold: "quota unavailable", roles: null, apply: { eligible: false, reason: "no target" },
  });
  fake.quota = async () => {};
  fake.read = async () => { fake.now += 1001; };
  // A quota that expired during the observation moved the decision: the
  // report keeps what it saw and is marked stale instead of current.
  expect(await evidence()).toMatchObject({
    target: { preset: "default", reason: "fallback", slim: "base" }, hold: null,
    apply: { eligible: false, reason: "stale" },
  });
  fake.read = async () => { throw new Error("private"); };
  expect(await evidence()).toMatchObject({
    slim: { status: "unavailable" }, roles: null, apply: { eligible: false, reason: "unavailable" },
  });
});

test("status evidence marks a report that raced a write or a moved decision as stale", async () => {
  const raced = fixture(true);
  const entered = gate(), blocked = gate();
  raced.fake.read = () => { entered.release(); return blocked.wait; };
  const pending = raced.runtime.control(id, status, undefined, inspect);
  await entered.wait;
  await raced.runtime.control(id, { action: "auto", enabled: false });
  blocked.release();
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: {
      session: "root", slim: { status: "unavailable" }, roles: null, target: null, hold: null,
      apply: { eligible: false, reason: "stale" },
    },
  });
  // A setting change during the observation withholds the whole pending
  // reply; a settled status afterwards reports normally again.
  expect((await raced.runtime.control(id, status, undefined, inspect)).evidence!.apply).toEqual({ eligible: true });

  const moved = fixture(true);
  moved.fake.read = async () => { moved.fake.now += 30_000; };
  const evidence = (await moved.runtime.control(id, status, undefined, inspect)).evidence!;
  expect(evidence.target).toEqual({ preset: "gpt-led", reason: "rule matched", slim: "fast" });
  expect(evidence.apply).toEqual({ eligible: false, reason: "stale" });
});

test("status evidence reports a pending setting as stale", async () => {
  const { runtime, fake } = fixture(true);
  const entered = gate(), blocked = gate();
  fake.save = () => { entered.release(); return blocked.wait; };
  const saving = runtime.control(id, { action: "auto", enabled: false });
  await entered.wait;
  expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: { session: "root", slim: { status: "unavailable" }, target: null, hold: null, apply: { eligible: false, reason: "stale" } },
  });
  blocked.release();
  await saving;
});

test("status started for an absent session is fenced when auto-on completes during its first setting read", async () => {
  const { runtime, fake, storage } = fixture(false);
  const entered = gate(), blocked = gate();
  let loads = 0;
  fake.load = async () => { if (loads++ === 0) { entered.release(); await blocked.wait; } };
  const pending = runtime.control(id, status, undefined, inspect);
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: true });
  expect(storage.get(key)).toBe(true);
  blocked.release();
  // The old setting read must not be reported as current once the session
  // was created and the setting changed underneath it.
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: { session: "root", slim: { status: "unavailable" }, target: null, hold: null, apply: { eligible: false, reason: "stale" } },
  });
  // Settled afterwards, normal status reports the new setting.
  expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
    enabled: true,
    decision: { result: "hold", reason: "auto enabled" },
    evidence: { apply: { eligible: true } },
  });
});

test("status evidence is fenced when auto-off completes during its Slim read", async () => {
  const { runtime, fake } = fixture(false);
  await runtime.control(id, { action: "auto", enabled: true });
  fake.preset = "fast";
  const entered = gate(), blocked = gate();
  fake.read = () => { entered.release(); return blocked.wait; };
  const pending = runtime.control(id, status, undefined, inspect);
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: false });
  blocked.release();
  // The raced observation is discarded whole: pending carries the withheld
  // shape, never the decided target/binding it happened to read.
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: {
      session: "root", slim: { status: "unavailable" }, roles: null, target: null, hold: null,
      apply: { eligible: false, reason: "stale" },
    },
  });
  fake.read = async () => {};
  expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "auto disabled" },
    evidence: { apply: { eligible: true } },
  });
});

test("status started for an absent session is fenced when auto-on completes during its evidence read", async () => {
  const { runtime, fake } = fixture(false);
  const entered = gate(), blocked = gate();
  fake.read = () => { entered.release(); return blocked.wait; };
  const pending = runtime.control(id, status, undefined, inspect);
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: true });
  blocked.release();
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: {
      session: "root", slim: { status: "unavailable" }, roles: null, target: null, hold: null,
      apply: { eligible: false, reason: "stale" },
    },
  });
  fake.read = async () => {};
  expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
    enabled: true,
    decision: { result: "hold", reason: "auto enabled" },
    evidence: { apply: { eligible: true } },
  });
});

test("status is not fenced by another session's auto change during its setting read", async () => {
  const { runtime, fake } = fixture(false);
  const entered = gate(), blocked = gate();
  let loads = 0;
  fake.load = async () => { if (loads++ === 0) { entered.release(); await blocked.wait; } };
  const pending = runtime.control(id, status, undefined, inspect);
  await entered.wait;
  await runtime.control("ses_other", { action: "auto", enabled: true });
  blocked.release();
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "auto disabled" },
    evidence: { session: "root", apply: { eligible: true } },
  });
});

test("status is fenced when its tracked session is evicted during its setting read", async () => {
  const { runtime, fake } = fixture(true);
  await runtime.activity(id);
  const entered = gate(), blocked = gate();
  let loads = 0;
  fake.load = async () => { if (loads++ === 0) { entered.release(); await blocked.wait; } };
  const pending = runtime.control(id, status, undefined, inspect);
  await entered.wait;
  for (let i = 0; i < 70; i++) await runtime.activity(`ses_${i}`);
  blocked.release();
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: { session: "root", slim: { status: "unavailable" }, target: null, apply: { eligible: false, reason: "stale" } },
  });
});

test("status started for an absent session is fenced when it is created and evicted during its setting read", async () => {
  const { runtime, fake } = fixture(false);
  const entered = gate(), blocked = gate();
  let loads = 0;
  fake.load = async () => { if (loads++ === 0) { entered.release(); await blocked.wait; } };
  const pending = runtime.control(id, status, undefined, inspect);
  await entered.wait;
  await runtime.control(id, { action: "auto", enabled: true });
  for (let i = 0; i < 70; i++) await runtime.activity(`ses_${i}`);
  blocked.release();
  // Absent at both ends of the read, but created, enabled and evicted in
  // between: the setting it started with is still not current.
  expect(await pending).toMatchObject({
    enabled: false,
    decision: { result: "hold", reason: "setting pending" },
    evidence: { session: "root", slim: { status: "unavailable" }, target: null, apply: { eligible: false, reason: "stale" } },
  });
});

test("status evidence judges a child on its own binding the way the write does", async () => {
  const { runtime, fake } = fixture(true, false, 500, { parentID: "ses_parent" });
  const evidence = async () => (await runtime.control(id, status, undefined, inspect)).evidence!;
  fake.bound = false;
  expect(await evidence()).toMatchObject({
    session: "child", slim: { status: "unbound" }, roles: null,
    target: { preset: "gpt-led", slim: "fast" }, apply: { eligible: false, reason: "unbound child" },
  });
  fake.bound = true;
  fake.preset = "private";
  expect(await evidence()).toMatchObject({
    slim: { status: "bound", presetName: "private" },
    apply: { eligible: false, reason: "child bound" },
  });
  fake.preset = "fast";
  fake.team = false;
  expect(await evidence()).toMatchObject({
    roles: [{ status: "missing" }, { status: "missing" }],
    apply: { eligible: false, reason: "evidence mismatch" },
  });
  // Proven against the default mapping: roles are reported against the
  // target they differ from, and the switch to it is offered.
  fake.preset = "base";
  fake.team = true;
  expect(await evidence()).toMatchObject({
    slim: { status: "bound", presetName: "base" },
    roles: [
      {
        role: "deep", status: "mismatch",
        expected: { model: "openai/gpt-5.2", variant: "high" },
        observed: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
      },
      { status: "missing" },
    ],
    apply: { eligible: true },
  });
  fake.preset = "fast";
  expect(await evidence()).toMatchObject({
    roles: [{ status: "match" }, { status: "match" }],
    apply: { eligible: true },
  });
});

test("status says evidence mismatch exactly when apply would fail closed", async () => {
  const { runtime, fake, calls, applied } = fixture();
  const apply = async () => (await runtime.control(id, status, undefined, inspect)).evidence!.apply;
  fake.preset = "fast";
  fake.team = false;
  expect(await apply()).toEqual({ eligible: false, reason: "evidence mismatch" });
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "failed", reason: "evidence mismatch" } });
  fake.team = "variant";
  expect(await apply()).toEqual({ eligible: false, reason: "evidence mismatch" });
  // A root bound to any other name is simply switched.
  fake.preset = "private";
  expect(await apply()).toEqual({ eligible: true });
  expect((await runtime.control(id, once)).decision.result).toBe("applied");
  expect(await apply()).toEqual({ eligible: true });
  expect(await runtime.control(id, once)).toMatchObject({ decision: { result: "unchanged", preset: "gpt-led" } });
  expect(calls).toEqual(["read", "read", "read", "read", "read", "apply", "read", "read", "read"]);
  expect(applied).toEqual([id]);
});

test("a parent ID is held to the control session ID syntax", () => {
  const session = (parentID: unknown) => ({ id, parentID }) as SessionInfo;
  expect(classifySession(session(undefined))).toBe("root");
  expect(classifySession(session("ses_parent"))).toBe("child");
  expect(classifySession(session("x".repeat(256)))).toBe("child");
  for (const parentID of ["", "  ", id, "x".repeat(257), null, 7, {}]) {
    expect(classifySession(session(parentID))).toBe("invalid");
  }
  // The bound is the control surface's own, not a second rule.
  expect(controlSessionIDSchema.safeParse("x".repeat(256)).success).toBe(true);
  expect(controlSessionIDSchema.safeParse("x".repeat(257)).success).toBe(false);
});

test("a cancelled or unverified status supplies no evidence", async () => {
  const { runtime, fake, calls } = fixture(true, true);
  const controller = new AbortController();
  controller.abort();
  expect(await runtime.control(id, status, controller.signal, inspect)).toMatchObject({
    decision: { result: "hold", reason: "cancelled" },
    evidence: { session: null, slim: { status: "unavailable" }, target: null, hold: null, apply: { eligible: false, reason: "stale" } },
  });
  fake.mismatch = true;
  expect(await runtime.control(id, status, undefined, inspect)).toMatchObject({
    decision: { result: "failed", reason: "session unavailable" },
    evidence: { session: null, slim: { status: "unavailable" }, apply: { eligible: false, reason: "stale" } },
  });
  expect(calls).toEqual([]);
});

test("a v1 policy is not compatible: status reports an invalid configuration and nothing is written", async () => {
  const { runtime, fake, calls, storage, timers, ctx } = fixture(true);
  runtime.dispose();
  const legacy = parsePresetConfig(JSON.stringify({
    version: 1, auto: true, allowedPresets: ["fast", "base"], fallback: "base", maxAgeMs: 1000, rules: [],
  }));
  expect(legacy).toBeUndefined();
  const stale = createRuntime(ctx, legacy);
  expect(await stale.control(id, status, undefined, inspect)).toMatchObject({
    decision: { result: "hold", reason: "invalid configuration" },
    evidence: { hold: "invalid configuration", apply: { eligible: false, reason: "invalid" } },
  });
  await stale.control(id, { action: "auto", enabled: true });
  expect((await stale.control(id, once)).decision.reason).toBe("invalid configuration");
  expect(calls).toEqual([]);
  expect(storage.size + timers.size).toBe(0);
});

test("evidence is detached per reply: a caller cannot corrupt a later status", async () => {
  const { runtime } = fixture(true);
  const first = (await runtime.control(id, status, undefined, inspect)).evidence!;
  first.session = "child";
  first.slim = { status: "unbound" };
  first.apply = { eligible: false, reason: "stale" };
  first.target!.slim = "private";
  const second = (await runtime.control(id, status, undefined, inspect)).evidence!;
  expect(second.session).toBe("root");
  expect(second.slim).toEqual({ status: "bound", presetName: "private" });
  expect(second.apply).toEqual({ eligible: true });
  expect(second.target).toEqual({ preset: "gpt-led", reason: "rule matched", slim: "fast" });
  second.hold = "invalid time";
  expect((await runtime.control(id, status, undefined, inspect)).evidence!.hold).toBeNull();
});
