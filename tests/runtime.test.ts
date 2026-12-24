import { expect, test } from "bun:test";
import type { RuntimeContext } from "../src/control-contract";
import { parsePresetConfig } from "../src/presets";
import { QUOTA_RPC_ID } from "../src/quota";
import { createRuntime } from "../src/runtime";
import { slimSessionPresetRpcID } from "../src/slim";

const id = "ses_test";
const key = `trophilot.v1.auto.${id}`;
const once = { action: "apply-once" } as const;
const status = { action: "status" } as const;
const start = Date.parse("2026-12-23T16:59:30Z");

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function fixture(auto = false, quota = false, timeoutMs = 500) {
  const config = parsePresetConfig(JSON.stringify({
    version: 1, auto, allowedPresets: ["fast", "base"], fallback: "base",
    maxAgeMs: 1000,
    rules: [{
      preset: "fast",
      time: { timeZone: "UTC", start: 540, end: 1020 },
      quota: quota ? { providerId: "openai", rowId: "openai.week", minPercentRemaining: 20 } : undefined,
    }],
  }));
  if (!config) throw new Error("invalid fixture");
  const timers = new Map<() => void, number>();
  const storage = new Map<string, unknown>();
  const calls: string[] = [];
  const fake = {
    now: start, percent: 50, preset: "private", mismatch: false,
    read: async () => {}, apply: async () => {}, save: async () => {},
    verify: async () => {}, load: async () => {},
  };
  const state = (sessionID: string, presetName: string) => ({
    sessionID, presetName, status: "bound", affects: "future-children-only",
  });
  const ctx = {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        await fake.verify();
        return { id: fake.mismatch ? "other" : sessionID };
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
          return state(sessionID, fake.preset);
        },
        async apply({ sessionID, presetName }: { sessionID: string; presetName: string }) {
          calls.push("apply");
          await fake.apply();
          fake.preset = presetName;
          return state(sessionID, presetName);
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
  return { runtime, fake, calls, timers, storage, tick, ctx };
}

test("preview has no persistent or scheduling effects; once ignores auto and verifies the write", async () => {
  const { runtime, calls, timers, storage } = fixture();
  await runtime.activity(id);
  expect(calls).toEqual([]);
  const prior = await runtime.control(id, status);
  expect((await runtime.control(id, { action: "preview" })).decision.preset).toBe("fast");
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
  expect((await runtime.control(id, status)).recent[0].preset).toBe("base");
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

test("a failure rechecking storage before apply denies the write but retains the next wake", async () => {
  const { runtime, fake, timers, calls, tick } = fixture(true);
  await runtime.activity(id);
  let reads = 0;
  fake.load = async () => {
    if (++reads === 2) throw new Error("private");
  };
  await tick();
  expect(calls).toEqual(["read", "apply", "read", "read"]);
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
