import { expect, expectTypeOf, test } from "bun:test";
import type { SessionModelResolve } from "@opencode/plugin/promise/session";
import {
  switchModelExplicit, type ModelRefInput, type SessionInfo,
  type SessionModelSwitcher, type SessionReader,
} from "../../src/host";
import { decideSchedule, type ScheduleInput } from "../../src/scheduling";

const sessionID = "ses_offline";
const current = { providerID: "a", id: "base" };
const next = { providerID: "b", id: "next", variant: "high" };
const input: ScheduleInput = {
  kind: "primary", now: new Date(0), timeZone: "UTC", quota: { requested: false },
  current, requestModel: current, rules: [], fallback: next,
  catalog: [{ providerID: "b", id: "next", enabled: true, variants: ["high"] }],
};

// Only this synthetic consumer has a write port. The scheduler never receives it.
function fixture(receipt: Partial<SessionInfo> = {}, failAt?: "switch" | "get" | "cancel") {
  const events: unknown[] = [];
  const controller = new AbortController();
  const port: SessionReader & SessionModelSwitcher = {
    async switchModel(request) {
      events.push(["switch", request]);
      if (failAt === "switch") throw new Error("rejected");
    },
    async get(request) {
      events.push(["get", request]);
      if (failAt === "get") throw new Error("unavailable");
      if (failAt === "cancel") controller.abort();
      return {
        id: sessionID, projectID: "project_test", model: next, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 }, location: { directory: "/synthetic" }, ...receipt,
      };
    },
  };
  async function run(options: Partial<ScheduleInput>, mode: "persist" | "request") {
    const decision = decideSchedule({ ...input, ...options });
    if (mode === "request") return decision.requestOverride;
    if (!decision.wouldChange || !decision.target) return null;
    return switchModelExplicit(port, { sessionID, model: decision.target, signal: controller.signal });
  }
  return { events, run, controller };
}

function roundTrip(model: ModelRefInput) {
  return [["switch", { sessionID, model }], ["get", { sessionID }]];
}

test("the request-only path can select a hidden model but never writes the session", async () => {
  expectTypeOf<ScheduleInput["kind"]>().toEqualTypeOf<SessionModelResolve["kind"]>();
  const { run, events } = fixture();
  expect(await run({}, "request")).toBeNull();
  expect(await run({
    requestModel: { providerID: "b", id: "other" },
    catalog: [{ ...next, enabled: true, hidden: true, variants: [] }],
  }, "request")).toEqual(next);
  expect(events).toEqual([]);
});

test("skips, holds, unchanged selections and rejected targets never enter the write port", async () => {
  const { run, events } = fixture();
  for (const options of [
    { kind: "compaction" }, { kind: "title" }, { kind: "generate" },
    { fallback: null }, { current: next }, { catalog: [] },
    { rules: [{ id: "unknown", enabled: true, when: {
      kind: "quota", providerID: "zhipu", minimumPercent: 40,
    }, then: next }] },
  ] satisfies Partial<ScheduleInput>[]) {
    expect(await run(options, "persist")).toBeNull();
  }
  expect(events).toEqual([]);
});

test("explicit cross-provider selection writes once and confirms by readback", async () => {
  const { run, events } = fixture();
  expect(await run({}, "persist")).toMatchObject({ ok: true });
  expect(events).toEqual(roundTrip(next));
});

test("omitted default does not assert that the host reset the variant", async () => {
  const { run, events } = fixture();
  expect(await run({ fallback: { ...next, variant: "default" } }, "persist")).toMatchObject({
    ok: true, session: { model: next },
  });
  expect(events).toStrictEqual(roundTrip({ providerID: "b", id: "next" }));
});

test("a write receipt cannot confirm a mismatched session, provider, model or variant", async () => {
  for (const receipt of [
    { id: "ses_wrong" }, { model: { ...next, providerID: "a" } },
    { model: { ...next, id: "wrong" } }, { model: { ...next, variant: "low" } },
  ]) {
    const { run, events } = fixture(receipt);
    expect(await run({}, "persist")).toMatchObject({ ok: false, reason: "mismatch", stage: "readback" });
    expect(events).toEqual(roundTrip(next));
  }
});

test("failures and late readback after cancellation cannot confirm or retry a switch", async () => {
  const before = fixture();
  before.controller.abort();
  expect(await before.run({}, "persist")).toMatchObject({ ok: false, reason: "aborted" });
  expect(before.events).toEqual([]);
  for (const [stage, reason] of [
    ["switch", "switch_failed"], ["get", "readback_failed"], ["cancel", "aborted"],
  ] as const) {
    const { run, events } = fixture({}, stage);
    expect(await run({}, "persist")).toMatchObject({ ok: false, reason });
    expect(events).toEqual(roundTrip(next).slice(0, stage === "switch" ? 1 : 2));
  }
});
