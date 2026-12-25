import { expect, test } from "bun:test";
import { checkBoundary, type Observation } from "../src/boundary";
import { createActivity } from "../src/activity";
const busy: Observation = { activity: "busy", model: null, generation: "g", pending: 0, tools: 0 };
test("pending inbox survives execution completion and idle until delivery or cancellation", async () => {
  for (const end of ["delivered","cancelled"]) {
    const index = createActivity();
    const pending = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), cleared = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    index.subscribe({subscribe:async function* () {
      let created = 0;
      for (const type of ["session.execution.started","session.inbox.enqueued","session.execution.succeeded","session.idle"]) {
        yield {type,created:++created,id:"gen",data:{sessionID:"s",inboxID:"in"}};
      }
      pending.resolve();
      await resume.promise;
      yield {type:`session.inbox.${end}`,created:++created,data:{sessionID:"s",inboxID:"in"}};
      cleared.resolve();
      await finish.promise;
    }} as never);
    await pending.promise;
    expect(index.read("s")).toBe("idle");
    expect(index.evidence("s").pending).toBe(1);
    expect(() => checkBoundary({...index.evidence("s"),activity:index.read("s"),model:null})).toThrow("INPUT_PENDING");
    resume.resolve();
    await cleared.promise;
    expect(index.evidence("s").pending).toBe(0);
    finish.resolve();
    index.dispose();
  }
});
test("all missing or conflicting boundary evidence fails closed", () => {
  for (const [change,code] of [
    [{ generation: "h" },"EXECUTION_CHANGED"], [{ tools: 2 },"MULTIPLE_TOOLS"], [{ pending: 1 },"INPUT_PENDING"],
    [{ pending: undefined },"INBOX_UNKNOWN"], [{ activity: "retry" },"ACTIVITY_UNKNOWN"],
    [{ model: { providerID: "p", id: "m" } },"MODEL_CHANGED"],
  ] as const) expect(() => checkBoundary({ ...busy,...change },busy)).toThrow(code);
});
test("inbox baseline is event-derived, never reads content, invalidated on stream loss", async () => {
  const index = createActivity();
  const data = { sessionID: "s", inboxID: "i", get item() { throw Error(); } };
  expect(index.evidence("s").pending).toBeUndefined();
  const counts: (number | undefined)[] = [];
  index.subscribe({ subscribe: async function* () {
    let created = 0;
    for (const type of ["session.execution.started","session.inbox.enqueued","session.inbox.delivered"]) {
      yield { type, data, id: "event", created: ++created };
      counts.push(index.evidence("s").pending);
    }
  } } as never);
  await Bun.sleep(0);
  expect(counts).toEqual([0,1,0]);
  expect(index.evidence("s").pending).toBeUndefined();
});
