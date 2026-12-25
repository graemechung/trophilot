import { expect, test } from "bun:test";
import { createActivity } from "../src/activity";
test("a tool is keyed by the complete tuple, not its payload; late callbacks are inert", () => {
  const index = createActivity();
  const call = { sessionID: "s", messageID: "m", id: "c", get input() { throw Error(); } };
  expect(index.read("s")).toBe("unknown");
  index.tool(call, true);
  index.tool({ sessionID: "s", messageID: "other", id: "c" }, false);
  index.observe("s", "idle");
  expect(index.read("s")).toBe("busy");
  index.observe("s", "retry");
  index.tool(call, false);
  expect(index.read("s")).toBe("retry");
  index.observe("s", "idle");
  expect(index.read("s")).toBe("idle");
  index.dispose();
  index.tool(call, true);
  expect(index.read("s")).toBe("unknown");
});
test("event subscription honors retry and disposal aborts the stream", async () => {
  const index = createActivity();
  let signal!: AbortSignal;
  const seen = Promise.withResolvers<void>();
  index.subscribe({ subscribe: (options: { signal: AbortSignal }) => {
    signal = options.signal;
    return (async function* () {
      yield { created: 1, type: "session.status", data: { sessionID: "s", status: { type: "retry" } } };
      yield { created: 2, type: "session.execution.failed", data: { sessionID: "s" } };
      seen.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve));
    })();
  } } as never);
  await seen.promise;
  index.provisionalIdle("s");
  expect(index.read("s")).toBe("retry");
  index.dispose();
  expect(signal.aborted).toBe(true);
  expect(index.read("s")).toBe("unknown");
});
test("stale timestamps and sequences cannot undo execution; lost coverage fences hooks", async () => {
  const index = createActivity();
  const seen = Promise.withResolvers<void>();
  const disconnect = Promise.withResolvers<void>();
  const data = { sessionID: "s" };
  index.subscribe({ subscribe: ({ types }: { types: string[] }) => {
    expect(types).toContain("session.inbox.enqueued");
    for (const type of ["session.tool.progress", "session.tool.input.delta"])
      expect(types).not.toContain(type);
    return (async function* () {
      yield { type: "session.execution.started", created: 20, durable: { seq: 4 }, data };
      yield { type: "session.idle", created: 10, data };
      yield { type: "session.status", created: 20, data: { ...data, status: { type: "idle" } } };
      yield { type: "session.execution.succeeded", created: 21, durable: { seq: 3 }, data };
      yield { type: "session.idle", created: 30, data: { sessionID: "other" } };
      seen.resolve();
      await disconnect.promise;
      throw Error("offline");
    })();
  } } as never);
  await seen.promise;
  index.provisionalIdle("s");
  expect(index.read("s")).toBe("busy");
  expect(index.read("other")).toBe("idle");
  disconnect.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  index.provisionalIdle("s");
  index.tool({ sessionID: "s", messageID: "m", id: "c" }, true);
  expect(index.read("s")).toBe("unknown");
  expect(index.read("other")).toBe("unknown");
  index.dispose();
});
