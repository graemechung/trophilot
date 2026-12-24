import { expect, expectTypeOf, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import type { ModelRefInput, SessionDomain } from "../../src/host";
import type {
  HandoffEvidence,
  HandoffExecution,
  HandoffHost,
  HandoffMessage,
  HandoffReceipt,
  HandoffSwitch,
  HandoffSwitchPort,
} from "../../src/handoff/core";
import {
  HandoffHostError,
  createHandoffHost,
  type HandoffHostErrorCode,
  type HandoffObservationPort,
  type HandoffSessionPort,
} from "../../src/handoff/adapter";

/**
 * Synthetic host only: the session port is a fake typed with the published
 * plugin SDK shapes, and the observation port is a trusted narrow reader.
 * No real host, session store, credentials or network are involved.
 */

type GetInput = Parameters<SessionDomain["get"]>[0];
type GetOptions = Parameters<SessionDomain["get"]>[1];
type SwitchInput = Parameters<SessionDomain["switchModel"]>[0];
type SwitchOptions = Parameters<SessionDomain["switchModel"]>[1];
type SyntheticInput = Parameters<SessionDomain["synthetic"]>[0];
type SyntheticOptions = Parameters<SessionDomain["synthetic"]>[1];
type SessionRecord = Awaited<ReturnType<SessionDomain["get"]>>;
type SyntheticRecord = Awaited<ReturnType<SessionDomain["synthetic"]>>;

const childID = "ses_child";
const parentID = "ses_parent";
const target = { id: "glm", providerID: "zhipuai-coding-plan", variant: "high" };
const pause: HandoffMessage = { childID, operationID: "op_1", messageID: "msg_pause", kind: "pause" };
const resume: HandoffMessage = { childID, operationID: "op_1", messageID: "msg_resume", kind: "resume" };
const noticeText = {
  pause: {
    text: "Trophilot session handoff: pause requested. Finish the current step and stop at the next safe boundary. Do not start new work or reply with results; wait for the handoff resume notice.",
    description: "Trophilot handoff pause",
  },
  resume: {
    text: "Trophilot session handoff: resume. Continue the task from where you paused, under the session's current model. The pause notice is superseded.",
    description: "Trophilot handoff resume",
  },
} as const;

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: childID,
    parentID,
    projectID: "project_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    title: "private title",
    metadata: { private: "private metadata" },
    location: { directory: "/tmp/trophilot-handoff-adapter-test" },
    model: { ...target },
    ...overrides,
  };
}

function makeReceipt(input: { sessionID: string; id?: string | null; delivery?: string | null }): SyntheticRecord {
  return {
    id: input.id ?? "msg_default",
    sessionID: input.sessionID,
    time: { created: 1 },
    type: "synthetic",
    payload: { text: "private text" },
    delivery: input.delivery === "steer" ? "steer" : "queue",
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function abortError(): Error {
  const error = new Error("private abort detail");
  error.name = "AbortError";
  return error;
}

class FakeSession implements HandoffSessionPort {
  record: SessionRecord;
  readonly events: string[] = [];
  readonly getCalls: Array<[GetInput, GetOptions]> = [];
  readonly switchCalls: Array<[SwitchInput, SwitchOptions]> = [];
  readonly syntheticCalls: Array<[SyntheticInput, SyntheticOptions]> = [];
  onGet: ((input: GetInput) => Promise<SessionRecord>) | null = null;
  onSwitch: ((input: SwitchInput) => Promise<void>) | null = null;
  onSynthetic: ((input: SyntheticInput) => Promise<SyntheticRecord>) | null = null;

  constructor(record: SessionRecord = makeSession()) {
    this.record = record;
  }

  get = async (input: GetInput, options?: GetOptions): Promise<SessionRecord> => {
    this.events.push("get");
    this.getCalls.push([input, options]);
    return this.onGet ? this.onGet(input) : this.record;
  };

  switchModel = async (input: SwitchInput, options?: SwitchOptions): Promise<void> => {
    this.events.push("switch");
    this.switchCalls.push([input, options]);
    if (this.onSwitch) return this.onSwitch(input);
    this.record = { ...this.record, model: { ...input.model } };
  };

  synthetic = async (input: SyntheticInput, options?: SyntheticOptions): Promise<SyntheticRecord> => {
    this.events.push("synthetic");
    this.syntheticCalls.push([input, options]);
    return this.onSynthetic ? this.onSynthetic(input) : makeReceipt(input);
  };
}

type Expectation = { code: HandoffHostErrorCode; dispatched: boolean; message: string; cause?: unknown };

async function failure(promise: Promise<unknown>, expected: Expectation): Promise<HandoffHostError> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(HandoffHostError);
  const failure = error as HandoffHostError;
  expect(failure.name).toBe("HandoffHostError");
  expect(failure.code).toBe(expected.code);
  expect(failure.dispatched).toBe(expected.dispatched);
  expect(failure.message).toBe(expected.message);
  expect(failure.message).not.toContain("private");
  if ("cause" in expected) expect(failure.cause).toBe(expected.cause);
  else expect("cause" in failure).toBe(false);
  return failure;
}

const readFailure = (code: HandoffHostErrorCode, message: string, cause?: unknown): Expectation => ({ code, dispatched: false, message, cause });

test("the adapter is a HandoffHost over the published plugin session domain and a narrow observation port", () => {
  expectTypeOf<Plugin.Context["session"]>().toMatchTypeOf<HandoffSessionPort>();
  expectTypeOf<ReturnType<typeof createHandoffHost>>().toEqualTypeOf<HandoffHost>();
  expectTypeOf<Awaited<ReturnType<HandoffHost["get"]>>>().toEqualTypeOf<{
    id: string;
    parentID?: string;
    model?: ModelRefInput;
  }>();
  expectTypeOf<Awaited<ReturnType<HandoffHost["synthetic"]>>>().toEqualTypeOf<HandoffReceipt>();
  expectTypeOf<Awaited<ReturnType<HandoffHost["execution"]>>>().toEqualTypeOf<HandoffEvidence | undefined>();
  expectTypeOf<Parameters<NonNullable<HandoffObservationPort["execution"]>>[0]>().toEqualTypeOf<HandoffExecution>();
});

test("construction requires get, switchModel and synthetic as functions", () => {
  const session = new FakeSession();
  for (const broken of [undefined, null, {}, { get: session.get }, { get: 1, switchModel: session.switchModel, synthetic: session.synthetic }]) {
    let error: unknown;
    try {
      createHandoffHost(broken as unknown as HandoffSessionPort);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HandoffHostError);
    expect((error as HandoffHostError).code).toBe("invalid_input");
    expect((error as HandoffHostError).dispatched).toBe(false);
  }
  expect(createHandoffHost(new FakeSession())).toBeInstanceOf(Object);
  expect(session.events).toEqual([]);
});

test("get reads the requested session once and returns only the narrow record", async () => {
  const session = new FakeSession();
  const host = createHandoffHost(session);
  const result = await host.get(childID);
  expect(session.events).toEqual(["get"]);
  expect(session.getCalls).toHaveLength(1);
  expect(session.getCalls[0][0]).toEqual({ sessionID: childID });
  expect(session.getCalls[0][1]?.signal).toBeUndefined();
  expect(result).toEqual({ id: childID, parentID, model: target });
  expect(Object.keys(result).sort()).toEqual(["id", "model", "parentID"]);

  const controller = new AbortController();
  await host.get(childID, controller.signal);
  expect(session.getCalls[1][1]?.signal).toBe(controller.signal);

  const bare = createHandoffHost(new FakeSession(makeSession({ model: { id: "glm", providerID: "zhipuai-coding-plan" } })));
  const plain = await bare.get(childID);
  expect(plain.model).toEqual({ id: "glm", providerID: "zhipuai-coding-plan" });
  expect("variant" in plain.model!).toBe(false);
});

test("get treats null optional fields as absent and drops extra host fields", async () => {
  const record = makeSession({
    parentID: undefined,
    model: { id: "glm", providerID: "zhipuai-coding-plan", variant: null as unknown as undefined, extra: "private" } as SessionRecord["model"],
    revert: null as unknown as undefined,
  });
  const host = createHandoffHost(new FakeSession(record));
  expect(await host.get(childID)).toEqual({ id: childID, model: { id: "glm", providerID: "zhipuai-coding-plan" } });
  const none = createHandoffHost(new FakeSession(makeSession({ model: null as unknown as undefined })));
  expect(await none.get(childID)).toEqual({ id: childID, parentID });
});

test("get rejects a different session, archived or reverted state and malformed identity or model", async () => {
  const mismatch: Expectation = { code: "mismatch", dispatched: false, message: "session read returned a different session than requested" };
  const unsafe: Expectation = { code: "unsafe", dispatched: false, message: "session state is not safe for handoff" };
  await failure(createHandoffHost(new FakeSession(makeSession({ id: "ses_other" }))).get(childID), mismatch);
  for (const record of [null, undefined, "ses_child", { id: "other" }]) {
    const session = new FakeSession();
    session.onGet = async () => record as SessionRecord;
    await failure(createHandoffHost(session).get(childID), mismatch);
  }
  const minimal = new FakeSession();
  minimal.onGet = async () => ({ id: childID } as SessionRecord);
  expect(await createHandoffHost(minimal).get(childID)).toEqual({ id: childID });
  for (const patch of [
    { revert: { messageID: "msg_revert" } },
    { time: { created: 0, updated: 0, archived: 0 } },
    { parentID: " " },
    { parentID: 7 as unknown as string },
    { model: "glm" as unknown as SessionRecord["model"] },
    { model: { id: "", providerID: "zhipuai-coding-plan" } },
    { model: { id: "glm", providerID: " " } },
    { model: { id: "glm", providerID: "zhipuai-coding-plan", variant: "" } },
    { model: { providerID: "zhipuai-coding-plan" } },
  ] as Partial<SessionRecord>[]) {
    await failure(createHandoffHost(new FakeSession(makeSession(patch))).get(childID), unsafe);
  }
  for (const id of ["", " ", 5 as unknown as string]) {
    const session = new FakeSession();
    await failure(createHandoffHost(session).get(id), {
      code: "invalid_input", dispatched: false, message: "childID must be a non-empty string",
    });
    expect(session.events).toEqual([]);
  }
});

test("get failures are unavailable or aborted without host text", async () => {
  const session = new FakeSession();
  const host = createHandoffHost(session);
  const raw = new Error("private host detail");
  session.onGet = async () => {
    throw raw;
  };
  await failure(host.get(childID), readFailure("unavailable", "session read failed", raw));
  const abort = abortError();
  session.onGet = async () => {
    throw abort;
  };
  await failure(host.get(childID), readFailure("aborted", "session read was aborted", abort));

  session.events.length = 0;
  await failure(host.get(childID, AbortSignal.abort()), readFailure("aborted", "session read aborted before it started"));
  expect(session.events).toEqual([]);

  const controller = new AbortController();
  const entered = deferred();
  const release = deferred();
  session.onGet = async () => {
    entered.resolve();
    await release.promise;
    return makeSession();
  };
  const running = host.get(childID, controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  await failure(running, readFailure("aborted", "session read aborted before it returned"));
  expect(session.events).toEqual(["get"]);
});

test("switchModel dispatches exactly one switch with the validated target and never reads back", async () => {
  const session = new FakeSession();
  const host = createHandoffHost(session);
  await host.switchModel(childID, { ...target });
  expect(session.events).toEqual(["switch"]);
  expect(session.switchCalls).toHaveLength(1);
  expect(session.switchCalls[0][0]).toEqual({ sessionID: childID, model: target });
  expect(session.switchCalls[0][1]?.signal).toBeUndefined();
  await host.switchModel(childID, { ...target, variant: undefined }, new AbortController().signal);
  expect(session.switchCalls[1][0]).toEqual({ sessionID: childID, model: { id: "glm", providerID: "zhipuai-coding-plan" } });
  expect(session.switchCalls[1][1]?.signal).toBeInstanceOf(AbortSignal);
  expect(session.getCalls).toEqual([]);
  expect(session.syntheticCalls).toEqual([]);
});

test("switchModel rejects invalid input before any host call", async () => {
  for (const id of ["", " "]) {
    const session = new FakeSession();
    await failure(createHandoffHost(session).switchModel(id, target), {
      code: "invalid_input", dispatched: false, message: "childID must be a non-empty string",
    });
    expect(session.events).toEqual([]);
  }
  for (const model of [
    { ...target, id: "" }, { ...target, providerID: " " }, { ...target, variant: "" },
    { ...target, provider: "x" }, "glm", { id: "glm" },
  ]) {
    const session = new FakeSession();
    await failure(createHandoffHost(session).switchModel(childID, model as ModelRefInput), {
      code: "invalid_input", dispatched: false, message: "invalid handoff switch request",
    });
    expect(session.events).toEqual([]);
  }
});

test("switchModel failures are switch_failed or aborted, dispatched once and never retried", async () => {
  const session = new FakeSession();
  const host = createHandoffHost(session);
  const raw = new Error("private host detail");
  session.onSwitch = async () => {
    throw raw;
  };
  await failure(host.switchModel(childID, target), {
    code: "switch_failed", dispatched: true, message: "model switch failed; the session may have changed", cause: raw,
  });
  const abort = abortError();
  session.onSwitch = async () => {
    throw abort;
  };
  await failure(host.switchModel(childID, target), {
    code: "aborted", dispatched: true, message: "model switch was aborted; the session may have changed", cause: abort,
  });
  expect(session.switchCalls).toHaveLength(2);

  session.events.length = 0;
  await failure(host.switchModel(childID, target, AbortSignal.abort()), {
    code: "aborted", dispatched: false, message: "model switch aborted before it started",
  });
  expect(session.events).toEqual([]);

  const controller = new AbortController();
  const entered = deferred();
  const release = deferred();
  session.onSwitch = async () => {
    entered.resolve();
    await release.promise;
  };
  const running = host.switchModel(childID, target, controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  await failure(running, {
    code: "aborted", dispatched: true, message: "model switch aborted before it returned; the session may have changed",
  });
  expect(session.events).toEqual(["switch"]);
  expect(session.getCalls).toEqual([]);
});

const attempt: HandoffSwitch = { attemptID: " arbitrary:1 ", operationID: "op_1", childID, model: target };

test("correlation is opt-in and requires a complete pair at construction", () => {
  const session = new FakeSession();
  expect("correlatedSwitch" in createHandoffHost(session)).toBe(false);
  const fn = async () => {};
  for (const port of [
    null, {}, { dispatch: fn }, { receipt: fn }, { dispatch: fn, receipt: true },
    { get dispatch() { throw new Error("private"); }, receipt: fn },
  ]) {
    expect(() => createHandoffHost(session, {}, port as unknown as HandoffSwitchPort))
      .toThrow("correlated switch requires dispatch() and receipt()");
  }
  expect(session.events).toEqual([]);
});

test("correlated calls preserve opaque IDs and signal, isolate arguments and narrow applied evidence", async () => {
  const session = new FakeSession();
  const calls: Array<[HandoffSwitch, AbortSignal | undefined]> = [];
  const signal = new AbortController().signal;
  const input = { ...attempt, attemptID: "x".repeat(256), model: { ...target } };
  const proof = { ...input, model: { ...target, private: "private" }, outcome: "applied" as const, extra: true };
  const port: HandoffSwitchPort = {
    async dispatch(request, signal) { calls.push([request, signal]); },
    async receipt(request, signal) {
      calls.push([request, signal]);
      return proof;
    },
  };
  const pair = createHandoffHost(session, {}, port).correlatedSwitch!;
  await pair.dispatch(input, signal);
  const result = await pair.receipt(input, signal);
  expect(calls).toEqual([[input, signal], [input, signal]]);
  for (const [request] of calls) {
    expect(request).not.toBe(input);
    expect(request.model).not.toBe(input.model);
  }
  expect(result).toEqual({ ...input, outcome: "applied" });
  expect(result?.model).not.toBe(proof.model);
  expect(result?.model).not.toBe(input.model);
  expect(session.events).toEqual([]);
});

test("invalid switch requests never reach either method", async () => {
  let calls = 0;
  const pair = createHandoffHost(new FakeSession(), {}, {
    async dispatch() { calls++; },
    async receipt() { calls++; return undefined; },
  }).correlatedSwitch!;
  for (const patch of [
    { attemptID: " " }, { attemptID: "x".repeat(257) }, { childID: "" }, { operationID: " " },
    { model: { ...target, variant: "" } }, { extra: "private" }, { get model() { throw new Error("private"); } },
  ]) {
    const input = Object.defineProperties({ ...attempt }, Object.getOwnPropertyDescriptors(patch));
    await failure(pair.dispatch(input), {
      code: "invalid_input", dispatched: false, message: "invalid handoff switch request",
    });
    expect(await pair.receipt(input)).toBeUndefined();
  }
  expect(calls).toBe(0);
});

test("only exact applied proof counts, even if the reader changes its request", async () => {
  const session = new FakeSession();
  const applied = { ...attempt, outcome: "applied" as const };
  let evidence: unknown;
  const pair = createHandoffHost(session, {}, {
    async dispatch() {},
    async receipt(request) {
      Object.assign(request.model, { variant: "low" });
      return evidence as typeof applied;
    },
  }).correlatedSwitch!;
  for (evidence of [
    null, undefined, true, attempt, { ...applied, outcome: "pending" },
    { ...applied, attemptID: attempt.attemptID.trim() }, { ...applied, operationID: "other" },
    { ...applied, childID: "other" }, { ...applied, model: null },
    { ...applied, model: { ...target, providerID: "other" } },
    { ...applied, model: { ...target, id: "other" } },
    { ...applied, model: { ...target, variant: "low" } },
    { ...applied, model: { ...target, variant: undefined } },
    { ...applied, get model() { throw new Error("private"); } },
  ]) {
    expect(await pair.receipt(attempt)).toBeUndefined();
  }
  expect(attempt.model.variant).toBe("high");
  expect(session.events).toEqual([]);
});

test("correlated failures and cancellation are redacted without retry, readback or SDK fallback", async () => {
  const session = new FakeSession();
  const events: string[] = [];
  const controller = new AbortController();
  const raw = new Error("private detail");
  const pair = createHandoffHost(session, {}, {
    async dispatch(_, signal) {
      events.push("dispatch");
      if (!signal) throw raw;
      controller.abort();
    },
    async receipt(input, signal) {
      events.push("receipt");
      if (!signal) throw raw;
      return { ...input, outcome: "applied" };
    },
  }).correlatedSwitch!;
  await failure(pair.dispatch(attempt, AbortSignal.abort()), {
    code: "aborted", dispatched: false, message: "model switch aborted before it started",
  });
  expect(await pair.receipt(attempt, AbortSignal.abort())).toBeUndefined();
  expect(events).toEqual([]);
  await failure(pair.dispatch(attempt), {
    code: "switch_failed", dispatched: true, message: "model switch failed; the session may have changed", cause: raw,
  });
  expect(await pair.receipt(attempt)).toBeUndefined();
  const pending = pair.receipt(attempt, controller.signal);
  await failure(pair.dispatch(attempt, controller.signal), {
    code: "aborted", dispatched: true, message: "model switch aborted before it returned; the session may have changed",
  });
  expect(await pending).toBeUndefined();
  expect(events).toEqual(["dispatch", "receipt", "receipt", "dispatch"]);
  expect(session.events).toEqual([]);
});

test("pause steers with a fixed ID and never wakes; resume queues and explicitly resumes", async () => {
  for (const [message, expected] of [
    [pause, { delivery: "steer", resume: false, ...noticeText.pause }],
    [resume, { delivery: "queue", resume: true, ...noticeText.resume }],
  ] as const) {
    const session = new FakeSession();
    const host = createHandoffHost(session);
    expect(await host.synthetic(message)).toEqual({ sessionID: childID, messageID: message.messageID });
    expect(session.events).toEqual(["synthetic"]);
    expect(session.syntheticCalls).toHaveLength(1);
    expect(session.syntheticCalls[0][0]).toEqual({
      sessionID: childID,
      id: message.messageID,
      text: expected.text,
      description: expected.description,
      metadata: { trophilot: { handoff: { kind: message.kind, operationID: "op_1" } } },
      delivery: expected.delivery,
      resume: expected.resume,
    });
    expect(session.syntheticCalls[0][1]?.signal).toBeUndefined();
    await host.synthetic(message, new AbortController().signal);
    expect(session.syntheticCalls[1][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(session.getCalls).toEqual([]);
    expect(session.switchCalls).toEqual([]);
  }
});

test("synthetic accepts any host delivery but requires a synthetic receipt for the exact session and message", async () => {
  for (const delivery of ["steer", "queue"]) {
    const session = new FakeSession();
    session.onSynthetic = async (input) => makeReceipt({ ...input, delivery });
    expect(await createHandoffHost(session).synthetic(pause)).toEqual({ sessionID: childID, messageID: "msg_pause" });
  }
  const mismatch: Expectation = {
    code: "mismatch", dispatched: true, message: "handoff notice receipt does not match the request; the notice may have been enqueued",
  };
  for (const receipt of [
    makeReceipt({ sessionID: "ses_other", id: "msg_resume" }),
    makeReceipt({ sessionID: childID, id: "msg_other" }),
    { ...makeReceipt({ sessionID: childID, id: "msg_resume" }), type: "compaction" },
    { ...makeReceipt({ sessionID: childID, id: "msg_resume" }), id: undefined },
    null, undefined, "msg_resume",
  ]) {
    const session = new FakeSession();
    session.onSynthetic = async () => receipt as SyntheticRecord;
    await failure(createHandoffHost(session).synthetic(resume), mismatch);
    expect(session.syntheticCalls).toHaveLength(1);
  }
});

test("synthetic rejects invalid messages before dispatch", async () => {
  for (const message of [
    { ...pause, childID: "" }, { ...pause, operationID: " " }, { ...pause, messageID: "" },
    { ...pause, kind: "interrupt" }, { ...pause, text: "private" }, { ...pause, resume: true },
    { childID, operationID: "op_1", messageID: "msg_x" },
  ]) {
    const session = new FakeSession();
    await failure(createHandoffHost(session).synthetic(message as HandoffMessage), {
      code: "invalid_input", dispatched: false, message: "invalid handoff message",
    });
    expect(session.events).toEqual([]);
  }
});

test("synthetic failures are send_failed or aborted, dispatched once and never retried", async () => {
  const session = new FakeSession();
  const host = createHandoffHost(session);
  const raw = new Error("private host detail");
  session.onSynthetic = async () => {
    throw raw;
  };
  await failure(host.synthetic(pause), {
    code: "send_failed", dispatched: true, message: "handoff notice could not be confirmed as enqueued", cause: raw,
  });
  const abort = abortError();
  session.onSynthetic = async () => {
    throw abort;
  };
  await failure(host.synthetic(resume), {
    code: "aborted", dispatched: true, message: "handoff notice was aborted; it may have been enqueued", cause: abort,
  });
  expect(session.syntheticCalls.map(([input]) => input.id)).toEqual(["msg_pause", "msg_resume"]);

  session.events.length = 0;
  await failure(host.synthetic(pause, AbortSignal.abort()), {
    code: "aborted", dispatched: false, message: "handoff notice aborted before it started",
  });
  expect(session.events).toEqual([]);

  const controller = new AbortController();
  const entered = deferred();
  const release = deferred();
  session.onSynthetic = async (input) => {
    entered.resolve();
    await release.promise;
    return makeReceipt(input);
  };
  const running = host.synthetic(pause, controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  await failure(running, {
    code: "aborted", dispatched: true, message: "handoff notice aborted before it returned; it may have been enqueued",
  });
  expect(session.events).toEqual(["synthetic"]);
});

test("observation capabilities are unknown when the port is missing and never touch the session", async () => {
  const session = new FakeSession();
  const host = createHandoffHost(session);
  expect(await host.active(childID)).toBeUndefined();
  expect(await host.inbox(childID)).toBeUndefined();
  expect(await host.receipt(pause)).toBeUndefined();
  expect(await host.execution({ childID, operationID: "op_1", model: target, after: 1 })).toBeUndefined();
  const partial = createHandoffHost(session, { inbox: async () => true, active: "yes" } as unknown as HandoffObservationPort);
  expect(await partial.inbox(childID)).toBe(true);
  expect(await partial.active(childID)).toBeUndefined();
  expect(await partial.receipt(pause)).toBeUndefined();
  expect(await partial.execution({ childID, operationID: "op_1", model: target, after: 1 })).toBeUndefined();
  expect(session.events).toEqual([]);
});

test("active and inbox relay only booleans with the signal, and swallow everything else", async () => {
  const calls: Array<[string, AbortSignal | undefined]> = [];
  let active: unknown = false;
  let inbox: unknown = true;
  const observation: HandoffObservationPort = {
    active: async (id, signal) => {
      calls.push([id, signal]);
      return active as boolean;
    },
    inbox: async (id, signal) => {
      calls.push([id, signal]);
      return inbox as boolean;
    },
  };
  const host = createHandoffHost(new FakeSession(), observation);
  const controller = new AbortController();
  expect(await host.active(childID, controller.signal)).toBe(false);
  expect(await host.inbox(childID, controller.signal)).toBe(true);
  expect(calls).toEqual([[childID, controller.signal], [childID, controller.signal]]);
  for (const value of [undefined, null, "true", 1, {}, new Boolean(false)]) {
    active = value;
    inbox = value;
    expect(await host.active(childID)).toBeUndefined();
    expect(await host.inbox(childID)).toBeUndefined();
  }
  const throwing: HandoffObservationPort = {
    active: async () => {
      throw new Error("private host detail");
    },
    inbox: () => Promise.reject(new Error("private host detail")),
  };
  const broken = createHandoffHost(new FakeSession(), throwing);
  expect(await broken.active(childID)).toBeUndefined();
  expect(await broken.inbox(childID)).toBeUndefined();
  calls.length = 0;
  expect(await host.active(childID, AbortSignal.abort())).toBeUndefined();
  expect(await host.inbox(childID, AbortSignal.abort())).toBeUndefined();
  expect(calls).toEqual([]);
  const entered = deferred();
  const release = deferred();
  const late = createHandoffHost(new FakeSession(), {
    active: async () => {
      entered.resolve();
      await release.promise;
      return true;
    },
    inbox: async () => {
      entered.resolve();
      await release.promise;
      return false;
    },
  });
  const running = late.active(childID, controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  expect(await running).toBeUndefined();
});

test("receipt narrows a matching receipt and reports any mismatch as unknown", async () => {
  const calls: Array<[HandoffMessage, AbortSignal | undefined]> = [];
  let value: unknown = { sessionID: childID, messageID: "msg_pause", private: "private" };
  const host = createHandoffHost(new FakeSession(), {
    receipt: async (message, signal) => {
      calls.push([message, signal]);
      return value as HandoffReceipt | undefined;
    },
  });
  const controller = new AbortController();
  expect(await host.receipt(pause, controller.signal)).toEqual({ sessionID: childID, messageID: "msg_pause" });
  expect(Object.keys((await host.receipt(pause))!)).toEqual(["sessionID", "messageID"]);
  expect(calls).toEqual([[pause, controller.signal], [pause, undefined]]);
  for (const other of [
    { sessionID: "ses_other", messageID: "msg_pause" }, { sessionID: childID, messageID: "msg_resume" },
    { sessionID: childID }, { messageID: "msg_pause" }, { sessionID: childID, messageID: "" },
    undefined, null, "msg_pause", ["msg_pause"],
  ]) {
    value = other;
    expect(await host.receipt(pause)).toBeUndefined();
  }
  const throwing = createHandoffHost(new FakeSession(), {
    receipt: async () => {
      throw new Error("private host detail");
    },
  });
  expect(await throwing.receipt(pause)).toBeUndefined();
  calls.length = 0;
  value = { sessionID: childID, messageID: "msg_pause" };
  expect(await host.receipt(pause, AbortSignal.abort())).toBeUndefined();
  expect(calls).toEqual([]);
  const entered = deferred();
  const release = deferred();
  const late = createHandoffHost(new FakeSession(), {
    receipt: async () => {
      entered.resolve();
      await release.promise;
      return { sessionID: childID, messageID: "msg_pause" };
    },
  });
  const running = late.receipt(pause, controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  expect(await running).toBeUndefined();
});

test("execution relays a matching object for the core to validate and nothing else", async () => {
  const input: HandoffExecution = { childID, operationID: "op_1", model: target, after: 1, messageID: "msg_resume" };
  const proof: HandoffEvidence = { sessionID: childID, operationID: "op_1", model: target, createdAt: 2, messageID: "msg_resume" };
  const calls: Array<[HandoffExecution, AbortSignal | undefined]> = [];
  let value: unknown = proof;
  const host = createHandoffHost(new FakeSession(), {
    execution: async (request, signal) => {
      calls.push([request, signal]);
      return value as HandoffEvidence | undefined;
    },
  });
  const controller = new AbortController();
  expect(await host.execution(input, controller.signal)).toBe(proof);
  expect(calls).toEqual([[input, controller.signal]]);
  for (const other of [undefined, null, "proof", 7, true, []]) {
    value = other;
    expect(await host.execution(input)).toBeUndefined();
  }
  const throwing = createHandoffHost(new FakeSession(), {
    execution: async () => {
      throw new Error("private host detail");
    },
  });
  expect(await throwing.execution(input)).toBeUndefined();
  calls.length = 0;
  value = proof;
  expect(await host.execution(input, AbortSignal.abort())).toBeUndefined();
  expect(calls).toEqual([]);
  const entered = deferred();
  const release = deferred();
  const late = createHandoffHost(new FakeSession(), {
    execution: async () => {
      entered.resolve();
      await release.promise;
      return proof;
    },
  });
  const running = late.execution(input, controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  expect(await running).toBeUndefined();
});
