import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import {
  createPromptLifecycle,
  readSession,
  switchModelExplicit,
  type ModelRefInput,
  type SessionInfo,
  type SessionPrompt,
  type SessionPromptRegistrar,
} from "../src/host";
import { plugin } from "../src/index";

/**
 * Synthetic host only: no real host, plugin peer, session store, credentials
 * or network are involved. The fake models the host prompt loop as
 * "run registered prompt callbacks, then continue with the original prompt".
 */

type HookCallback = (input: SessionPrompt) => Promise<void>;
type GetInput = { readonly sessionID: string };
type SwitchInput = { readonly sessionID: string; readonly model: ModelRefInput };
type CallOptions = { readonly signal?: AbortSignal } | undefined;

function makeSession(overrides?: Partial<SessionInfo>): SessionInfo {
  return {
    id: "ses_test",
    projectID: "project_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    location: { directory: "/tmp/trophilot-host-test" },
    model: { id: "model-a", providerID: "provider-a" },
    ...overrides,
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
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

class FakeHost {
  session: SessionInfo;
  readonly events: Array<string> = [];
  readonly getCalls: Array<{ input: GetInput; options: CallOptions }> = [];
  readonly switchCalls: Array<{ input: SwitchInput; options: CallOptions }> = [];
  readonly activeCallbacks = new Set<HookCallback>();
  hookCalls = 0;
  registrationDisposeCalls = 0;
  failHook = false;
  hookGate: Promise<void> | null = null;
  onGet: ((input: GetInput) => Promise<SessionInfo>) | null = null;
  onSwitch: ((input: SwitchInput) => Promise<void>) | null = null;

  constructor(session: SessionInfo = makeSession()) {
    this.session = session;
  }

  get = async (input: GetInput, options?: CallOptions): Promise<SessionInfo> => {
    this.events.push("get");
    this.getCalls.push({ input, options });
    if (this.onGet) return this.onGet(input);
    return this.session;
  };

  switchModel = async (input: SwitchInput, options?: CallOptions): Promise<void> => {
    this.events.push("switch");
    this.switchCalls.push({ input, options });
    if (this.onSwitch) return this.onSwitch(input);
    this.session = { ...this.session, model: { ...input.model } };
  };

  hook: SessionPromptRegistrar["hook"] = (async (
    _name: string,
    callback: HookCallback,
  ) => {
    this.events.push("hook");
    this.hookCalls += 1;
    if (this.failHook) throw new Error("hook registration unavailable");
    if (this.hookGate) await this.hookGate;
    this.activeCallbacks.add(callback);
    let disposed = false;
    return {
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        this.registrationDisposeCalls += 1;
        this.activeCallbacks.delete(callback);
      },
    };
  }) as unknown as SessionPromptRegistrar["hook"];

  /** Models the host: registered callbacks run, then the original prompt continues. */
  async dispatchPrompt(text: string): Promise<string> {
    const input = {
      sessionID: this.session.id,
      messageID: "msg_test",
      prompt: { text },
      delivery: "prompt",
    } as unknown as SessionPrompt;
    for (const callback of [...this.activeCallbacks]) {
      await callback(input);
    }
    return input.prompt.text;
  }
}

/** Compile-only proof that the real SDK context satisfies the narrow host needs. */
function checkRealContextCompatibility(ctx: Plugin.Context) {
  return {
    read: readSession(ctx.session, "ses_test"),
    switched: switchModelExplicit(ctx.session, {
      sessionID: "ses_test",
      model: { id: "model-a", providerID: "provider-a" },
    }),
    lifecycle: createPromptLifecycle(ctx.session),
  };
}

describe("prompt lifecycle", () => {
  test("real SDK context is compatible with the narrow host interfaces (compile-only)", () => {
    expect(typeof checkRealContextCompatibility).toBe("function");
  });

  test("first trigger observes the prompt without mutating it", async () => {
    const host = new FakeHost();
    const seen: Array<string> = [];
    const lifecycle = createPromptLifecycle(host, (input) => {
      seen.push(`${input.sessionID}:${input.prompt.text}`);
    });

    expect(await lifecycle.attach()).toBe(true);
    expect(lifecycle.active).toBe(true);
    expect(await host.dispatchPrompt("hello")).toBe("hello");
    expect(lifecycle.invocations).toBe(1);
    expect(seen).toEqual(["ses_test:hello"]);
    expect(host.switchCalls).toHaveLength(0);
    expect(host.getCalls).toHaveLength(0);
  });

  test("concurrent and repeated attach do not stack registrations", async () => {
    const host = new FakeHost();
    const lifecycle = createPromptLifecycle(host);

    const results = await Promise.all([
      lifecycle.attach(),
      lifecycle.attach(),
      lifecycle.attach(),
    ]);
    expect(results).toEqual([true, true, true]);
    expect(await lifecycle.attach()).toBe(true);
    expect(host.hookCalls).toBe(1);

    expect(await host.dispatchPrompt("once")).toBe("once");
    expect(lifecycle.invocations).toBe(1);
  });

  test("observer errors are contained and the original prompt continues", async () => {
    const host = new FakeHost();
    const lifecycle = createPromptLifecycle(host, () => {
      throw new Error("observer failed");
    });
    expect(await lifecycle.attach()).toBe(true);
    expect(await host.dispatchPrompt("still runs")).toBe("still runs");
    expect(lifecycle.invocations).toBe(1);
  });

  test("dispose releases once, is idempotent, and reload registers exactly one again", async () => {
    const host = new FakeHost();
    const lifecycle = createPromptLifecycle(host);
    expect(await lifecycle.attach()).toBe(true);
    expect(await host.dispatchPrompt("before")).toBe("before");

    await lifecycle.dispose();
    await lifecycle.dispose();
    expect(lifecycle.active).toBe(false);
    expect(host.registrationDisposeCalls).toBe(1);
    expect(host.activeCallbacks.size).toBe(0);
    expect(await host.dispatchPrompt("after dispose")).toBe("after dispose");
    expect(lifecycle.invocations).toBe(1);

    expect(await lifecycle.attach()).toBe(true);
    expect(host.hookCalls).toBe(2);
    expect(host.activeCallbacks.size).toBe(1);
    expect(await host.dispatchPrompt("after reload")).toBe("after reload");
    expect(lifecycle.invocations).toBe(2);
  });

  test("dispose while attaching cancels the pending registration", async () => {
    const host = new FakeHost();
    const gate = deferred();
    host.hookGate = gate.promise;
    const lifecycle = createPromptLifecycle(host);

    const attaching = lifecycle.attach();
    await lifecycle.dispose();
    gate.resolve();

    expect(await attaching).toBe(false);
    expect(lifecycle.active).toBe(false);
    expect(host.registrationDisposeCalls).toBe(1);
    expect(await host.dispatchPrompt("no observer")).toBe("no observer");
    expect(lifecycle.invocations).toBe(0);
  });

  test("registration failure is reported, not thrown, and retry can succeed", async () => {
    const host = new FakeHost();
    host.failHook = true;
    const lifecycle = createPromptLifecycle(host);

    expect(await lifecycle.attach()).toBe(false);
    expect(lifecycle.active).toBe(false);
    expect(await host.dispatchPrompt("original continues")).toBe("original continues");
    expect(lifecycle.invocations).toBe(0);

    host.failHook = false;
    expect(await lifecycle.attach()).toBe(true);
    expect(await host.dispatchPrompt("observed now")).toBe("observed now");
    expect(lifecycle.invocations).toBe(1);
  });
});

describe("plugin entry with a session-only host", () => {
  test("setup registers the observer and cleanup releases it idempotently", async () => {
    const host = new FakeHost();
    const ctx = { session: host } as unknown as Plugin.Context;

    const cleanup = await plugin.setup(ctx);
    expect(typeof cleanup).toBe("function");
    expect(host.hookCalls).toBe(1);
    expect(await host.dispatchPrompt("via entry")).toBe("via entry");

    await cleanup!();
    await cleanup!();
    expect(host.registrationDisposeCalls).toBe(1);
    expect(await host.dispatchPrompt("after cleanup")).toBe("after cleanup");
  });

  test("setup survives hook registration failure and the prompt continues", async () => {
    const host = new FakeHost();
    host.failHook = true;
    const ctx = { session: host } as unknown as Plugin.Context;

    const cleanup = await plugin.setup(ctx);
    expect(await host.dispatchPrompt("unaffected")).toBe("unaffected");
    await cleanup!();
  });
});

describe("session reading", () => {
  test("returns the session and passes the signal through without writing", async () => {
    const host = new FakeHost();
    const controller = new AbortController();

    const result = await readSession(host, "ses_test", { signal: controller.signal });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.session.id).toBe("ses_test");
    expect(host.getCalls).toEqual([
      { input: { sessionID: "ses_test" }, options: { signal: controller.signal } },
    ]);
    expect(host.switchCalls).toHaveLength(0);
  });

  test("invalid session IDs are rejected before any SDK call", async () => {
    const host = new FakeHost();
    for (const sessionID of ["", "   "]) {
      const result = await readSession(host, sessionID);
      expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
    }
    expect(host.getCalls).toHaveLength(0);
  });

  test("SDK failure is unavailable with the cause preserved", async () => {
    const host = new FakeHost();
    const failure = new Error("session not found");
    host.onGet = async () => {
      throw failure;
    };

    const result = await readSession(host, "ses_missing");
    expect(result).toMatchObject({ ok: false, reason: "unavailable" });
    if (!result.ok) expect(result.cause).toBe(failure);
  });

  test("pre-aborted and aborting reads report aborted", async () => {
    const host = new FakeHost();
    const result = await readSession(host, "ses_test", {
      signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    expect(host.getCalls).toHaveLength(0);

    const controller = new AbortController();
    host.onGet = async () => {
      throw abortError();
    };
    const during = await readSession(host, "ses_test", { signal: controller.signal });
    expect(during).toMatchObject({ ok: false, reason: "aborted" });
  });

  test("abort while a read is in flight and the host returns normally afterwards is aborted, not success", async () => {
    const host = new FakeHost();
    const gate = deferred();
    host.onGet = async () => {
      await gate.promise;
      return host.session;
    };
    const controller = new AbortController();

    const pending = readSession(host, "ses_test", { signal: controller.signal });
    expect(host.getCalls).toHaveLength(1);
    controller.abort();
    gate.resolve();

    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      reason: "aborted",
      message: "session read aborted before it returned",
    });
    if (!result.ok) expect(result.session).toBeUndefined();
    expect(host.getCalls).toHaveLength(1);
    expect(host.switchCalls).toHaveLength(0);
  });

  test("a receipt for a different session is a mismatch", async () => {
    const host = new FakeHost(makeSession({ id: "ses_other" }));
    const result = await readSession(host, "ses_test");
    expect(result).toMatchObject({ ok: false, reason: "mismatch" });
    if (!result.ok) expect(result.session?.id).toBe("ses_other");
  });
});

describe("explicit model switch with readback", () => {
  test("success requires switch then readback matching the specified variant", async () => {
    const host = new FakeHost();
    const model = { id: "model-b", providerID: "provider-b", variant: "high" };

    const result = await switchModelExplicit(host, { sessionID: "ses_test", model });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session.model).toEqual(model);
      expect(result.requested).toEqual({ sessionID: "ses_test", model });
    }
    expect(host.events).toEqual(["switch", "get"]);
    expect(host.switchCalls).toEqual([
      { input: { sessionID: "ses_test", model }, options: { signal: undefined } },
    ]);
  });

  test("without a variant the SDK input omits the key and a host-reported variant still succeeds", async () => {
    const host = new FakeHost();
    host.onSwitch = async (input) => {
      host.session = {
        ...host.session,
        model: { ...input.model, variant: "host-default" },
      };
    };

    const result = await switchModelExplicit(host, {
      sessionID: "ses_test",
      model: { id: "model-b", providerID: "provider-b" },
    });
    expect(result.ok).toBe(true);
    expect(host.switchCalls).toHaveLength(1);
    expect(Object.keys(host.switchCalls[0]!.input.model)).toEqual(["id", "providerID"]);
  });

  test("invalid input never reaches the SDK writer", async () => {
    const invalidRequests: Array<Parameters<typeof switchModelExplicit>[1]> = [
      { sessionID: "  ", model: { id: "m", providerID: "p" } },
      { sessionID: "ses_test", model: { id: "", providerID: "p" } },
      { sessionID: "ses_test", model: { id: "m", providerID: " " } },
      { sessionID: "ses_test", model: { id: "m", providerID: "p", variant: "" } },
      {
        sessionID: "ses_test",
        model: { id: "m", providerID: "p", extra: true } as unknown as ModelRefInput,
      },
    ];

    for (const request of invalidRequests) {
      const host = new FakeHost();
      const result = await switchModelExplicit(host, request);
      expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
      expect(host.events).toEqual([]);
    }
  });

  test("a failed switch is not confirmed by readback", async () => {
    const host = new FakeHost();
    const failure = new Error("model unavailable");
    host.onSwitch = async () => {
      throw failure;
    };

    const result = await switchModelExplicit(host, {
      sessionID: "ses_test",
      model: { id: "model-b", providerID: "provider-b" },
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "switch_failed",
      stage: "switch",
    });
    if (!result.ok) expect(result.cause).toBe(failure);
    expect(host.events).toEqual(["switch"]);
  });

  test("a failed readback after a successful switch is readback_failed", async () => {
    const host = new FakeHost();
    host.onGet = async () => {
      throw new Error("readback unavailable");
    };

    const result = await switchModelExplicit(host, {
      sessionID: "ses_test",
      model: { id: "model-b", providerID: "provider-b" },
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "readback_failed",
      stage: "readback",
    });
    expect(host.events).toEqual(["switch", "get"]);
  });

  test("pre-aborted and aborting switches never confirm success", async () => {
    const host = new FakeHost();
    const preAborted = await switchModelExplicit(host, {
      sessionID: "ses_test",
      model: { id: "model-b", providerID: "provider-b" },
      signal: AbortSignal.abort(),
    });
    expect(preAborted).toMatchObject({
      ok: false,
      reason: "aborted",
      stage: "switch",
    });
    expect(host.events).toEqual([]);

    const controller = new AbortController();
    host.onSwitch = async () => {
      throw abortError();
    };
    const during = await switchModelExplicit(host, {
      sessionID: "ses_test",
      model: { id: "model-b", providerID: "provider-b" },
      signal: controller.signal,
    });
    expect(during).toMatchObject({ ok: false, reason: "aborted", stage: "switch" });
    expect(host.getCalls).toHaveLength(0);
  });

  test("abort while the switch is in flight and the host then returns normally is aborted at the switch stage, without claiming a rollback or retrying", async () => {
    const host = new FakeHost();
    const gate = deferred();
    host.onSwitch = async (input) => {
      await gate.promise;
      // The host ignores the signal: the write lands and it returns normally.
      host.session = { ...host.session, model: { ...input.model } };
    };
    const controller = new AbortController();
    const model = { id: "model-b", providerID: "provider-b" };

    const pending = switchModelExplicit(host, {
      sessionID: "ses_test",
      model,
      signal: controller.signal,
    });
    expect(host.switchCalls).toHaveLength(1);
    controller.abort();
    gate.resolve();

    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      reason: "aborted",
      stage: "switch",
      message: "model switch aborted before it returned",
      requested: { sessionID: "ses_test", model },
    });
    if (!result.ok) {
      expect(result.message).not.toMatch(/revok|undo|roll ?back|revert/i);
      expect(result.session).toBeUndefined();
    }
    // No retry of the write and no readback after the late abort.
    expect(host.switchCalls).toHaveLength(1);
    expect(host.getCalls).toHaveLength(0);
    expect(host.events).toEqual(["switch"]);
  });

  test("abort while the readback is in flight and the host returns the switched session normally afterwards is aborted at the readback stage, without retrying the switch", async () => {
    const host = new FakeHost();
    const gate = deferred();
    const readbackStarted = deferred();
    host.onGet = async () => {
      readbackStarted.resolve();
      await gate.promise;
      return host.session;
    };
    const controller = new AbortController();
    const model = { id: "model-b", providerID: "provider-b", variant: "high" };

    const pending = switchModelExplicit(host, {
      sessionID: "ses_test",
      model,
      signal: controller.signal,
    });
    await readbackStarted.promise;
    controller.abort();
    gate.resolve();

    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      reason: "aborted",
      stage: "readback",
      message: "session read aborted before it returned",
      requested: { sessionID: "ses_test", model },
    });
    if (!result.ok) expect(result.session).toBeUndefined();
    // The switch was sent once and never retried; the readback ran once.
    expect(host.events).toEqual(["switch", "get"]);
    expect(host.switchCalls).toHaveLength(1);
    expect(host.getCalls).toHaveLength(1);
  });

  test("readback mismatches in session model fields are rejected", async () => {
    const cases: Array<{ name: string; model: SessionInfo["model"] }> = [
      { name: "different model id", model: { id: "model-z", providerID: "provider-b", variant: "high" } },
      { name: "different provider", model: { id: "model-b", providerID: "provider-z", variant: "high" } },
      { name: "different specified variant", model: { id: "model-b", providerID: "provider-b", variant: "low" } },
      { name: "missing specified variant", model: { id: "model-b", providerID: "provider-b" } },
      { name: "no model at all", model: undefined },
    ];

    for (const { model } of cases) {
      const host = new FakeHost();
      host.onSwitch = async () => {
        host.session = { ...host.session, model };
      };
      const result = await switchModelExplicit(host, {
        sessionID: "ses_test",
        model: { id: "model-b", providerID: "provider-b", variant: "high" },
      });
      expect(result).toMatchObject({ ok: false, reason: "mismatch", stage: "readback" });
      if (!result.ok) expect(result.session?.id).toBe("ses_test");
      expect(host.events).toEqual(["switch", "get"]);
    }
  });

  test("reading a session alone never writes", async () => {
    const host = new FakeHost();
    const result = await readSession(host, "ses_test");
    expect(result.ok).toBe(true);
    expect(host.switchCalls).toHaveLength(0);
  });
});
