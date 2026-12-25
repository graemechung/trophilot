import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { ZodError } from "zod";
import {
  readQuotaSnapshot,
  type QuotaFailure,
  type ReadQuotaSnapshotRequest,
  type ReadQuotaSnapshotResult,
} from "../src/quota";

/**
 * Synthetic Quota RPC only: no real plugin, host, credentials, config,
 * service or network is involved. The fake RPC serves canned v6
 * snapshots shaped like `@slkiser/opencode-quota` `snapshot`
 * responses (`{ snapshot: QuotaSnapshot }`) and records how the adapter
 * called it, so tests can prove only `snapshot` is ever invoked.
 */

const NOW = 1_700_000_000_000;

type SnapshotHandler = (
  input: unknown,
  options: unknown,
) => Promise<unknown> | unknown;

function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "anthropic.weekly",
    providerId: "anthropic",
    label: "Weekly",
    type: "quota",
    method: "remote_api",
    authority: "provider_reported",
    window: "week",
    prominence: "primary",
    percentRemaining: 42,
    observedAtMs: NOW - 1000,
    ...overrides,
  };
}

function makeProvider(
  providerId = "anthropic",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    providerId,
    label: providerId,
    rows: [makeRow({ id: `${providerId}.weekly`, providerId })],
    okAtMs: NOW - 1000,
    refreshing: false,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 6,
    providers: [makeProvider()],
    resetNotices: [],
    generatedAtMs: NOW - 500,
    serverId: "server-test",
    revision: 1,
    ...overrides,
  };
}

function makeContext(
  handler: SnapshotHandler = async () => ({ snapshot: makeSnapshot() }),
) {
  const definitions: Array<unknown> = [];
  const calls: Array<{ input: unknown; options: unknown }> = [];
  const rpc = (definition: unknown) => {
    definitions.push(definition);
    return {
      snapshot: async (input: unknown, options: unknown) => {
        calls.push({ input, options });
        return handler(input, options);
      },
    };
  };
  const ctx = { rpc } as unknown as Pick<Plugin.Context, "rpc">;
  return { ctx, definitions, calls };
}

function definitionOf(definitions: readonly unknown[]): {
  id: string;
  methods: Record<string, unknown>;
  events: Record<string, unknown>;
} {
  return definitions[0] as {
    id: string;
    methods: Record<string, unknown>;
    events: Record<string, unknown>;
  };
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function failureOf(result: ReadQuotaSnapshotResult): QuotaFailure {
  if (result.ok) throw new Error("expected a quota failure result");
  return result;
}

/** Compile-only proof that the real SDK context satisfies the narrow rpc need. */
function checkRealContextCompatibility(ctx: Plugin.Context) {
  return readQuotaSnapshot(ctx, { sessionID: "ses_test", now: () => NOW });
}

function checkNarrowContextCompatibility(ctx: Pick<Plugin.Context, "rpc">) {
  return readQuotaSnapshot(ctx, { maxAgeMs: 60_000, now: () => NOW });
}

describe("synthetic RPC plumbing", () => {
  test("real SDK and narrow Pick contexts are compatible (compile-only)", () => {
    expect(typeof checkRealContextCompatibility).toBe("function");
    expect(typeof checkNarrowContextCompatibility).toBe("function");
  });

  test("calls only slkiser.opencode-quota snapshot with the session and signal", async () => {
    const { ctx, definitions, calls } = makeContext(async () => ({
      snapshot: makeSnapshot({ sessionID: "ses_test", sourceScope: "src-a" }),
    }));
    const controller = new AbortController();

    const result = await readQuotaSnapshot(ctx, {
      sessionID: "ses_test",
      sourceScope: "src-a",
      signal: controller.signal,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    expect(definitions).toHaveLength(1);
    const definition = definitionOf(definitions);
    expect(definition.id).toBe("slkiser.opencode-quota");
    expect(Object.keys(definition.methods)).toEqual(["snapshot"]);
    expect(Object.keys(definition.events)).toEqual(["changed"]);
    // Only sessionID travels to the RPC; the expected source is a local gate.
    expect(calls).toEqual([
      {
        input: { sessionID: "ses_test" },
        options: { signal: controller.signal },
      },
    ]);
    if (result.ok) {
      expect(result.requested).toEqual({
        sessionID: "ses_test",
        sourceScope: "src-a",
        maxAgeMs: 300_000,
        nowMs: NOW,
      });
      expect(result.providers).toHaveLength(1);
      expect(result.snapshot.providers).toEqual([...result.providers]);
      expect(result.exclusions).toEqual([]);
    }
  });

  test("omits sessionID from the RPC input when none was requested", async () => {
    const { ctx, calls } = makeContext(async () => ({
      snapshot: makeSnapshot({ sessionID: "ses_any" }),
    }));

    const result = await readQuotaSnapshot(ctx, { now: () => NOW });

    expect(result.ok).toBe(true);
    expect(calls).toEqual([{ input: {}, options: { signal: undefined } }]);
  });

  test("accepts a fixed nowMs instant and an agreeing injected clock", async () => {
    const fixed = makeContext();
    const fixedResult = await readQuotaSnapshot(fixed.ctx, { nowMs: NOW });
    expect(fixedResult.ok).toBe(true);
    if (fixedResult.ok) expect(fixedResult.requested.nowMs).toBe(NOW);

    const both = makeContext();
    const bothResult = await readQuotaSnapshot(both.ctx, {
      nowMs: NOW,
      now: () => NOW,
    });
    expect(bothResult.ok).toBe(true);
  });
});

describe("request validation", () => {
  test("invalid requests are rejected before any RPC call", async () => {
    const invalidRequests: Array<unknown> = [
      { sessionID: "   " },
      { sourceScope: "" },
      { expectedSourceScope: "  " },
      { maxAgeMs: -1 },
      { maxAgeMs: 1.5 },
      { maxAgeMs: Number.NaN },
      { nowMs: -1 },
      { nowMs: Number.POSITIVE_INFINITY },
      { now: () => "soon" },
      { now: () => Number.NaN },
      {
        now: () => {
          throw new Error("clock broke");
        },
      },
      { now: "not-a-function" },
      { nowMs: NOW, now: () => NOW + 1 },
      { signal: {} },
      { signal: "not-a-signal" },
      { sourceScope: "src-a", expectedSourceScope: "src-b" },
      { providerId: "anthropic" },
      null,
      "ses_test",
    ];

    for (const request of invalidRequests) {
      const { ctx, definitions, calls } = makeContext();
      const result = await readQuotaSnapshot(
        ctx,
        request as ReadQuotaSnapshotRequest,
      );
      const failure = failureOf(result);
      expect(failure.reason).toBe("invalid_input");
      expect(failure.message.length).toBeGreaterThan(0);
      expect(definitions).toHaveLength(0);
      expect(calls).toHaveLength(0);
    }
  });

  test("a context without an rpc function is invalid input, never a throw", async () => {
    for (const ctx of [undefined, null, {}, { rpc: "nope" }]) {
      const result = await readQuotaSnapshot(
        ctx as unknown as Pick<Plugin.Context, "rpc">,
        { now: () => NOW },
      );
      const failure = failureOf(result);
      expect(failure.reason).toBe("invalid_input");
      expect(failure.message).toContain("rpc");
    }
  });

  test("a pre-aborted signal never reaches the RPC", async () => {
    const { ctx, definitions } = makeContext();
    const result = await readQuotaSnapshot(ctx, {
      signal: AbortSignal.abort(),
      now: () => NOW,
    });
    expect(failureOf(result).reason).toBe("aborted");
    expect(definitions).toHaveLength(0);
  });
});

describe("session and source scope", () => {
  test("matching session and source are accepted", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ sessionID: "ses_test", sourceScope: "src-a" }),
    }));
    const result = await readQuotaSnapshot(ctx, {
      sessionID: "ses_test",
      sourceScope: "src-a",
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
  });

  test("expectedSourceScope is an accepted alias for the requested source", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ sourceScope: "src-a" }),
    }));
    const result = await readQuotaSnapshot(ctx, {
      expectedSourceScope: "src-a",
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.requested.sourceScope).toBe("src-a");
  });

  test("a snapshot for a different session is rejected whole", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ sessionID: "ses_other" }),
    }));
    const result = await readQuotaSnapshot(ctx, {
      sessionID: "ses_test",
      now: () => NOW,
    });
    const failure = failureOf(result);
    expect(failure.reason).toBe("session_mismatch");
    expect(failure.message).toContain("ses_other");
    expect(failure.message).toContain("ses_test");
    expect(failure.snapshot?.sessionID).toBe("ses_other");
  });

  test("a snapshot without a sessionID does not satisfy a named session", async () => {
    const { ctx } = makeContext();
    const result = await readQuotaSnapshot(ctx, {
      sessionID: "ses_test",
      now: () => NOW,
    });
    const failure = failureOf(result);
    expect(failure.reason).toBe("session_mismatch");
    expect(failure.message).toContain("(none)");
  });

  test("a snapshot from a different source scope is rejected whole", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ sourceScope: "src-other" }),
    }));
    const result = await readQuotaSnapshot(ctx, {
      sourceScope: "src-a",
      now: () => NOW,
    });
    const failure = failureOf(result);
    expect(failure.reason).toBe("source_mismatch");
    expect(failure.message).toContain("src-other");
    expect(failure.snapshot?.sourceScope).toBe("src-other");
  });

  test("a snapshot without a sourceScope does not satisfy a named source", async () => {
    const { ctx } = makeContext();
    const result = await readQuotaSnapshot(ctx, {
      sourceScope: "src-a",
      now: () => NOW,
    });
    expect(failureOf(result).reason).toBe("source_mismatch");
  });
});

describe("RPC failures", () => {
  test("rpc client creation failure is unavailable with the cause preserved", async () => {
    const failure = new Error("quota plugin is not loaded");
    const ctx = {
      rpc: () => {
        throw failure;
      },
    } as unknown as Pick<Plugin.Context, "rpc">;

    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const quotaFailure = failureOf(result);
    expect(quotaFailure.reason).toBe("unavailable");
    expect(quotaFailure.cause).toBe(failure);
  });

  test("a client without a snapshot method is unavailable", async () => {
    const ctx = {
      rpc: () => ({}),
    } as unknown as Pick<Plugin.Context, "rpc">;

    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("unavailable");
    expect(failure.message).toContain("snapshot");
  });

  test("a throwing snapshot call is unavailable with the cause preserved", async () => {
    const thrown = new Error("rpc backend exploded");
    const { ctx, calls } = makeContext(async () => {
      throw thrown;
    });

    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("unavailable");
    expect(failure.cause).toBe(thrown);
    expect(calls).toHaveLength(1);
  });

  test("an abort during the snapshot call reports aborted", async () => {
    const { ctx } = makeContext(async () => {
      throw abortError();
    });
    const controller = new AbortController();

    const result = await readQuotaSnapshot(ctx, {
      signal: controller.signal,
      now: () => NOW,
    });
    expect(failureOf(result).reason).toBe("aborted");
  });

  test("an abort signalled after a successful return still reports aborted", async () => {
    const controller = new AbortController();
    const { ctx } = makeContext(async () => {
      controller.abort();
      return { snapshot: makeSnapshot() };
    });

    const result = await readQuotaSnapshot(ctx, {
      signal: controller.signal,
      now: () => NOW,
    });
    expect(failureOf(result).reason).toBe("aborted");
  });
});

describe("output validation", () => {
  test("malformed RPC outputs are invalid_output with a zod cause", async () => {
    const providerWithoutRefreshing = makeProvider();
    delete providerWithoutRefreshing.refreshing;

    const outputs: Array<unknown> = [
      null,
      {},
      { snapshot: null },
      { snapshot: makeSnapshot({ version: 5 }) },
      { snapshot: makeSnapshot({ generatedAtMs: "soon" }) },
      { snapshot: makeSnapshot({ providers: {} }) },
      {
        snapshot: makeSnapshot({
          providers: [makeProvider("anthropic", { providerId: "" })],
        }),
      },
      {
        snapshot: makeSnapshot({
          providers: [
            makeProvider("anthropic", {
              rows: [makeRow({ type: "bogus" })],
            }),
          ],
        }),
      },
      {
        snapshot: makeSnapshot({
          providers: [
            makeProvider("anthropic", {
              rows: [
                makeRow({
                  used: { decimal: "12.3.4", unit: { kind: "count", unit: "request" } },
                }),
              ],
            }),
          ],
        }),
      },
      {
        snapshot: makeSnapshot({
          providers: [
            makeProvider("anthropic", {
              rows: [makeRow({ observedAtMs: -5 })],
            }),
          ],
        }),
      },
      {
        snapshot: makeSnapshot({
          providers: [providerWithoutRefreshing],
        }),
      },
      {
        snapshot: makeSnapshot({
          resetNotices: [{ id: 7 }],
        }),
      },
    ];

    for (const output of outputs) {
      const { ctx } = makeContext(async () => output);
      const result = await readQuotaSnapshot(ctx, { now: () => NOW });
      const failure = failureOf(result);
      expect(failure.reason).toBe("invalid_output");
      expect(failure.cause).toBeInstanceOf(ZodError);
      expect(failure.message.length).toBeGreaterThan(0);
    }
  });

  test("a version other than 6 names the version field", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ version: 5 }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("invalid_output");
    expect(failure.message).toContain("version");
  });

  test("a row providerId that disagrees with its provider is invalid_output", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [makeRow({ providerId: "openai" })],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("invalid_output");
    expect(failure.message).toContain("does not match provider anthropic");
  });

  test("a row id outside its provider prefix is invalid_output", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [makeRow({ id: "weekly" })],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("invalid_output");
    expect(failure.message).toContain("provider prefix anthropic.");
  });
});

describe("judgement instant after the RPC returns", () => {
  test("a snapshot generated while waiting is not rejected as future-dated", async () => {
    let current = NOW;
    let clockCalls = 0;
    const generatedAt = NOW + 30_000;
    const { ctx } = makeContext(async () => {
      // Time passes while the RPC is in flight; the server then builds
      // a snapshot timestamped after the request started.
      current = generatedAt;
      return {
        snapshot: makeSnapshot({
          generatedAtMs: generatedAt,
          providers: [
            makeProvider("anthropic", {
              okAtMs: generatedAt,
              rows: [makeRow({ observedAtMs: generatedAt })],
            }),
          ],
        }),
      };
    });

    const result = await readQuotaSnapshot(ctx, {
      now: () => {
        clockCalls += 1;
        return current;
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.requested.nowMs).toBe(generatedAt);
      expect(result.providers.map((provider) => provider.providerId)).toEqual([
        "anthropic",
      ]);
    }
    // One pre-RPC validation probe plus the post-return judgement read.
    expect(clockCalls).toBe(2);
  });

  test("a row expiring while waiting is not let through", async () => {
    let current = NOW;
    const judgedAt = NOW + 10_000;
    const { ctx } = makeContext(async () => {
      // The row expires at NOW + 5s, during the RPC wait.
      current = judgedAt;
      return {
        snapshot: makeSnapshot({
          providers: [
            makeProvider("anthropic", {
              okAtMs: NOW - 1000,
              rows: [
                makeRow({
                  observedAtMs: NOW - 1000,
                  expiresAtMs: NOW + 5000,
                }),
              ],
            }),
          ],
        }),
      };
    });

    const result = await readQuotaSnapshot(ctx, { now: () => current });
    const failure = failureOf(result);
    expect(failure.reason).toBe("stale");
    expect(failure.requested?.nowMs).toBe(judgedAt);
    expect(failure.message).toContain("expiresAtMs");
    expect(failure.message).toContain("has passed");
  });
});

describe("provider freshness", () => {
  test("default max age is 5 minutes and its exact boundary is usable", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [makeProvider("anthropic", { okAtMs: NOW - 300_000 })],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.requested.maxAgeMs).toBe(300_000);
  });

  test("a caller-specified max age is honoured at and beyond the boundary", async () => {
    const atBoundary = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [makeProvider("anthropic", { okAtMs: NOW - 60_000 })],
      }),
    }));
    const ok = await readQuotaSnapshot(atBoundary.ctx, {
      maxAgeMs: 60_000,
      now: () => NOW,
    });
    expect(ok.ok).toBe(true);

    const beyond = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [makeProvider("anthropic", { okAtMs: NOW - 60_001 })],
      }),
    }));
    const result = await readQuotaSnapshot(beyond.ctx, {
      maxAgeMs: 60_000,
      now: () => NOW,
    });
    const failure = failureOf(result);
    expect(failure.reason).toBe("stale");
    expect(failure.message).toContain("okAtMs age 60001ms");
    expect(failure.exclusions).toEqual([
      {
        providerId: "anthropic",
        reasons: ["okAtMs age 60001ms exceeds maxAgeMs 60000ms"],
      },
    ]);
  });

  test("checkedAtMs never substitutes for a missing okAtMs", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            okAtMs: undefined,
            checkedAtMs: NOW - 1000,
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("no_data");
    expect(failure.message).toContain("missing okAtMs");
    expect(failure.message).toContain("checkedAtMs is not a substitute");
    expect(failure.snapshot?.providers).toHaveLength(1);
  });

  test("a future okAtMs is rejected as future", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [makeProvider("anthropic", { okAtMs: NOW + 1 })],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("future");
    expect(failure.message).toContain("okAtMs");
    expect(failure.message).toContain("in the future");
  });

  test("a provider with an error is rejected by its error code, without parsing detail", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            error: { code: "timeout", detail: "diagnostic prose" },
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("provider_error");
    expect(failure.message).toContain("provider reported error timeout");
    expect(failure.message).not.toContain("diagnostic prose");
  });

  test("a refreshing provider with a fresh okAtMs still yields its last good rows", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [makeProvider("anthropic", { refreshing: true })],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    expect(result.ok).toBe(true);
  });

  test("a future generatedAtMs rejects the whole snapshot as future", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ generatedAtMs: NOW + 1 }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("future");
    expect(failure.message).toContain("generatedAtMs");
  });

  test("an empty providers array is no_data", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ providers: [] }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("no_data");
    expect(failure.message).toContain("contains no providers");
    expect(failure.exclusions).toEqual([]);
    expect(failure.snapshot?.providers).toEqual([]);
  });

  test("providers with no rows at all are no_data", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [makeProvider("anthropic", { rows: [] })],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("no_data");
    expect(failure.message).toContain("provider has no rows");
  });
});

describe("row freshness and partial results", () => {
  test("an entirely dropped duplicate keeps its diagnostics but cannot claim row scope", async () => {
    const duplicate = makeProvider("anthropic", { rows: [makeRow({ expiresAtMs: NOW })] });
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ providers: [makeProvider(), duplicate] }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.providers).toHaveLength(1);
    expect(result.exclusions).toStrictEqual([{
      providerId: "anthropic",
      reasons: [`row anthropic.weekly: expiresAtMs ${NOW} has passed`],
    }]);
    expect(result.exclusions[0]).not.toHaveProperty("droppedRows");
  });

  test("provider-level failures omit droppedRows entirely", async () => {
    for (const overrides of [
      { okAtMs: undefined }, { okAtMs: NOW + 1 }, { okAtMs: NOW - 60_001 },
      { error: { code: "timeout" } }, { rows: [] },
    ]) {
      const { ctx } = makeContext(async () => ({
        snapshot: makeSnapshot({ providers: [makeProvider("anthropic", overrides)] }),
      }));
      const failure = failureOf(await readQuotaSnapshot(ctx, { now: () => NOW, maxAgeMs: 60_000 }));
      expect(failure.exclusions).toHaveLength(1);
      expect(failure.exclusions![0]).not.toHaveProperty("droppedRows");
    }
  });

  test("all dropped rows retain only supplied identity, one per reason, without account diagnostics", async () => {
    const account = "private-account-42";
    const rows = [
      makeRow({ account, expiresAtMs: NOW, observedAtMs: NOW - 70_000 }),
      makeRow({ id: "anthropic.five_hour", type: "usage", window: undefined, expiresAtMs: NOW }),
    ];
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({ providers: [makeProvider("anthropic", { rows })] }),
    }));
    const failure = failureOf(await readQuotaSnapshot(ctx, { now: () => NOW, maxAgeMs: 60_000 }));
    const exclusion = failure.exclusions?.[0];
    expect(exclusion?.reasons).toHaveLength(2);
    expect(exclusion?.droppedRows).toStrictEqual([
      { id: "anthropic.weekly", account, window: "week", type: "quota" },
      { id: "anthropic.five_hour", type: "usage" },
    ]);
    expect(JSON.stringify(exclusion?.reasons)).not.toContain(account);
    expect(failure.message).not.toContain(account);
  });

  test("stale rows are filtered out while fresh rows of the provider succeed", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [
              makeRow({ id: "anthropic.stale", observedAtMs: NOW - 70_000 }),
              makeRow({ id: "anthropic.fresh" }),
            ],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, {
      maxAgeMs: 60_000,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.providers).toHaveLength(1);
      expect(result.providers[0]?.rows.map((row) => row.id)).toEqual([
        "anthropic.fresh",
      ]);
      expect(result.exclusions).toHaveLength(1);
      expect(result.exclusions[0]?.droppedRows).toStrictEqual([
        { id: "anthropic.stale", type: "quota", window: "week" },
      ]);
      expect(result.exclusions[0]?.reasons.join(" ")).toContain("anthropic.stale");
      expect(result.exclusions[0]?.reasons.join(" ")).toContain(
        "observedAtMs age 70000ms",
      );
    }
  });

  test("rows observed exactly at max age or expiring after now are kept", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [
              makeRow({
                id: "anthropic.boundary",
                observedAtMs: NOW - 60_000,
                expiresAtMs: NOW + 1,
              }),
              makeRow({
                id: "anthropic.untimed",
                observedAtMs: undefined,
                expiresAtMs: undefined,
              }),
            ],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, {
      maxAgeMs: 60_000,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.providers[0]?.rows.map((row) => row.id)).toEqual([
        "anthropic.boundary",
        "anthropic.untimed",
      ]);
    }
  });

  test("a future-dated only row makes the provider future", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [makeRow({ observedAtMs: NOW + 1000 })],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("future");
    expect(failure.message).toContain("observedAtMs");
  });

  test("a row expiring exactly now is expired", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [makeRow({ expiresAtMs: NOW })],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("stale");
    expect(failure.message).toContain("expiresAtMs");
    expect(failure.message).toContain("has passed");
  });

  test("a row whose resetsAt has passed is expired", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [makeRow({ resetsAt: new Date(NOW).toISOString() })],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("stale");
    expect(failure.message).toContain("resetsAt");
  });

  test("a row with a future windowStartedAt is filtered as future", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", {
            rows: [
              makeRow({
                windowStartedAt: new Date(NOW + 1000).toISOString(),
              }),
            ],
          }),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    const failure = failureOf(result);
    expect(failure.reason).toBe("future");
    expect(failure.message).toContain("windowStartedAt");
  });

  test("a fresh provider succeeds alongside an errored provider", async () => {
    const { ctx } = makeContext(async () => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider("anthropic", { error: { code: "network" } }),
          makeProvider("openai"),
        ],
      }),
    }));
    const result = await readQuotaSnapshot(ctx, { now: () => NOW });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.providers.map((provider) => provider.providerId)).toEqual([
        "openai",
      ]);
      expect(result.snapshot.providers[0]?.providerId).toBe("openai");
      expect(result.exclusions).toEqual([
        {
          providerId: "anthropic",
          reasons: ["provider reported error network"],
        },
      ]);
    }
  });

  test("no caching: consecutive calls hit the synthetic RPC each time", async () => {
    const { ctx, calls } = makeContext();
    const first = await readQuotaSnapshot(ctx, { now: () => NOW });
    const second = await readQuotaSnapshot(ctx, { now: () => NOW });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
