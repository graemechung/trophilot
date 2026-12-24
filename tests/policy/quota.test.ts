import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import {
  readQuotaSnapshot,
  type QuotaSnapshotSuccess,
  type ReadQuotaSnapshotRequest,
} from "../../src/quota";
import type { BackendStateQuota } from "../../src/index";
import {
  evaluateQuota,
  type QuotaEvaluation,
  type QuotaJudgement,
  type QuotaUnknown,
  type QuotaUnknownReason,
} from "../../src/policy/quota";

/**
 * Synthetic inputs only: no plugin, host, credentials, config or network.
 * The fake RPC answers the real `readQuotaSnapshot` adapter with canned v6
 * snapshots shaped like `@slkiser/opencode-quota`, so the policy is judged
 * on exactly what the adapter hands its callers. Receipt- and provider-level
 * cases the adapter never produces use a hand-built success result instead.
 */

const NOW = 1_700_000_000_000;
const MAX_AGE_MS = 300_000;
const RESET_AT = new Date(NOW + 3_600_000).toISOString();
const MODEL_PROVIDER = "zhipuai-coding-plan";

type Overrides = Record<string, unknown>;

function makeRow(overrides: Overrides = {}): Overrides {
  return {
    id: "zhipu.five_hour",
    providerId: "zhipu",
    account: "account-primary",
    label: "5h limit",
    type: "quota",
    method: "remote_api",
    authority: "provider_reported",
    window: "five_hour",
    prominence: "primary",
    percentRemaining: 40,
    observedAtMs: NOW - 1000,
    resetsAt: RESET_AT,
    ...overrides,
  };
}

function makeProvider(overrides: Overrides = {}): Overrides {
  return {
    providerId: "zhipu",
    label: "Zhipu Coding Plan",
    rows: [makeRow()],
    okAtMs: NOW - 1000,
    refreshing: false,
    ...overrides,
  };
}

function makeOtherProvider(overrides: Overrides = {}): Overrides {
  return makeProvider({
    providerId: "anthropic",
    label: "Anthropic",
    rows: [
      makeRow({
        providerId: "anthropic",
        id: "anthropic.five_hour",
        account: "claude",
      }),
    ],
    ...overrides,
  });
}

function makeSnapshot(overrides: Overrides = {}): Overrides {
  return {
    version: 6,
    providers: [makeProvider()],
    resetNotices: [],
    generatedAtMs: NOW - 500,
    serverId: "server-synthetic",
    revision: 1,
    ...overrides,
  };
}

/** A snapshot whose single zhipu provider carries exactly `rows`. */
function zhipuWith(rows: Overrides[], provider: Overrides = {}): () => unknown {
  return () => ({ snapshot: makeSnapshot({ providers: [makeProvider({ rows, ...provider })] }) });
}

function makeContext(handler: () => unknown): Pick<Plugin.Context, "rpc"> {
  return {
    rpc: () => ({ snapshot: async () => handler() }),
  } as unknown as Pick<Plugin.Context, "rpc">;
}

type ReadResult = Awaited<ReturnType<typeof readQuotaSnapshot>>;

async function read(
  handler: () => unknown = () => ({ snapshot: makeSnapshot() }),
  request: Partial<ReadQuotaSnapshotRequest> = {},
): Promise<ReadResult> {
  return readQuotaSnapshot(makeContext(handler), { nowMs: NOW, ...request });
}

/** The adapter's success shape, hand-built for receipt and provider edits. */
function makeSuccess(overrides: Overrides = {}): QuotaSnapshotSuccess {
  return {
    ok: true,
    snapshot: makeSnapshot(),
    providers: [makeProvider()],
    requested: { maxAgeMs: MAX_AGE_MS, nowMs: NOW },
    exclusions: [],
    ...overrides,
  } as unknown as QuotaSnapshotSuccess;
}

function unknownWith(reason: QuotaUnknownReason): QuotaUnknown {
  return { status: "unknown", reason };
}

/** The expected judgement: a default sufficient summary with individual fields overridden. */
function judgement(
  status: "sufficient" | "insufficient",
  overrides: Partial<QuotaJudgement> = {},
): QuotaEvaluation {
  const summary: QuotaJudgement = {
    providerId: "zhipu",
    percentRemaining: 40,
    minimumPercent: 20,
    resetsAt: RESET_AT,
    accounts: 1,
    refreshing: false,
    weekly: false,
    ...overrides,
  };
  // Branched so that each result carries a single status literal.
  return status === "sufficient" ? { status, ...summary } : { status, ...summary };
}

function judge(
  result: ReadResult | BackendStateQuota,
  nowMs = NOW,
  minimumPercent = 20,
): QuotaEvaluation {
  return evaluateQuota(result, MODEL_PROVIDER, nowMs, minimumPercent);
}

describe("synthetic RPC through the real adapter", () => {
  test("a fresh five-hour row above the threshold is sufficient with a safe summary", async () => {
    expect(judge(await read())).toEqual(judgement("sufficient"));
  });

  test("a fresh five-hour row below the threshold is insufficient", async () => {
    const result = await read(zhipuWith([makeRow({ percentRemaining: 10 })]));
    expect(judge(result)).toEqual(judgement("insufficient", { percentRemaining: 10 }));
  });

  test("the lowest account row decides and lends its reset time; accounts are counted, not named", async () => {
    // Each row resets at a different time; only the lowest row's may be reported.
    const resetsIn = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
    const result = await read(
      zhipuWith([
        makeRow({ id: "zhipu.a", account: "someone@example.com", percentRemaining: 55, resetsAt: resetsIn(15) }),
        makeRow({ id: "zhipu.b", account: "other@example.com", percentRemaining: 12, resetsAt: resetsIn(90) }),
        makeRow({ id: "zhipu.c", account: "someone@example.com", percentRemaining: 80, resetsAt: resetsIn(30) }),
      ]),
    );
    const evaluation = judge(result);
    expect(evaluation).toEqual(
      judgement("insufficient", { percentRemaining: 12, resetsAt: resetsIn(90), accounts: 2 }),
    );
    expect(JSON.stringify(evaluation)).not.toContain("example.com");
  });

  test("a refreshing provider keeps its valid evidence and says so", async () => {
    const result = await read(zhipuWith([makeRow()], { refreshing: true }));
    expect(judge(result)).toEqual(judgement("sufficient", { refreshing: true }));
  });

  test("a target with any adapter exclusion is unknown even when its other rows look fine", async () => {
    const result = await read(
      zhipuWith([
        makeRow({ id: "zhipu.fresh", percentRemaining: 40 }),
        makeRow({ id: "zhipu.stale", percentRemaining: 5, observedAtMs: NOW - MAX_AGE_MS - 1 }),
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.exclusions.map((entry) => entry.providerId)).toEqual(["zhipu"]);
    expect(judge(result)).toEqual(unknownWith("target_excluded"));
  });

  test("a target the adapter dropped entirely is unknown as excluded, not missing", async () => {
    const result = await read(
      zhipuWith([makeRow()], { okAtMs: NOW - MAX_AGE_MS - 1 }),
    );
    expect(judge(result)).toEqual(unknownWith("read_failed"));

    const withOther = await read(() => ({
      snapshot: makeSnapshot({
        providers: [makeProvider({ okAtMs: NOW - MAX_AGE_MS - 1 }), makeOtherProvider()],
      }),
    }));
    expect(withOther.ok).toBe(true);
    if (withOther.ok) {
      expect(withOther.providers.map((provider) => provider.providerId)).toEqual(["anthropic"]);
    }
    expect(judge(withOther)).toEqual(unknownWith("target_excluded"));
  });

  test("another provider's exclusion or error never blocks the target", async () => {
    const result = await read(() => ({
      snapshot: makeSnapshot({
        providers: [
          makeOtherProvider({
            rows: [
              makeRow({
                providerId: "anthropic",
                id: "anthropic.stale",
                observedAtMs: NOW - MAX_AGE_MS - 1,
              }),
            ],
          }),
          makeProvider(),
          makeOtherProvider({ error: { code: "network", detail: "diagnostic prose" } }),
        ],
      }),
    }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.exclusions.map((entry) => entry.providerId)).toEqual(["anthropic", "anthropic"]);
    }
    expect(judge(result)).toEqual(judgement("sufficient"));
  });

  test("failures, including ones carrying a diagnostic snapshot, are unknown without their diagnostics", async () => {
    const stale = await read(zhipuWith([makeRow()], { okAtMs: NOW - MAX_AGE_MS - 1 }));
    const mismatch = await read(() => ({ snapshot: makeSnapshot({ sessionID: "ses_other" }) }), {
      sessionID: "ses_test",
    });
    expect(stale.ok).toBe(false);
    expect(mismatch.ok).toBe(false);
    if (!stale.ok) expect(stale.snapshot?.providers).toHaveLength(1);
    for (const failure of [stale, mismatch]) {
      const evaluation = judge(failure);
      expect(evaluation).toEqual(unknownWith("read_failed"));
      expect(JSON.stringify(evaluation)).not.toContain("account-primary");
    }
  });

  test("BackendStateQuota states are accepted: not requested, failed and successful", async () => {
    expect(evaluateQuota({ requested: false }, MODEL_PROVIDER, NOW, 20)).toEqual(
      unknownWith("not_requested"),
    );
    expect(evaluateQuota({ ok: false, reason: "stale" }, MODEL_PROVIDER, NOW, 20)).toEqual(
      unknownWith("read_failed"),
    );
    const state: BackendStateQuota = await read();
    expect(judge(state)).toEqual(judgement("sufficient"));
  });

  test("the evaluation carries only the summary, never the raw result", async () => {
    const evaluation = judge(await read());
    expect(Object.keys(evaluation).sort()).toEqual([
      "accounts",
      "minimumPercent",
      "percentRemaining",
      "providerId",
      "refreshing",
      "resetsAt",
      "status",
      "weekly",
    ]);
    const unknown = judge({ requested: false });
    expect(Object.keys(unknown).sort()).toEqual(["reason", "status"]);
    // Raw values must not leak in either state...
    for (const raw of ["account-primary", "Zhipu Coding Plan", "5h limit", "zhipu.five_hour", "server-synthetic"]) {
      expect(JSON.stringify(evaluation)).not.toContain(raw);
      expect(JSON.stringify(unknown)).not.toContain(raw);
    }
    // ...and the judgement repeats no adapter fields beyond the summary.
    for (const key of ["observedAtMs", "okAtMs", "requested", "snapshot", "exclusions"]) {
      expect(JSON.stringify(evaluation)).not.toContain(key);
    }
  });
});

describe("judgement inputs and the read receipt", () => {
  test("thresholds 0 and 100 are valid; anything outside or non-finite is unknown", async () => {
    const result = await read();
    expect(judge(result, NOW, 0)).toEqual(judgement("sufficient", { minimumPercent: 0 }));
    expect(judge(result, NOW, 40)).toEqual(judgement("sufficient", { minimumPercent: 40 }));
    expect(judge(result, NOW, 100)).toEqual(judgement("insufficient", { minimumPercent: 100 }));
    for (const minimumPercent of [-1, 100.5, Number.NaN, Infinity, -Infinity]) {
      expect(evaluateQuota(result, MODEL_PROVIDER, NOW, minimumPercent)).toEqual(
        unknownWith("invalid_input"),
      );
    }
    expect(
      evaluateQuota(result, MODEL_PROVIDER, NOW, undefined as unknown as number),
    ).toEqual(unknownWith("invalid_input"));
  });

  test("a missing, non-finite or negative judgement instant is unknown", async () => {
    const result = await read();
    for (const nowMs of [Number.NaN, Infinity, -Infinity, -1, undefined]) {
      expect(evaluateQuota(result, MODEL_PROVIDER, nowMs as number, 20)).toEqual(
        unknownWith("invalid_input"),
      );
    }
  });

  test("the receipt's nowMs and maxAgeMs must be present, finite and nonnegative", async () => {
    for (const requested of [
      { nowMs: NOW },
      { maxAgeMs: MAX_AGE_MS },
      { maxAgeMs: MAX_AGE_MS, nowMs: Number.NaN },
      { maxAgeMs: Infinity, nowMs: NOW },
      { maxAgeMs: -1, nowMs: NOW },
      { maxAgeMs: MAX_AGE_MS, nowMs: -1 },
    ]) {
      expect(judge(makeSuccess({ requested }))).toEqual(unknownWith("invalid_receipt"));
    }
  });

  test("the judgement instant may not precede the receipt; equal and later are fine", async () => {
    const result = await read();
    expect(judge(result, NOW - 1)).toEqual(unknownWith("invalid_receipt"));
    expect(judge(result, NOW)).toEqual(judgement("sufficient"));
    expect(judge(result, NOW + 1000)).toEqual(judgement("sufficient"));
  });
});

describe("provider mapping and target", () => {
  test("only registered model provider IDs reach the zhipu quota, even with data present", async () => {
    const result = await read();
    expect(judge(result)).toEqual(judgement("sufficient"));
    for (const id of ["anthropic", "zhipuai", "Zhipu", "", "zhipu/glm"]) {
      expect(evaluateQuota(result, id, NOW, 20)).toEqual(unknownWith("unknown_provider"));
    }
  });

  test("a snapshot without the target provider is unknown", async () => {
    const result = await read(() => ({ snapshot: makeSnapshot({ providers: [makeOtherProvider()] }) }));
    expect(result.ok).toBe(true);
    expect(judge(result)).toEqual(unknownWith("missing_target"));
  });

  test("two providers naming the target are unknown", async () => {
    const result = await read(() => ({
      snapshot: makeSnapshot({
        providers: [
          makeProvider(),
          makeProvider({ rows: [makeRow({ id: "zhipu.other", account: "other" })] }),
        ],
      }),
    }));
    expect(result.ok).toBe(true);
    expect(judge(result)).toEqual(unknownWith("duplicate_target"));
  });
});

describe("row selection", () => {
  test("window wins: a five_hour window counts under any id, another window never falls back to the id", async () => {
    const renamed = await read(zhipuWith([makeRow({ id: "zhipu.5h" })]));
    expect(judge(renamed)).toEqual(judgement("sufficient"));
    const masked = await read(zhipuWith([makeRow({ window: "day", percentRemaining: 5 })]));
    expect(judge(masked)).toEqual(unknownWith("missing_window"));
  });

  test("only a missing window falls back to the .five_hour id suffix", async () => {
    const suffixed = await read(zhipuWith([makeRow({ window: undefined })]));
    expect(judge(suffixed)).toEqual(judgement("sufficient"));
    const unnamed = await read(zhipuWith([makeRow({ window: undefined, id: "zhipu.quota" })]));
    expect(judge(unnamed)).toEqual(unknownWith("missing_window"));
  });

  test("non-quota rows with a five-hour window are not balance evidence", async () => {
    const result = await read(zhipuWith([makeRow({ type: "usage", percentRemaining: 95 })]));
    expect(result.ok).toBe(true);
    expect(judge(result)).toEqual(unknownWith("missing_window"));
  });

  test("weekly rows only report existence and never decide", async () => {
    const weekly = (overrides: Overrides) =>
      makeRow({ id: "zhipu.w", label: "Weekly", window: "week", percentRemaining: 1, ...overrides });

    const explicit = await read(zhipuWith([makeRow(), weekly({})]));
    expect(judge(explicit)).toEqual(judgement("sufficient", { weekly: true }));
    const suffixed = await read(zhipuWith([makeRow(), weekly({ id: "zhipu.weekly", window: undefined })]));
    expect(judge(suffixed)).toEqual(judgement("sufficient", { weekly: true }));
    const masked = await read(zhipuWith([makeRow(), weekly({ id: "zhipu.weekly", window: "day" })]));
    expect(judge(masked)).toEqual(judgement("sufficient", { weekly: false }));
    const onlyWeekly = await read(zhipuWith([weekly({ type: "usage" })]));
    expect(judge(onlyWeekly)).toEqual(unknownWith("missing_window"));
  });
});

describe("percent boundaries", () => {
  test("zero balance is insufficient even at a zero threshold; any positive balance meeting it is sufficient", async () => {
    const empty = await read(zhipuWith([makeRow({ percentRemaining: 0 })]));
    expect(judge(empty, NOW, 0)).toEqual(
      judgement("insufficient", { percentRemaining: 0, minimumPercent: 0 }),
    );
    const tiny = await read(zhipuWith([makeRow({ percentRemaining: 0.5 })]));
    expect(judge(tiny, NOW, 0)).toEqual(judgement("sufficient", { percentRemaining: 0.5, minimumPercent: 0 }));
    expect(judge(tiny, NOW, 1)).toEqual(
      judgement("insufficient", { percentRemaining: 0.5, minimumPercent: 1 }),
    );
  });

  test("a balance exactly at the threshold is sufficient; below is insufficient", async () => {
    const result = await read();
    expect(judge(result, NOW, 40)).toEqual(judgement("sufficient", { minimumPercent: 40 }));
    expect(judge(result, NOW, 40.0001)).toEqual(
      judgement("insufficient", { minimumPercent: 40.0001 }),
    );
    const full = await read(zhipuWith([makeRow({ percentRemaining: 100 })]));
    expect(judge(full, NOW, 100)).toEqual(
      judgement("sufficient", { percentRemaining: 100, minimumPercent: 100 }),
    );
  });

  test("any five-hour row with a missing or out-of-range percent makes the whole target unknown", async () => {
    for (const percentRemaining of [undefined, -0.5, 100.5, 150]) {
      const result = await read(
        zhipuWith([makeRow({ id: "zhipu.good" }), makeRow({ id: "zhipu.bad", percentRemaining })]),
      );
      expect(result.ok).toBe(true);
      expect(judge(result)).toEqual(unknownWith("invalid_percent"));
    }
    const nan = makeSuccess({ providers: [makeProvider({ rows: [makeRow({ percentRemaining: NaN })] })] });
    expect(judge(nan)).toEqual(unknownWith("invalid_percent"));
  });
});

describe("opencodeProviderId consistency", () => {
  test("a row's opencodeProviderId must map to the same quota provider when present", async () => {
    for (const opencodeProviderId of ["glm-coding-plan", "zhipu"]) {
      const result = await read(zhipuWith([makeRow({ opencodeProviderId })]));
      expect(judge(result)).toEqual(judgement("sufficient"));
    }
    for (const opencodeProviderId of ["anthropic", "zhipuai", "zhipu "]) {
      const result = await read(
        zhipuWith([
          makeRow({ id: "zhipu.good" }),
          makeRow({ id: "zhipu.bad", account: "other", opencodeProviderId }),
        ]),
      );
      expect(result.ok).toBe(true);
      expect(judge(result)).toEqual(unknownWith("provider_mismatch"));
    }
  });
});

describe("freshness re-check at the judgement instant", () => {
  test("okAtMs and observedAtMs stay valid up to the receipt's max age, inclusively", async () => {
    const okLimit = NOW + MAX_AGE_MS - 1000;
    const result = await read();
    expect(judge(result, okLimit)).toEqual(judgement("sufficient"));
    expect(judge(result, okLimit + 1)).toEqual(unknownWith("stale"));

    const observed = await read(zhipuWith([makeRow({ observedAtMs: NOW - 2000 })]));
    const observedLimit = NOW + MAX_AGE_MS - 2000;
    expect(judge(observed, observedLimit)).toEqual(judgement("sufficient"));
    expect(judge(observed, observedLimit + 1)).toEqual(unknownWith("stale"));
  });

  test("reaching the expiry or reset time makes the row unusable; just before is fine", async () => {
    const expiring = await read(zhipuWith([makeRow({ expiresAtMs: NOW + 5000 })]));
    expect(judge(expiring, NOW + 4999)).toEqual(judgement("sufficient"));
    expect(judge(expiring, NOW + 5000)).toEqual(unknownWith("stale"));

    const resetsAt = new Date(NOW + 5000).toISOString();
    const resetting = await read(zhipuWith([makeRow({ resetsAt })]));
    expect(judge(resetting, NOW + 4999)).toEqual(judgement("sufficient", { resetsAt }));
    expect(judge(resetting, NOW + 5000)).toEqual(unknownWith("stale"));
  });

  test("a target without a success time is unknown", () => {
    expect(judge(makeSuccess({ providers: [makeProvider({ okAtMs: undefined })] }))).toEqual(
      unknownWith("stale"),
    );
  });

  test("a lowest row without a reset time reports null; rows without an account count as one", async () => {
    const unreset = await read(zhipuWith([makeRow({ resetsAt: undefined })]));
    expect(judge(unreset)).toEqual(judgement("sufficient", { resetsAt: null }));

    const unnamed = await read(
      zhipuWith([
        makeRow({ id: "zhipu.a", account: undefined }),
        makeRow({ id: "zhipu.b", account: undefined, percentRemaining: 30 }),
      ]),
    );
    expect(judge(unnamed)).toEqual(judgement("sufficient", { percentRemaining: 30, accounts: 1 }));
  });
});
