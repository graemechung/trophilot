import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { ZodError } from "zod";
import {
  applySlimPresetAndConfirm,
  readSlimPreset,
  slimConfirmDefaultTimeoutMs,
  type ApplySlimPresetAndConfirmRequest,
  type ApplySlimPresetAndConfirmResult,
  type SlimConfirmFailureReason,
  type SlimPresetState,
  type SlimRpcContext,
} from "../src/slim";

/**
 * Synthetic Slim RPC peer only: an in-memory session state that `apply`
 * binds and `read` returns, with hooks to delay, throw, honour or ignore the
 * signal and commit late. No host, Slim plugin, config file, storage, session
 * store or network is involved, and nothing here writes configuration.
 */

const hang = () => new Promise<never>(() => {});
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function bound(
  presetName = "deep-work",
  sessionID = "ses_test",
): SlimPresetState {
  return {
    sessionID,
    status: "bound",
    presetName,
    selection: "explicit",
    affects: "future-children-only",
  };
}

function unbound(sessionID = "ses_test"): SlimPresetState {
  return {
    sessionID,
    status: "unbound",
    presetName: null,
    affects: "future-children-only",
  };
}

function abortError(): Error {
  return Object.assign(new Error("The operation was aborted"), {
    name: "AbortError",
  });
}

/** Declared Slim read error as the host client surfaces it. */
const locationMismatch = () => ({
  type: "session_location_mismatch",
  message: "Session preset session/location mismatch",
  data: null,
});

type Input = { readonly sessionID: string; readonly presetName?: string };

class FakeSlim {
  state: SlimPresetState = unbound();
  readonly log: string[] = [];
  readonly reads: Input[] = [];
  readonly applies: Input[] = [];
  /** Signal per call, in order: [pre-read, apply, read-back]. */
  readonly signals: Array<AbortSignal | undefined> = [];
  onRead: ((signal?: AbortSignal) => unknown) | null = null;
  onApply: ((input: Input, signal?: AbortSignal) => unknown) | null = null;

  context(): SlimRpcContext {
    const rpc = () => ({
      read: async (input: Input, options?: { signal?: AbortSignal }) => {
        this.log.push("read");
        this.reads.push(input);
        this.signals.push(options?.signal);
        return this.onRead ? this.onRead(options?.signal) : this.state;
      },
      apply: async (input: Input, options?: { signal?: AbortSignal }) => {
        this.log.push("apply");
        this.applies.push(input);
        this.signals.push(options?.signal);
        if (this.onApply) return this.onApply(input, options?.signal);
        this.state = bound(input.presetName);
        return this.state;
      },
    });
    return { rpc } as unknown as SlimRpcContext;
  }
}

const request = { sessionID: "ses_test", presetName: "deep-work" } as const;

/** The failure branch of the result; table rows state the fields they pin. */
type Failure = Extract<ApplySlimPresetAndConfirmResult, { readonly ok: false }>;

/** Narrows a result the test expects to be a failure. */
function failureOf(result: ApplySlimPresetAndConfirmResult) {
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result)}`);
  return result;
}

/** Compile-only proof that the real SDK context satisfies the narrow needs. */
function checkRealContextCompatibility(ctx: Plugin.Context) {
  return applySlimPresetAndConfirm(ctx, { ...request });
}

describe("applySlimPresetAndConfirm", () => {
  test("real SDK context is compatible with Pick<Plugin.Context, 'rpc'> (compile-only)", () => {
    expect(typeof checkRealContextCompatibility).toBe("function");
  });

  test("confirms one apply with an independent read-back, even when the caller cancels during it", async () => {
    for (const cancelDuringReadBack of [false, true]) {
      const fake = new FakeSlim();
      fake.state = bound("quick");
      const controller = new AbortController();
      if (cancelDuringReadBack) {
        fake.onRead = () => {
          if (fake.reads.length === 2) controller.abort();
          return fake.state;
        };
      }

      const result = await applySlimPresetAndConfirm(fake.context(), {
        ...request,
        signal: controller.signal,
      });

      expect(result).toEqual({
        ok: true,
        confirmed: true,
        before: bound("quick"),
        receipt: bound(),
        observed: bound(),
      });
      expect(fake.log).toEqual(["read", "apply", "read"]);
      expect(fake.applies).toEqual([request]);
      expect(fake.reads).toEqual([{ sessionID: "ses_test" }, { sessionID: "ses_test" }]);

      // Each step ran on its own derived signal: none aborted, none the
      // caller's own object, and the read-back's unaffected by the caller.
      for (const signal of fake.signals) {
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
        expect(signal).not.toBe(controller.signal);
      }
      expect(new Set(fake.signals).size).toBe(3);
      expect(controller.signal.aborted).toBe(cancelDuringReadBack);
    }
  });

  test("invalid requests never reach the RPC client", async () => {
    const invalid: unknown[] = [
      null,
      undefined,
      "ses_test",
      [],
      {},
      { sessionID: "ses_test" },
      { presetName: "deep-work" },
      { sessionID: "", presetName: "deep-work" },
      { sessionID: "   ", presetName: "deep-work" },
      { sessionID: "ses_test", presetName: "" },
      { sessionID: "ses_test", presetName: "   " },
      { sessionID: 42, presetName: "deep-work" },
      { sessionID: "ses_test", presetName: 42 },
      { ...request, extra: true },
      { ...request, signal: 42 },
      { ...request, signal: { aborted: false } },
      { ...request, timeoutMs: 0 },
      { ...request, timeoutMs: -1 },
      { ...request, timeoutMs: NaN },
      { ...request, timeoutMs: Infinity },
      { ...request, timeoutMs: "5" },
      { ...request, timeoutMs: null },
      { ...request, timeoutMs: 2 ** 31 },
    ];

    for (const value of invalid) {
      const fake = new FakeSlim();
      const result = failureOf(
        await applySlimPresetAndConfirm(
          fake.context(),
          value as ApplySlimPresetAndConfirmRequest,
        ),
      );

      expect(result).toEqual({
        ok: false,
        confirmed: false,
        reason: "invalid_input",
        stage: "preread",
        message: expect.any(String),
        cause: expect.any(ZodError),
      });
      expect(fake.log).toEqual([]);
    }
  });

  test("nothing is read or written when the caller already cancelled", async () => {
    const fake = new FakeSlim();

    const result = failureOf(
      await applySlimPresetAndConfirm(fake.context(), {
        ...request,
        signal: AbortSignal.abort(),
      }),
    );

    expect(result).toEqual({
      ok: false,
      confirmed: false,
      reason: "aborted",
      stage: "preread",
      message: expect.stringContaining("no write was sent"),
    });
    expect(fake.log).toEqual([]);
  });

  test("a failed pre-read keeps its reason, and nothing is written", async () => {
    /** `[expected reason, peer during the pre-read, further expected fields]` */
    const cases: Array<
      [SlimConfirmFailureReason, (controller: AbortController) => unknown, Partial<Failure>]
    > = [
      ["unavailable", () => { throw new Error("slim plugin not loaded"); }, { cause: expect.any(Error) }],
      ["location_mismatch", () => { throw locationMismatch(); }, { cause: locationMismatch() }],
      ["invalid_output", () => ({ ...bound(), affects: "now" }), { cause: expect.any(ZodError) }],
      ["mismatch", () => bound("deep-work", "ses_other"), {}],
      ["timeout", () => hang(), {}],
      // The peer ignores the cancellation, whether by answering or by hanging.
      ["aborted", (controller) => { controller.abort(); return unbound(); }, {}],
      ["aborted", (controller) => { controller.abort(); return hang(); }, {}],
    ];

    for (const [reason, peer, further] of cases) {
      const fake = new FakeSlim();
      const controller = new AbortController();
      fake.onRead = () => peer(controller);

      const result = failureOf(
        await applySlimPresetAndConfirm(fake.context(), {
          ...request,
          signal: controller.signal,
          timeoutMs: 20,
        }),
      );

      expect(result).toEqual({
        ok: false,
        confirmed: false,
        reason,
        stage: "preread",
        message: expect.stringContaining("no write was sent"),
        ...further,
      });
      expect(fake.log).toEqual(["read"]);
    }

    // A client without `rpc` is just another unreachable peer.
    const missing = failureOf(
      await applySlimPresetAndConfirm({} as SlimRpcContext, { ...request }),
    );
    expect(missing).toEqual({
      ok: false,
      confirmed: false,
      reason: "unavailable",
      stage: "preread",
      message: expect.stringContaining("no write was sent"),
      cause: expect.any(TypeError),
    });
  });

  test("a cancellation that lands while the pre-read returns stops before the apply", async () => {
    const fake = new FakeSlim();
    const signal = { aborted: false, addEventListener() {}, removeEventListener() {} };
    fake.onRead = () => {
      signal.aborted = true;
      return fake.state;
    };

    const result = failureOf(
      await applySlimPresetAndConfirm(
        fake.context(),
        { ...request, signal } as unknown as ApplySlimPresetAndConfirmRequest,
      ),
    );

    expect(result).toEqual({
      ok: false,
      confirmed: false,
      reason: "aborted",
      stage: "apply",
      message: expect.stringContaining("no write was sent"),
      before: unbound(),
    });
    expect(fake.log).toEqual(["read"]);
  });

  test("an unconfirmed receipt is still read back, and only the read-back sets confirmed", async () => {
    const crash = new Error("apply crashed after commit");
    /** `[description, peer behaviour during the apply, expected failure fields]` */
    const cases: Array<
      [string, (fake: FakeSlim, controller: AbortController) => void, Partial<Failure> & Pick<Failure, "confirmed" | "reason">]
    > = [
      [
        "threw after committing",
        (fake) => {
          fake.onApply = (input) => {
            fake.state = bound(input.presetName);
            throw crash;
          };
        },
        { reason: "apply_failed", confirmed: true, cause: crash, observed: bound() },
      ],
      [
        "threw before committing",
        (fake) => {
          fake.onApply = () => {
            throw new Error("preset not found: missing-preset");
          };
        },
        { reason: "apply_failed", confirmed: false, cause: expect.any(Error), observed: unbound() },
      ],
      [
        "receipt names another preset",
        (fake) => {
          fake.onApply = (input) => {
            fake.state = bound(input.presetName);
            return bound("other-preset");
          };
        },
        { reason: "receipt_mismatch", confirmed: true, receipt: bound("other-preset"), observed: bound() },
      ],
      [
        "receipt names another session",
        (fake) => {
          fake.onApply = (input) => {
            fake.state = bound(input.presetName);
            return bound(input.presetName, "ses_other");
          };
        },
        { reason: "mismatch", confirmed: true, receipt: bound("deep-work", "ses_other"), observed: bound() },
      ],
      [
        "cancelled mid-apply, peer ignores the signal",
        (fake, controller) => {
          fake.onApply = (input) => {
            fake.state = bound(input.presetName);
            controller.abort();
            return fake.state;
          };
        },
        { reason: "aborted", confirmed: true, observed: bound() },
      ],
      [
        "cancelled mid-apply, peer honours the signal",
        (fake, controller) => {
          fake.onApply = (_input, signal) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(abortError()), { once: true });
              setTimeout(() => controller.abort(), 1);
            });
        },
        { reason: "aborted", confirmed: false, cause: expect.any(Error), observed: unbound() },
      ],
      [
        "cancelled mid-apply, peer never answers",
        (fake, controller) => {
          fake.onApply = () => {
            controller.abort();
            return hang();
          };
        },
        { reason: "aborted", confirmed: false, observed: unbound(), message: expect.stringContaining("may still land") },
      ],
      [
        "outlived its bound, commit lands after the report",
        (fake) => {
          fake.onApply = async (input) => {
            await sleep(80);
            fake.state = bound(input.presetName);
            return fake.state;
          };
        },
        { reason: "timeout", confirmed: false, observed: unbound(), message: expect.stringContaining("may still land") },
      ],
      [
        // Regression: the apply's reason is settled before the read-back runs,
        // so a caller cancelling during the read-back cannot relabel an apply
        // that timed out as its own cancellation.
        "cancelled during the read-back after the apply outlived its bound",
        (fake, controller) => {
          fake.onApply = async (input) => {
            fake.state = bound(input.presetName);
            await sleep(80);
            return fake.state;
          };
          fake.onRead = () => {
            if (fake.reads.length === 2) controller.abort();
            return fake.state;
          };
        },
        { reason: "timeout", confirmed: true, observed: bound(), message: expect.stringContaining("may still land") },
      ],
    ];

    for (const [description, arrange, expected] of cases) {
      const fake = new FakeSlim();
      const controller = new AbortController();
      arrange(fake, controller);
      const started = Date.now();

      const result = failureOf(
        await applySlimPresetAndConfirm(fake.context(), {
          ...request,
          signal: controller.signal,
          timeoutMs: 20,
        }),
      );

      expect(result).toEqual({
        ok: false,
        stage: "apply",
        before: unbound(),
        message: expect.any(String),
        ...expected,
      });
      expect(fake.log).toEqual(["read", "apply", "read"]);

      // The read-back ran on its own signal: never the caller's, never aborted,
      // while the cancelled scenarios really did cancel the caller.
      expect(controller.signal.aborted).toBe(description.startsWith("cancelled"));
      expect(fake.signals[2]).toBeInstanceOf(AbortSignal);
      expect(fake.signals[2]?.aborted).toBe(false);
      expect(fake.signals[2]).not.toBe(controller.signal);
      // Bounded: a peer that never answers does not hold the caller.
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  test("a write that lands after the report was never observed, so it confirms nothing", async () => {
    const fake = new FakeSlim();
    fake.onApply = async (input) => {
      await sleep(80);
      fake.state = bound(input.presetName);
      return fake.state;
    };

    const result = failureOf(
      await applySlimPresetAndConfirm(fake.context(), { ...request, timeoutMs: 20 }),
    );
    expect(result).toEqual({
      ok: false,
      confirmed: false,
      reason: "timeout",
      stage: "apply",
      message: expect.stringContaining("may still land"),
      before: unbound(),
      observed: unbound(),
    });

    // The observation was a snapshot: a later read shows the write, but that
    // never retroactively confirms the apply.
    await sleep(120);
    expect(fake.state).toEqual(bound());
    expect(await readSlimPreset(fake.context(), { sessionID: "ses_test" })).toEqual({
      ok: true,
      state: bound(),
    });
    expect(result.confirmed).toBe(false);
  });

  test("a confirmed receipt is not success unless the read-back shows the requested preset", async () => {
    const wentAway = new Error("slim plugin went away");
    /** `[description, peer behaviour, expected failure fields]` */
    const cases: Array<
      [string, (fake: FakeSlim) => void, Partial<Failure> & Pick<Failure, "reason">]
    > = [
      [
        "read-back shows the session unbound",
        (fake) => {
          fake.onApply = () => {
            fake.state = unbound();
            return bound();
          };
        },
        { reason: "mismatch", observed: unbound() },
      ],
      [
        "read-back shows another preset",
        (fake) => {
          fake.onApply = () => {
            fake.state = bound("other-preset");
            return bound();
          };
        },
        { reason: "mismatch", observed: bound("other-preset") },
      ],
      [
        "read-back names another session",
        (fake) => {
          fake.onRead = () =>
            fake.reads.length === 1 ? fake.state : bound("deep-work", "ses_other");
        },
        { reason: "mismatch", observed: bound("deep-work", "ses_other") },
      ],
      [
        "read-back threw",
        (fake) => {
          fake.onRead = () => {
            if (fake.reads.length === 1) return fake.state;
            throw wentAway;
          };
        },
        { reason: "readback_failed", cause: wentAway },
      ],
      [
        "read-back outlived its bound",
        (fake) => {
          fake.onRead = () => (fake.reads.length === 1 ? fake.state : hang());
        },
        { reason: "timeout" },
      ],
    ];

    for (const [, arrange, expected] of cases) {
      const fake = new FakeSlim();
      arrange(fake);

      const result = failureOf(
        await applySlimPresetAndConfirm(fake.context(), { ...request, timeoutMs: 20 }),
      );

      expect(result).toEqual({
        ok: false,
        confirmed: false,
        stage: "readback",
        before: unbound(),
        receipt: bound(),
        message: expect.stringContaining("deep-work"),
        ...expected,
      });
      expect(fake.log).toEqual(["read", "apply", "read"]);
    }
  });

  test("a client that cannot apply reports apply_failed with the unchanged session observed", async () => {
    const ctx = { rpc: () => ({ read: async () => unbound() }) } as unknown as SlimRpcContext;

    const result = failureOf(await applySlimPresetAndConfirm(ctx, { ...request }));

    expect(result).toEqual({
      ok: false,
      confirmed: false,
      reason: "apply_failed",
      stage: "apply",
      message: expect.any(String),
      cause: expect.any(TypeError),
      before: unbound(),
      observed: unbound(),
    });
  });

  test("no outcome applies more than once", async () => {
    const arrangements: Array<(fake: FakeSlim) => void> = [
      () => {},
      (fake) => {
        fake.onApply = () => {
          throw new Error("apply failed");
        };
      },
      (fake) => {
        fake.onApply = hang;
      },
      (fake) => {
        fake.onApply = (input) => bound("other-preset", input.sessionID);
      },
      (fake) => {
        fake.onRead = () => {
          throw new Error("slim plugin went away");
        };
      },
      (fake) => {
        fake.onRead = hang;
      },
    ];

    for (const arrange of arrangements) {
      const fake = new FakeSlim();
      arrange(fake);

      await applySlimPresetAndConfirm(fake.context(), { ...request, timeoutMs: 20 });

      // Success and failure alike: at most one apply, carrying the request.
      expect(fake.applies).toEqual(fake.applies.length === 0 ? [] : [request]);
      expect(fake.log.filter((entry) => entry === "apply")).toHaveLength(fake.applies.length);
    }
  });

  test("the default bound is a positive integer within the timer range", () => {
    expect(Number.isInteger(slimConfirmDefaultTimeoutMs)).toBe(true);
    expect(slimConfirmDefaultTimeoutMs).toBeGreaterThan(0);
    expect(slimConfirmDefaultTimeoutMs).toBeLessThanOrEqual(2 ** 31 - 1);
  });
});
