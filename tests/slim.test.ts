import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { ZodError } from "zod";
import {
  applySlimPreset,
  observeSlimRoles,
  readSlimPreset,
  slimRolesProve,
  slimSessionPresetRpcDefinition,
  type ApplySlimPresetRequest,
  type ReadSlimPresetRequest,
  type SlimPresetState,
  type SlimRoleRequirements,
  type SlimRpcContext,
} from "../src/slim";

/**
 * Synthetic Slim RPC peer only: no host, Slim plugin, config file, storage,
 * session store or network is involved. The fake records the portable
 * definition it is handed and the exact method calls made through it.
 */

type ReadInput = { readonly sessionID: string };
type ApplyInput = { readonly sessionID: string; readonly presetName: string };
type CallOptions = { readonly signal?: AbortSignal } | undefined;
interface RecordedCall {
  readonly input: unknown;
  readonly options: CallOptions;
}

function makeState(overrides?: Partial<SlimPresetState>): SlimPresetState {
  return {
    sessionID: "ses_test",
    status: "bound",
    presetName: "deep-work",
    selection: "explicit",
    affects: "future-children-only",
    team: {
      agentModels: { orchestrator: "provider-a/model-a" },
      agentVariants: { orchestrator: "high" },
      inheritance: { orchestrator: "session" },
    },
    ...overrides,
  };
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/** Declared Slim read error as the host client surfaces it. */
function locationMismatchValue() {
  return {
    type: "session_location_mismatch",
    message: "Session preset session/location mismatch",
    data: null,
  };
}

class FakeSlimRpc {
  readonly definitions: Array<typeof slimSessionPresetRpcDefinition> = [];
  readonly readCalls: Array<RecordedCall> = [];
  readonly applyCalls: Array<RecordedCall> = [];
  onRead: ((input: ReadInput) => Promise<unknown>) | null = null;
  onApply: ((input: ApplyInput) => Promise<unknown>) | null = null;

  readonly rpc = (definition: typeof slimSessionPresetRpcDefinition) => {
    this.definitions.push(definition);
    return {
      read: async (input: ReadInput, options?: CallOptions) => {
        this.readCalls.push({ input, options });
        if (this.onRead) return this.onRead(input);
        return makeState({ sessionID: input.sessionID });
      },
      apply: async (input: ApplyInput, options?: CallOptions) => {
        this.applyCalls.push({ input, options });
        if (this.onApply) return this.onApply(input);
        return makeState({
          sessionID: input.sessionID,
          presetName: input.presetName,
        });
      },
    };
  };

  context(): SlimRpcContext {
    return { rpc: this.rpc } as unknown as SlimRpcContext;
  }
}

function asReadRequest(value: unknown): ReadSlimPresetRequest {
  return value as unknown as ReadSlimPresetRequest;
}

function asApplyRequest(value: unknown): ApplySlimPresetRequest {
  return value as unknown as ApplySlimPresetRequest;
}

/** Compile-only proof that the real SDK context satisfies the narrow needs. */
function checkRealContextCompatibility(ctx: Plugin.Context) {
  return {
    read: readSlimPreset(ctx, { sessionID: "ses_test" }),
    applied: applySlimPreset(ctx, {
      sessionID: "ses_test",
      presetName: "deep-work",
    }),
  };
}

describe("pinned Slim definition", () => {
  test("real SDK context is compatible with Pick<Plugin.Context, 'rpc'> (compile-only)", () => {
    expect(typeof checkRealContextCompatibility).toBe("function");
  });

  test("definition mirrors the upstream id, methods, errors and strict inputs", () => {
    const definition = slimSessionPresetRpcDefinition;
    expect(definition.id).toBe("oh-my-opencode-slim.session-preset.v1");
    expect(Object.keys(definition.methods)).toEqual(["read", "apply"]);
    expect(Object.keys(definition.methods.read.errors)).toEqual([
      "session_location_mismatch",
    ]);
    expect("errors" in definition.methods.apply).toBe(false);
    expect(definition.methods.read.input.safeParse({ sessionID: "ses_test" }).success).toBe(true);
    expect(
      definition.methods.read.input.safeParse({ sessionID: "ses_test", extra: 1 }).success,
    ).toBe(false);
    expect(definition.methods.apply.input.safeParse({ sessionID: "ses_test" }).success).toBe(false);
    expect(
      definition.methods.apply.input.safeParse({ sessionID: "ses_test", presetName: "deep-work" }).success,
    ).toBe(true);
    expect(definition.events).toEqual({});
  });

  test("output schema accepts bound/unbound upstream states and strips unknown keys", () => {
    const bound = makeState();
    const unbound: SlimPresetState = {
      sessionID: "ses_test",
      status: "unbound",
      presetName: null,
      affects: "future-children-only",
    };
    expect(slimSessionPresetRpcDefinition.methods.read.output.safeParse(bound).success).toBe(true);
    expect(slimSessionPresetRpcDefinition.methods.read.output.safeParse(unbound).success).toBe(true);

    const parsed = slimSessionPresetRpcDefinition.methods.read.output.parse({
      ...bound,
      unexpected: "strip me",
      team: { ...bound.team, unexpectedTeamKey: "strip me" },
    });
    expect(parsed).toEqual(bound);
  });
});

describe("readSlimPreset", () => {
  test("returns the bound state, passes definition/input/signal through, never writes", async () => {
    const fake = new FakeSlimRpc();
    const controller = new AbortController();

    const result = await readSlimPreset(fake.context(), {
      sessionID: "ses_test",
      signal: controller.signal,
    });

    expect(result).toEqual({ ok: true, state: makeState() });
    expect(fake.definitions).toHaveLength(1);
    expect(fake.definitions[0]).toBe(slimSessionPresetRpcDefinition);
    expect(fake.readCalls).toEqual([
      { input: { sessionID: "ses_test" }, options: { signal: controller.signal } },
    ]);
    expect(fake.applyCalls).toHaveLength(0);
  });

  test("an unbound session is a successful read, not a failure", async () => {
    const fake = new FakeSlimRpc();
    const unbound: SlimPresetState = {
      sessionID: "ses_test",
      status: "unbound",
      presetName: null,
      affects: "future-children-only",
    };
    fake.onRead = async () => unbound;

    const result = await readSlimPreset(fake.context(), { sessionID: "ses_test" });
    expect(result).toEqual({ ok: true, state: unbound });
    expect(fake.applyCalls).toHaveLength(0);
  });

  test("invalid requests are rejected by zod before any RPC call", async () => {
    const invalidRequests: Array<unknown> = [
      null,
      [],
      {},
      { sessionID: "" },
      { sessionID: "   " },
      { sessionID: 42 },
      { sessionID: "ses_test", extra: true },
      { sessionID: "ses_test", signal: "not-a-signal" },
      { sessionID: "ses_test", signal: { aborted: "yes" } },
      { sessionID: "ses_test", signal: { aborted: false } },
    ];

    for (const request of invalidRequests) {
      const fake = new FakeSlimRpc();
      const result = await readSlimPreset(fake.context(), asReadRequest(request));
      expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
      if (!result.ok) expect(result.cause).toBeInstanceOf(ZodError);
      expect(fake.definitions).toHaveLength(0);
      expect(fake.readCalls).toHaveLength(0);
      expect(fake.applyCalls).toHaveLength(0);
    }
  });

  test("pre-aborted reads never reach the RPC client", async () => {
    const fake = new FakeSlimRpc();
    const result = await readSlimPreset(fake.context(), {
      sessionID: "ses_test",
      signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    expect(fake.definitions).toHaveLength(0);
    expect(fake.readCalls).toHaveLength(0);
  });

  test("aborts during the call report aborted, by AbortError and by signal state", async () => {
    const byError = new FakeSlimRpc();
    const failure = abortError();
    byError.onRead = async () => {
      throw failure;
    };
    const abortedByError = await readSlimPreset(byError.context(), {
      sessionID: "ses_test",
    });
    expect(abortedByError).toMatchObject({ ok: false, reason: "aborted" });
    if (!abortedByError.ok) expect(abortedByError.cause).toBe(failure);

    const bySignal = new FakeSlimRpc();
    const controller = new AbortController();
    const socketFailure = new Error("socket closed");
    bySignal.onRead = async () => {
      controller.abort();
      throw socketFailure;
    };
    const abortedBySignal = await readSlimPreset(bySignal.context(), {
      sessionID: "ses_test",
      signal: controller.signal,
    });
    expect(abortedBySignal).toMatchObject({ ok: false, reason: "aborted" });
    if (!abortedBySignal.ok) expect(abortedBySignal.cause).toBe(socketFailure);
  });

  test("a valid receipt arriving after abort is not counted as success", async () => {
    const fake = new FakeSlimRpc();
    const controller = new AbortController();
    fake.onRead = async () => {
      controller.abort();
      return makeState();
    };

    const result = await readSlimPreset(fake.context(), {
      sessionID: "ses_test",
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
  });

  test("generic RPC failures are unavailable with the cause and RPC type preserved", async () => {
    const plain = new FakeSlimRpc();
    const failure = new Error("slim plugin not loaded");
    plain.onRead = async () => {
      throw failure;
    };
    const plainResult = await readSlimPreset(plain.context(), { sessionID: "ses_test" });
    expect(plainResult).toMatchObject({ ok: false, reason: "unavailable" });
    if (!plainResult.ok) {
      expect(plainResult.message).toBe("slim plugin not loaded");
      expect(plainResult.cause).toBe(failure);
    }

    const typed = new FakeSlimRpc();
    const systemError = { type: "rpc.method_not_found", message: "method not found" };
    typed.onRead = async () => {
      throw systemError;
    };
    const typedResult = await readSlimPreset(typed.context(), { sessionID: "ses_test" });
    expect(typedResult).toMatchObject({ ok: false, reason: "unavailable" });
    if (!typedResult.ok) {
      expect(typedResult.message).toContain("rpc.method_not_found");
      expect(typedResult.cause).toBe(systemError);
    }
  });

  test("the declared session_location_mismatch error is its own reason", async () => {
    const fake = new FakeSlimRpc();
    const failure = locationMismatchValue();
    fake.onRead = async () => {
      throw failure;
    };
    const result = await readSlimPreset(fake.context(), { sessionID: "ses_test" });
    expect(result).toMatchObject({ ok: false, reason: "location_mismatch" });
    if (!result.ok) {
      expect(result.message).toBe("Session preset session/location mismatch");
      expect(result.cause).toBe(failure);
    }

    const asError = new FakeSlimRpc();
    const errorFailure = Object.assign(
      new Error("Session preset session/location mismatch"),
      { type: "session_location_mismatch", data: null },
    );
    asError.onRead = async () => {
      throw errorFailure;
    };
    const errorResult = await readSlimPreset(asError.context(), { sessionID: "ses_test" });
    expect(errorResult).toMatchObject({ ok: false, reason: "location_mismatch" });
    if (!errorResult.ok) expect(errorResult.cause).toBe(errorFailure);
  });

  test("a receipt for a different session is a mismatch and keeps the state", async () => {
    const fake = new FakeSlimRpc();
    fake.onRead = async () => makeState({ sessionID: "ses_other" });

    const result = await readSlimPreset(fake.context(), { sessionID: "ses_test" });
    expect(result).toMatchObject({ ok: false, reason: "mismatch" });
    if (!result.ok) expect(result.state?.sessionID).toBe("ses_other");
    expect(fake.applyCalls).toHaveLength(0);
  });

  test("malformed receipts are invalid_output, distinct from mismatch", async () => {
    const invalidOutputs: Array<unknown> = [
      null,
      undefined,
      "bound",
      { ...makeState(), affects: "now" },
      { ...makeState(), status: "pending" },
      { ...makeState(), presetName: 42 },
      { ...makeState(), selection: "sometimes" },
      {
        ...makeState(),
        team: { agentModels: { orchestrator: 42 }, agentVariants: {}, inheritance: {} },
      },
      {
        ...makeState(),
        team: {
          agentModels: {},
          agentVariants: {},
          inheritance: { orchestrator: "elsewhere" },
        },
      },
    ];

    for (const output of invalidOutputs) {
      const fake = new FakeSlimRpc();
      fake.onRead = async () => output;
      const result = await readSlimPreset(fake.context(), { sessionID: "ses_test" });
      expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
      if (!result.ok) {
        expect(result.message).toContain("invalid output");
        expect(result.cause).toBeInstanceOf(ZodError);
        expect(result.state).toBeUndefined();
      }
    }
  });

  test("unknown receipt keys are stripped like the upstream $strip output", async () => {
    const fake = new FakeSlimRpc();
    fake.onRead = async () => ({
      ...makeState(),
      unexpected: true,
      team: { ...makeState().team, unexpectedTeamKey: "x" },
    });

    const result = await readSlimPreset(fake.context(), { sessionID: "ses_test" });
    expect(result).toEqual({ ok: true, state: makeState() });
  });

  test("a missing rpc client reports unavailable instead of throwing", async () => {
    const ctx = {} as unknown as SlimRpcContext;
    const result = await readSlimPreset(ctx, { sessionID: "ses_test" });
    expect(result).toMatchObject({ ok: false, reason: "unavailable" });
  });
});

describe("applySlimPreset", () => {
  test("success requires a bound receipt naming the requested preset; reads never run", async () => {
    const fake = new FakeSlimRpc();
    const controller = new AbortController();

    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
      signal: controller.signal,
    });

    expect(result).toEqual({ ok: true, state: makeState() });
    expect(fake.definitions).toHaveLength(1);
    expect(fake.definitions[0]).toBe(slimSessionPresetRpcDefinition);
    expect(fake.applyCalls).toEqual([
      {
        input: { sessionID: "ses_test", presetName: "deep-work" },
        options: { signal: controller.signal },
      },
    ]);
    expect(fake.readCalls).toHaveLength(0);
  });

  test("invalid requests never reach the writer", async () => {
    const invalidRequests: Array<unknown> = [
      null,
      {},
      { sessionID: "ses_test" },
      { presetName: "deep-work" },
      { sessionID: "", presetName: "deep-work" },
      { sessionID: "ses_test", presetName: "" },
      { sessionID: "ses_test", presetName: "   " },
      { sessionID: "ses_test", presetName: 42 },
      { sessionID: "ses_test", presetName: "deep-work", extra: true },
      { sessionID: "ses_test", presetName: "deep-work", signal: 42 },
    ];

    for (const request of invalidRequests) {
      const fake = new FakeSlimRpc();
      const result = await applySlimPreset(fake.context(), asApplyRequest(request));
      expect(result).toMatchObject({ ok: false, reason: "invalid_input" });
      if (!result.ok) expect(result.cause).toBeInstanceOf(ZodError);
      expect(fake.definitions).toHaveLength(0);
      expect(fake.applyCalls).toHaveLength(0);
      expect(fake.readCalls).toHaveLength(0);
    }
  });

  test("pre-aborted applies send no write", async () => {
    const fake = new FakeSlimRpc();
    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
      signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    expect(fake.definitions).toHaveLength(0);
    expect(fake.applyCalls).toHaveLength(0);
  });

  test("aborts during apply are aborted, not apply_failed, and confirm nothing", async () => {
    const fake = new FakeSlimRpc();
    const failure = abortError();
    fake.onApply = async () => {
      throw failure;
    };
    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    if (!result.ok) expect(result.cause).toBe(failure);
    expect(fake.readCalls).toHaveLength(0);

    const late = new FakeSlimRpc();
    const controller = new AbortController();
    late.onApply = async () => {
      controller.abort();
      return makeState();
    };
    const lateResult = await applySlimPreset(late.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
      signal: controller.signal,
    });
    expect(lateResult).toMatchObject({ ok: false, reason: "aborted" });
  });

  test("generic write failures are apply_failed with the cause preserved", async () => {
    const fake = new FakeSlimRpc();
    const failure = new Error("preset not found: missing-preset");
    fake.onApply = async () => {
      throw failure;
    };

    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "missing-preset",
    });
    expect(result).toMatchObject({ ok: false, reason: "apply_failed" });
    if (!result.ok) {
      expect(result.message).toBe("preset not found: missing-preset");
      expect(result.cause).toBe(failure);
    }
    expect(fake.readCalls).toHaveLength(0);
  });

  test("a typed location mismatch on apply stays distinct from apply_failed", async () => {
    const fake = new FakeSlimRpc();
    const failure = locationMismatchValue();
    fake.onApply = async () => {
      throw failure;
    };

    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
    });
    expect(result).toMatchObject({ ok: false, reason: "location_mismatch" });
    if (!result.ok) expect(result.cause).toBe(failure);
  });

  test("a receipt for a different session is mismatch, not receipt_mismatch", async () => {
    const fake = new FakeSlimRpc();
    fake.onApply = async () => makeState({ sessionID: "ses_other" });

    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
    });
    expect(result).toMatchObject({ ok: false, reason: "mismatch" });
    if (!result.ok) expect(result.state?.sessionID).toBe("ses_other");
  });

  test("bound receipts naming another preset, no preset, or unbound do not confirm the write", async () => {
    const receipts: Array<SlimPresetState> = [
      makeState({ presetName: "other-preset" }),
      makeState({ presetName: null }),
      {
        sessionID: "ses_test",
        status: "unbound",
        presetName: null,
        affects: "future-children-only",
      },
    ];

    for (const receipt of receipts) {
      const fake = new FakeSlimRpc();
      fake.onApply = async () => receipt;
      const result = await applySlimPreset(fake.context(), {
        sessionID: "ses_test",
        presetName: "deep-work",
      });
      expect(result).toMatchObject({ ok: false, reason: "receipt_mismatch" });
      if (!result.ok) {
        expect(result.message).toContain("deep-work");
        expect(result.state).toEqual(receipt);
      }
      expect(fake.readCalls).toHaveLength(0);
    }
  });

  test("malformed apply receipts are invalid_output, not receipt_mismatch", async () => {
    const fake = new FakeSlimRpc();
    fake.onApply = async () => ({ ...makeState(), affects: "everything" });

    const result = await applySlimPreset(fake.context(), {
      sessionID: "ses_test",
      presetName: "deep-work",
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
    if (!result.ok) expect(result.cause).toBeInstanceOf(ZodError);
  });

  test("a missing rpc client reports apply_failed instead of throwing", async () => {
    const ctx = {} as unknown as SlimRpcContext;
    const result = await applySlimPreset(ctx, {
      sessionID: "ses_test",
      presetName: "deep-work",
    });
    expect(result).toMatchObject({ ok: false, reason: "apply_failed" });
  });
});

/**
 * Critical-role evidence: what the policy requires of every role, compared
 * with the team a read state reports. Pure functions over synthetic state;
 * nothing here involves a host, Slim plugin or network.
 */
describe("critical-role evidence", () => {
  const roles: SlimRoleRequirements = {
    deep: { model: "provider-a/model-a", variant: "high" },
    coordinator: { model: "provider-b/model-b", variant: "low" },
  };
  const team = (
    agentModels: Record<string, string>,
    agentVariants: Record<string, string>,
  ): NonNullable<SlimPresetState["team"]> => ({ agentModels, agentVariants, inheritance: {} });
  const exact = team(
    { deep: "provider-a/model-a", coordinator: "provider-b/model-b" },
    { deep: "high", coordinator: "low" },
  );
  const statuses = (state: SlimPresetState) => observeSlimRoles(state, roles).map(role => role.status);

  test("each required role is observed exactly; an unreported role is missing", () => {
    const state = makeState({ team: team({ deep: "provider-a/model-a" }, { deep: "high" }) });
    expect(observeSlimRoles(state, roles)).toEqual([
      {
        role: "deep", status: "match", expected: roles.deep,
        observed: { model: "provider-a/model-a", variant: "high" },
      },
      {
        role: "coordinator", status: "missing", expected: roles.coordinator,
        observed: { model: undefined, variant: undefined },
      },
    ]);
    expect(slimRolesProve(state, roles)).toBe(false);
  });

  test("only an exact team for every role proves", () => {
    expect(statuses(makeState({ team: exact }))).toEqual(["match", "match"]);
    expect(slimRolesProve(makeState({ team: exact }), roles)).toBe(true);
  });

  test("a wrong model, a wrong variant or a single reported part is a mismatch", () => {
    const table: Array<[NonNullable<SlimPresetState["team"]>, ReturnType<typeof statuses>]> = [
      [team(
        { deep: "provider-a/model-a", coordinator: "provider-b/model-b" },
        { deep: "high", coordinator: "high" },
      ), ["match", "mismatch"]],
      [team(
        { deep: "provider-a/model-a", coordinator: "provider-b/model-c" },
        { deep: "high", coordinator: "low" },
      ), ["match", "mismatch"]],
      [team(
        { deep: "provider-a/model-a", coordinator: "provider-b/model-b" },
        { deep: "high" },
      ), ["match", "mismatch"]],
      [team({ deep: "provider-a/model-a" }, { deep: "high", coordinator: "low" }), ["match", "mismatch"]],
      // A role with only one part reported is a mismatch, not missing.
      [team({ coordinator: "provider-b/model-b" }, { deep: "high" }), ["mismatch", "mismatch"]],
    ];
    for (const [wrong, expected] of table) {
      const state = makeState({ team: wrong });
      expect(statuses(state)).toEqual(expected);
      expect(slimRolesProve(state, roles)).toBe(false);
    }
  });

  test("no team, no requirement and unreported roles never prove", () => {
    expect(statuses(makeState({ team: undefined }))).toEqual(["missing", "missing"]);
    expect(slimRolesProve(makeState({ team: undefined }), roles)).toBe(false);
    expect(slimRolesProve(makeState({ team: exact }), {})).toBe(false);
    expect(observeSlimRoles(makeState({ team: exact }), {})).toEqual([]);
    // Roles Slim reports beyond the requirement neither weaken nor add proof.
    const wider = makeState({
      team: team(
        { ...exact.agentModels, reviewer: "provider-c/model-c" },
        { ...exact.agentVariants, reviewer: "low" },
      ),
    });
    expect(slimRolesProve(wider, roles)).toBe(true);
    expect(slimRolesProve(wider, { ...roles, reviewer: { model: "provider-c/model-c", variant: "low" } }))
      .toBe(true);
    expect(slimRolesProve(wider, { ...roles, reviewer: { model: "provider-c/model-c", variant: "high" } }))
      .toBe(false);
  });

  test("a role named like an inherited property is not mistaken for a Slim report", () => {
    const inherited: SlimRoleRequirements = {
      constructor: { model: "provider-a/model-a", variant: "high" },
    };
    const plain = JSON.parse(JSON.stringify(makeState({ team: exact }))) as SlimPresetState;
    expect(observeSlimRoles(plain, inherited)).toEqual([{
      role: "constructor", status: "missing",
      expected: { model: "provider-a/model-a", variant: "high" },
      observed: { model: undefined, variant: undefined },
    }]);
    expect(slimRolesProve(plain, inherited)).toBe(false);
  });

  test("observations are detached from the state and the requirement", () => {
    const state = makeState({ team: exact });
    const before = structuredClone(state);
    const requirements = structuredClone(roles) as SlimRoleRequirements;
    const [observation] = observeSlimRoles(state, requirements);
    const mutable = observation as unknown as { status: string; observed: { model: string }; expected: { variant: string } };
    mutable.status = "mismatch";
    mutable.observed.model = "provider-x/model-x";
    mutable.expected.variant = "changed";
    expect(state).toEqual(before);
    expect(requirements).toEqual(roles);
    expect(statuses(state)).toEqual(["match", "match"]);
  });
});
