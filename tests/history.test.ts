import { expect, test } from "bun:test";
import { createHistory } from "../src/history";
import type { RoutingEvent, TurnEvent } from "../src/phase6-contract";
const transition = { at: 1, role: null, preset: null, from: null, to: null, reason: null };
const entry: Omit<RoutingEvent, "seq"> = {
  ...transition, trigger: "manual", nodeKey: "k", result: "confirmed", kind: "handoff", operationID: null, ruleID: null,
};
const turn: TurnEvent = { ...transition, kind: "handoff", eventID: "event", messageID: "message", confirmed: true };
test("ring bounds, confirmed-only lookup, cursor rollover, strict persistence", async () => {
  let saved: unknown;
  const storage = { get: async () => saved, set: async (_key: string, data: unknown) => { saved = data; } } as never;
  const history = createHistory(storage);
  for (let i = 0; i < 130; i++) history.append("s", entry);
  expect(history.page("s", { limit: 128 }).events).toHaveLength(128);
  const cursor = history.page("s", { limit: 2 }).nextCursor!;
  history.append("s", { ...entry, result: "pending" }, turn);
  expect(history.turnEvents("s", ["message"])).toEqual([]);
  history.append("s", entry, turn);
  expect(history.page("s", { cursor }).events[0].seq).toBe(128);
  expect(history.page("other", { cursor }).reset).toBe(true);
  expect(() => history.append("s", { ...entry, title: "private" } as typeof entry)).toThrow();
  await history.save("s");
  expect(JSON.stringify(saved)).not.toContain("private");
  history.clear();
  await history.restore("s");
  expect(history.page("s", { cursor }).reset).toBe(true);
  expect(history.turnEvents("s", ["message"])).toEqual([turn]);
  expect(history.turnEvents("other", ["message"])).toEqual([]);
});
