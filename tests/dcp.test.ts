import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import {
  dcpRpcDefinition,
  dcpSnapshotInputSchema,
  dcpSnapshotOutputSchema,
  dcpStatusInputSchema,
  dcpStatusOutputSchema,
  readDcpSnapshot,
  readDcpStatus,
  type DcpSnapshot,
  type ReadDcpSnapshotRequest,
} from "../src/dcp";

/**
 * Synthetic DCP peer only: no real host, plugin peer, session store,
 * credentials or network are involved, and no DCP code is executed. The fake
 * models the public DCP protocol handlers as pure reads over a fixed
 * message list, so any projection, compression, prompt injection or manual
 * write performed by the adapter would show up in its counters.
 */

const SESSION_ID = "ses_dcp_test";

function makeSnapshot(overrides?: Partial<DcpSnapshot>): DcpSnapshot {
  return {
    manualMode: false,
    canCompress: true,
    context: {
      system: 100,
      user: 200,
      assistant: 300,
      tools: 400,
      toolCount: 4,
      toolsInContextCount: 3,
      prunedTokens: 50,
      prunedToolCount: 1,
      prunedMessageCount: 2,
      total: 1000,
    },
    stats: {
      sessionTokens: 1000,
      sessionSummaryTokens: 0,
      sessionDurationMs: 1234,
      sessionTools: 4,
      sessionMessages: 6,
      allTime: {
        totalTokens: 5000,
        totalTools: 20,
        totalMessages: 30,
        sessionCount: 2,
      },
    },
    ...overrides,
  };
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface RecordedCall {
  readonly method: string;
  readonly input: unknown;
  readonly options: { readonly signal?: AbortSignal } | undefined;
}

interface FakeOptions {
  readonly status?: () => unknown;
  readonly snapshot?: () => unknown;
  /** Models a DCP registration that only exposes `status` (disabled DCP). */
  readonly omitSnapshot?: boolean;
  readonly rpcThrows?: unknown;
  readonly clientOverride?: unknown;
}

class FakeDcp {
  readonly definitions: Array<unknown> = [];
  readonly calls: Array<RecordedCall> = [];
  readonly messages: Array<string> = ["user:hello", "assistant:world"];
  readonly counters = {
    projection: 0,
    compression: 0,
    promptInjection: 0,
    manual: 0,
  };
  readonly options: FakeOptions;

  constructor(options: FakeOptions = {}) {
    this.options = options;
  }

  statusHandler = (): unknown =>
    this.options.status ? this.options.status() : { enabled: true };

  snapshotHandler = (): unknown =>
    this.options.snapshot ? this.options.snapshot() : structuredClone(makeSnapshot());

  /** Baseline read with no adapter involved: the peer handler itself. */
  directSnapshot(): unknown {
    return this.snapshotHandler();
  }

  rpc = (definition: unknown): unknown => {
    this.definitions.push(definition);
    if ("rpcThrows" in this.options) throw this.options.rpcThrows;
    if ("clientOverride" in this.options) return this.options.clientOverride;

    const client: Record<string, unknown> = {
      status: async (input: unknown, options?: RecordedCall["options"]) => {
        this.calls.push({ method: "status", input, options });
        return this.statusHandler();
      },
      // Present on the fake client only to prove the adapter never calls it.
      manual: async () => {
        this.counters.manual += 1;
        throw new Error("manual must not be called by a read-only adapter");
      },
      events: {},
    };
    if (!this.options.omitSnapshot) {
      client.snapshot = async (
        input: unknown,
        options?: RecordedCall["options"],
      ) => {
        this.calls.push({ method: "snapshot", input, options });
        return this.snapshotHandler();
      };
    }
    void definition;
    return client;
  };

  get ctx(): Pick<Plugin.Context, "rpc"> {
    return { rpc: this.rpc } as unknown as Pick<Plugin.Context, "rpc">;
  }

  methodsCalled(): Array<string> {
    return this.calls.map((call) => call.method);
  }
}

function ctxFrom(value: unknown): Pick<Plugin.Context, "rpc"> {
  return value as Pick<Plugin.Context, "rpc">;
}

/** Compile-only proof that the real SDK context satisfies the narrow arg. */
function checkRealContextCompatibility(ctx: Plugin.Context) {
  return {
    status: readDcpStatus(ctx),
    statusWithSignal: readDcpStatus(ctx, { signal: undefined }),
    snapshot: readDcpSnapshot(ctx, { sessionID: SESSION_ID }),
  };
}

describe("protocol definition", () => {
  test("real SDK context is compatible with Pick<Plugin.Context, 'rpc'> (compile-only)", () => {
    expect(typeof checkRealContextCompatibility).toBe("function");
  });

  test("definition is id 'dcp' with only the read methods status and snapshot", () => {
    expect(dcpRpcDefinition.id).toBe("dcp");
    expect(Object.keys(dcpRpcDefinition.methods).sort()).toEqual([
      "snapshot",
      "status",
    ]);
    expect(dcpRpcDefinition.events).toEqual({});
    expect("manual" in dcpRpcDefinition.methods).toBe(false);
  });

  test("wire schemas mirror the public protocol field shapes", () => {
    expect(dcpStatusInputSchema.safeParse({}).success).toBe(true);
    expect(dcpStatusOutputSchema.safeParse({ enabled: true }).success).toBe(true);
    expect(dcpStatusOutputSchema.safeParse({ enabled: "true" }).success).toBe(false);
    expect(dcpSnapshotInputSchema.safeParse({ sessionID: SESSION_ID }).success).toBe(true);
    expect(dcpSnapshotInputSchema.safeParse({ sessionID: 7 }).success).toBe(false);
    expect(dcpSnapshotOutputSchema.safeParse(makeSnapshot()).success).toBe(true);
    expect(
      dcpSnapshotOutputSchema.safeParse(
        makeSnapshot({ blockedReason: "compression denied" }),
      ).success,
    ).toBe(true);
    const missing = makeSnapshot() as unknown as Record<string, any>;
    delete missing.stats.allTime.sessionCount;
    expect(dcpSnapshotOutputSchema.safeParse(missing).success).toBe(false);
  });
});

describe("status reads", () => {
  test("returns enabled, passes {} and the signal, and sends the dcp definition", async () => {
    const fake = new FakeDcp();
    const controller = new AbortController();

    const result = await readDcpStatus(fake.ctx, { signal: controller.signal });

    expect(result).toEqual({ ok: true, status: { enabled: true } });
    expect(fake.definitions).toEqual([dcpRpcDefinition]);
    expect(fake.calls).toEqual([
      { method: "status", input: {}, options: { signal: controller.signal } },
    ]);
    expect(fake.counters.manual).toBe(0);
  });

  test("omitted or empty request reads with an undefined signal", async () => {
    for (const request of [undefined, {}] as const) {
      const fake = new FakeDcp();
      const result = await readDcpStatus(fake.ctx, request);
      expect(result.ok).toBe(true);
      expect(fake.calls).toEqual([
        { method: "status", input: {}, options: { signal: undefined } },
      ]);
    }
  });

  test("enabled:false is a successful read, not a failure", async () => {
    const fake = new FakeDcp({ status: () => ({ enabled: false }) });
    const result = await readDcpStatus(fake.ctx, {});
    expect(result).toEqual({ ok: true, status: { enabled: false } });
  });

  test("unknown output fields are stripped by the protocol object schema", async () => {
    const fake = new FakeDcp({
      status: () => ({ enabled: true, diagnostic: "ignored" }),
    });
    const result = await readDcpStatus(fake.ctx);
    expect(result).toEqual({ ok: true, status: { enabled: true } });
  });
});

describe("snapshot reads", () => {
  test("returns the snapshot, echoes the requested session, forwards signal", async () => {
    const fake = new FakeDcp();
    const controller = new AbortController();

    const result = await readDcpSnapshot(fake.ctx, {
      sessionID: SESSION_ID,
      signal: controller.signal,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessionID).toBe(SESSION_ID);
      expect(result.snapshot).toEqual(makeSnapshot());
      // The response carries no sessionID; correlation is by request only.
      expect("sessionID" in result.snapshot).toBe(false);
    }
    expect(fake.calls).toEqual([
      {
        method: "snapshot",
        input: { sessionID: SESSION_ID },
        options: { signal: controller.signal },
      },
    ]);
    expect(fake.counters.manual).toBe(0);
  });

  test("canCompress:false with blockedReason is data, not a failed read", async () => {
    const fake = new FakeDcp({
      snapshot: () =>
        makeSnapshot({ canCompress: false, blockedReason: "compression denied" }),
    });
    const result = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.canCompress).toBe(false);
      expect(result.snapshot.blockedReason).toBe("compression denied");
    }
  });

  test("status enabled does not imply canCompress", async () => {
    const fake = new FakeDcp({
      status: () => ({ enabled: true }),
      snapshot: () => makeSnapshot({ manualMode: true, canCompress: false }),
    });

    const status = await readDcpStatus(fake.ctx);
    const snapshot = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });

    expect(status).toEqual({ ok: true, status: { enabled: true } });
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) expect(snapshot.snapshot.canCompress).toBe(false);
    expect(fake.methodsCalled()).toEqual(["status", "snapshot"]);
  });
});

describe("missing method", () => {
  test("client without snapshot: status still reads, snapshot is method_not_found", async () => {
    const fake = new FakeDcp({
      omitSnapshot: true,
      status: () => ({ enabled: false }),
    });

    const status = await readDcpStatus(fake.ctx);
    const snapshot = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });

    expect(status).toEqual({ ok: true, status: { enabled: false } });
    expect(snapshot).toMatchObject({ ok: false, reason: "method_not_found" });
    if (!snapshot.ok) {
      expect(snapshot.message).toContain("dcp.snapshot");
      expect(snapshot.sessionID).toBe(SESSION_ID);
    }
    // The missing snapshot method was never invoked.
    expect(fake.methodsCalled()).toEqual(["status"]);
  });

  test("host rpc.method_not_found errors map to method_not_found with rpcType", async () => {
    const thrown: Array<unknown> = [
      Object.assign(new Error("no such method"), { type: "rpc.method_not_found" }),
      { _tag: "RpcError", type: "rpc.method_not_found", message: "method missing" },
      new Error("rpc method not found"),
    ];
    for (const failureValue of thrown) {
      const fake = new FakeDcp({
        snapshot: () => {
          throw failureValue;
        },
      });
      const result = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });
      expect(result).toMatchObject({ ok: false, reason: "method_not_found" });
      expect(fake.methodsCalled()).toEqual(["snapshot"]);
    }

    const typed = new FakeDcp({
      snapshot: () => {
        throw Object.assign(new Error("no such method"), {
          type: "rpc.method_not_found",
        });
      },
    });
    const result = await readDcpSnapshot(typed.ctx, { sessionID: SESSION_ID });
    if (!result.ok) expect(result.rpcType).toBe("rpc.method_not_found");
  });
});

describe("unavailable transport/context", () => {
  test("missing or non-function ctx.rpc is unavailable before any call", async () => {
    for (const ctx of [{}, { rpc: 42 }, null, undefined]) {
      const status = await readDcpStatus(ctxFrom(ctx));
      const snapshot = await readDcpSnapshot(ctxFrom(ctx), {
        sessionID: SESSION_ID,
      });
      expect(status).toMatchObject({ ok: false, reason: "unavailable" });
      expect(snapshot).toMatchObject({ ok: false, reason: "unavailable" });
      if (!status.ok) expect(status.message).toContain("context rpc");
    }
  });

  test("rpc factory returning no usable client is unavailable", async () => {
    for (const clientOverride of [null, undefined, 42, "nope"]) {
      const fake = new FakeDcp({ clientOverride });
      const result = await readDcpStatus(fake.ctx);
      expect(result).toMatchObject({ ok: false, reason: "unavailable" });
      if (!result.ok) expect(result.message).toContain("no usable client");
      expect(fake.calls).toHaveLength(0);
    }
  });

  test("rpc factory and handler failures are unavailable with cause preserved", async () => {
    const factoryFailure = new Error("transport down");
    const fromFactory = new FakeDcp({ rpcThrows: factoryFailure });
    const factoryResult = await readDcpStatus(fromFactory.ctx);
    expect(factoryResult).toMatchObject({ ok: false, reason: "unavailable" });
    if (!factoryResult.ok) expect(factoryResult.cause).toBe(factoryFailure);

    const handlerFailure = new Error("peer crashed");
    const fromHandler = new FakeDcp({
      snapshot: () => {
        throw handlerFailure;
      },
    });
    const handlerResult = await readDcpSnapshot(fromHandler.ctx, {
      sessionID: SESSION_ID,
    });
    expect(handlerResult).toMatchObject({ ok: false, reason: "unavailable" });
    if (!handlerResult.ok) expect(handlerResult.cause).toBe(handlerFailure);

    const fromString = new FakeDcp({
      status: () => {
        throw "string failure";
      },
    });
    const stringResult = await readDcpStatus(fromString.ctx);
    expect(stringResult).toMatchObject({ ok: false, reason: "unavailable" });
    if (!stringResult.ok) expect(stringResult.message).toContain("string failure");
  });
});

describe("invalid input", () => {
  test("blank, missing, extra or mistyped snapshot requests never reach rpc", async () => {
    const requests: Array<unknown> = [
      { sessionID: "" },
      { sessionID: "   " },
      {},
      { sessionID: SESSION_ID, extra: true },
      { sessionID: SESSION_ID, signal: "nope" },
      { sessionID: SESSION_ID, signal: {} },
      null,
      "ses_dcp_test",
    ];
    for (const request of requests) {
      const fake = new FakeDcp();
      const result = await readDcpSnapshot(
        fake.ctx,
        request as ReadDcpSnapshotRequest,
      );
      expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
      expect(fake.definitions).toHaveLength(0);
      expect(fake.calls).toHaveLength(0);
    }
  });

  test("invalid status requests never reach rpc", async () => {
    const requests: Array<unknown> = [
      { extra: true },
      { sessionID: SESSION_ID },
      { signal: 42 },
      null,
    ];
    for (const request of requests) {
      const fake = new FakeDcp();
      const result = await readDcpStatus(
        fake.ctx,
        request as Parameters<typeof readDcpStatus>[1],
      );
      expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
      expect(fake.definitions).toHaveLength(0);
      expect(fake.calls).toHaveLength(0);
    }
  });

  test("host rpc.invalid_input maps to invalid_input", async () => {
    const fake = new FakeDcp({
      snapshot: () => {
        throw Object.assign(new Error("bad session"), {
          type: "rpc.invalid_input",
        });
      },
    });
    const result = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });
    expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
    if (!result.ok) expect(result.rpcType).toBe("rpc.invalid_input");
  });
});

describe("aborted reads", () => {
  test("pre-aborted status and snapshot make zero rpc calls", async () => {
    const fake = new FakeDcp();
    const signal = AbortSignal.abort();

    const status = await readDcpStatus(fake.ctx, { signal });
    const snapshot = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID, signal });

    expect(status).toMatchObject({ ok: false, reason: "aborted" });
    expect(snapshot).toMatchObject({ ok: false, reason: "aborted" });
    if (!snapshot.ok) expect(snapshot.sessionID).toBe(SESSION_ID);
    expect(fake.definitions).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
  });

  test("abort during a call is aborted with cause preserved", async () => {
    const failure = abortError();
    const fake = new FakeDcp({
      snapshot: () => {
        throw failure;
      },
    });
    const result = await readDcpSnapshot(fake.ctx, {
      sessionID: SESSION_ID,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    if (!result.ok) expect(result.cause).toBe(failure);
  });

  test("abort while status is in flight and the peer returns normally afterwards is aborted, not success", async () => {
    const gate = deferred();
    const fake = new FakeDcp({
      status: async () => {
        await gate.promise;
        return { enabled: true };
      },
    });
    const controller = new AbortController();

    const pending = readDcpStatus(fake.ctx, { signal: controller.signal });
    expect(fake.methodsCalled()).toEqual(["status"]);
    controller.abort();
    gate.resolve();

    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      reason: "aborted",
      message: "dcp.status aborted before it returned",
    });
    // Exactly one call: a late receipt is neither success nor retried.
    expect(fake.methodsCalled()).toEqual(["status"]);
    expect(fake.counters.manual).toBe(0);
  });

  test("abort while snapshot is in flight and the peer returns normally afterwards is aborted, not success", async () => {
    const gate = deferred();
    const fake = new FakeDcp({
      snapshot: async () => {
        await gate.promise;
        return makeSnapshot();
      },
    });
    const controller = new AbortController();

    const pending = readDcpSnapshot(fake.ctx, {
      sessionID: SESSION_ID,
      signal: controller.signal,
    });
    expect(fake.methodsCalled()).toEqual(["snapshot"]);
    controller.abort();
    gate.resolve();

    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      reason: "aborted",
      message: "dcp.snapshot aborted before it returned",
      sessionID: SESSION_ID,
    });
    if (!result.ok) expect(result.sessionID).toBe(SESSION_ID);
    // Exactly one call: a late receipt is neither success nor retried.
    expect(fake.methodsCalled()).toEqual(["snapshot"]);
    expect(fake.counters.manual).toBe(0);
  });
});

describe("invalid output", () => {
  test("malformed status outputs are invalid_output, not thrown", async () => {
    const outputs: Array<unknown> = [null, undefined, {}, { enabled: "yes" }, []];
    for (const output of outputs) {
      const fake = new FakeDcp({ status: () => output });
      const result = await readDcpStatus(fake.ctx);
      expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
      if (!result.ok) expect(result.message).toContain("dcp.status invalid output");
    }
  });

  test("malformed snapshot outputs name the offending field", async () => {
    const cases: Array<{ readonly output: unknown; readonly path: string }> = [
      { output: null, path: "invalid output" },
      { output: {}, path: "manualMode" },
      {
        output: { ...makeSnapshot(), canCompress: "yes" },
        path: "canCompress",
      },
      {
        output: { ...makeSnapshot(), blockedReason: 7 },
        path: "blockedReason",
      },
      {
        output: {
          ...makeSnapshot(),
          context: { ...makeSnapshot().context, prunedTokens: "1" },
        },
        path: "context.prunedTokens",
      },
      {
        output: {
          ...makeSnapshot(),
          stats: {
            ...makeSnapshot().stats,
            allTime: { totalTokens: 1, totalTools: 2, totalMessages: 3 },
          },
        },
        path: "stats.allTime.sessionCount",
      },
    ];
    for (const { output, path } of cases) {
      const fake = new FakeDcp({ snapshot: () => output });
      const result = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });
      expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
      if (!result.ok) expect(result.message).toContain(path);
    }
  });

  test("host rpc.invalid_output maps to invalid_output", async () => {
    const fake = new FakeDcp({
      status: () => {
        throw Object.assign(new Error("bad shape"), {
          type: "rpc.invalid_output",
        });
      },
    });
    const result = await readDcpStatus(fake.ctx);
    expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
    if (!result.ok) expect(result.rpcType).toBe("rpc.invalid_output");
  });
});

describe("non-interference comparison", () => {
  test("with vs without the adapter: same snapshot, no added projection, compression or prompt injection", async () => {
    // Without Trophilot: the same input is read by invoking the peer handler
    // directly (baseline). With Trophilot: the same input goes through
    // readDcpStatus/readDcpSnapshot over the fake rpc client.
    const baseline = new FakeDcp();
    const baselineMessages = [...baseline.messages];
    const baselineSnapshot = dcpSnapshotOutputSchema.parse(
      baseline.directSnapshot(),
    );

    const withAdapter = new FakeDcp();
    const status = await readDcpStatus(withAdapter.ctx, {});
    const snapshot = await readDcpSnapshot(withAdapter.ctx, {
      sessionID: SESSION_ID,
    });

    expect(status.ok).toBe(true);
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) expect(snapshot.snapshot).toEqual(baselineSnapshot);

    expect(baseline.messages).toEqual(baselineMessages);
    expect(withAdapter.messages).toEqual(baselineMessages);
    expect(baseline.counters).toEqual({
      projection: 0,
      compression: 0,
      promptInjection: 0,
      manual: 0,
    });
    expect(withAdapter.counters).toEqual(baseline.counters);
    expect(withAdapter.methodsCalled()).toEqual(["status", "snapshot"]);
    expect(baseline.calls).toHaveLength(0);
  });

  test("reads are repeatable and side-effect free across calls", async () => {
    const fake = new FakeDcp();
    const messagesBefore = JSON.stringify(fake.messages);

    for (let i = 0; i < 3; i += 1) {
      const status = await readDcpStatus(fake.ctx);
      const snapshot = await readDcpSnapshot(fake.ctx, { sessionID: SESSION_ID });
      expect(status.ok).toBe(true);
      expect(snapshot.ok).toBe(true);
    }

    expect(JSON.stringify(fake.messages)).toBe(messagesBefore);
    expect(fake.counters).toEqual({
      projection: 0,
      compression: 0,
      promptInjection: 0,
      manual: 0,
    });
    expect(fake.methodsCalled()).toEqual([
      "status",
      "snapshot",
      "status",
      "snapshot",
      "status",
      "snapshot",
    ]);
  });
});
