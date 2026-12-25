import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { PresetDefinition } from "./phase6-contract";

/**
 * Slim preset adapter for oh-my-opencode-slim 3.0.9
 * (`oh-my-opencode-slim.session-preset.v1`, declared in its
 * `dist/v2/preset-rpc.d.ts`). Slim is a third-party peer, not a dependency of
 * this package: verify against its stable release declarations, never an
 * installed CLI.
 *
 * `readSlimPreset` is read-only. `applySlimPreset` is the only write, and it
 * only counts as successful when the returned receipt confirms the request:
 * the same session, a bound status, and the requested preset name.
 * `applySlimPresetAndConfirm` composes the two: an explicit pre-read gates a
 * single apply, then an independent read-back reports what the session
 * actually shows and alone decides `confirmed`. Per the upstream contract the result affects future
 * children only; it never writes config and never changes the current
 * session's native model.
 *
 * A read state, including its `team`, only describes the binding that future
 * children would inherit. It is evidence of what Slim reports, never a claim
 * about which model the host dispatches; `observeSlimRoles` and
 * `slimRolesProve` compare that report against a policy team and nothing more.
 *
 * Nothing here throws for a rejected request, a failed RPC call, an invalid
 * receipt, a step that outlives its bound, or cancellation: callers get an
 * `ok`-discriminated result with a specific failure reason instead.
 */

export type SlimRpcContext = Pick<Plugin.Context, "rpc">;

export const slimSessionPresetRpcID =
  "oh-my-opencode-slim.session-preset.v1" as const;

const nonBlank = (message: string) =>
  z.string().refine((value) => value.trim().length > 0, message);

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    readonly aborted?: unknown;
    readonly addEventListener?: unknown;
    readonly removeEventListener?: unknown;
  };
  return (
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

const abortSignalSchema = z.custom<AbortSignal>(
  (value) => isAbortSignalLike(value),
  "request.signal must be an AbortSignal",
);

/**
 * Upstream state schema, mirrored field for field from Slim
 * `dist/v2/preset-rpc.d.ts`: unknown keys are stripped, `team` is optional,
 * record strings may be empty (fallback bundles report `presetName: ""`), and
 * only `affects` is pinned to a literal.
 */
export const slimPresetStateSchema = z.object({
  sessionID: z.string(),
  status: z.enum(["bound", "unbound"]),
  presetName: z.string().nullable(),
  selection: z.enum(["default", "explicit"]).optional(),
  affects: z.literal("future-children-only"),
  team: z
    .object({
      agentModels: z.record(z.string(), z.string()),
      agentVariants: z.record(z.string(), z.string()),
      inheritance: z.record(z.string(), z.enum(["orchestrator", "session"])),
    })
    .optional(),
});

export type SlimPresetState = z.infer<typeof slimPresetStateSchema>;

// Keep provenance server-side. A client draft is never evidence that an
// apparently partial mapping is the complete on-disk Slim definition.
const proofs = new WeakMap<PresetDefinition, string[]>();
export function markHydrated(preset: PresetDefinition) {
  proofs.set(preset, Object.keys(preset.roles).filter(role => role !== "observer"));
}

/** Slim 3.0.9 reports runtime primaries, not the configured observer or
 * fallback tails. A policy may only describe part of the runtime team.
 * Compare against the pre-save mapping when confirming an edit: a deleted
 * role must disappear and an edited tail has no readback proof. */
export function loadedPreset(state: SlimPresetState, preset: PresetDefinition,
  options: { previous?: PresetDefinition; requiredRoles?: readonly string[] } = {}) {
  const team = state.team;
  if (state.status !== "bound" || state.presetName !== preset.slim || !team) return false;
  const reported = (role: string) => Object.hasOwn(team.agentModels, role);
  const pinned = proofs.get(preset);
  const requiredRoles = [...(pinned ?? []), ...(options.requiredRoles ?? [])];
  if (pinned && Object.keys(team.agentModels).some(role => !Object.hasOwn(preset.roles, role))) return false;
  if (!Object.keys(team.agentVariants).every(reported) ||
      requiredRoles.some(role => !reported(role) || !Object.hasOwn(preset.roles, role))) return false;
  const previous = options.previous?.roles;
  if (previous && Object.keys(previous).some(role => !Object.hasOwn(preset.roles, role) && reported(role))) return false;
  for (const [role, { models: [first, ...tail] }] of Object.entries(preset.roles)) {
    const prior = previous?.[role]?.models;
    if (previous && JSON.stringify(prior?.slice(1) ?? []) !== JSON.stringify(tail)) return false;
    if (!reported(role) && role === "observer") {
      if (previous && JSON.stringify(prior?.[0]) !== JSON.stringify(first)) return false;
      continue;
    }
    if (!reported(role) || team.agentModels[role] !== `${first.providerID}/${first.id}` ||
        team.agentVariants[role] !== first.variant) return false;
  }
  return true;
}

/** A fresh request loses the pre-edit mapping. Retain only the evidence
 * still needed for this plugin lifetime, including for save-without-apply
 * and edits inherited by another preset. A revision alone cannot attest a
 * fallback tail; require a subsequently changed, reported primary. */
export function createReloadTracker() {
  type Pending = { revision: string; removed: string[]; primaries?: Map<string, string> };
  const pending = new Map<string, Pending>();
  function committed(before: PresetDefinition[], after: PresetDefinition[], revision: string) {
    const prior = new Map(before.map(p => [p.slim, p]));
    const next = new Map<string, Pending>();
    for (const preset of after) {
      const old = prior.get(preset.slim);
      if (!old) continue;
      const existing = pending.get(preset.slim);
      const removed = Object.keys(old.roles).filter(role => !Object.hasOwn(preset.roles, role));
      const changed = Object.entries(preset.roles).some(([role, mapping]) =>
        JSON.stringify(mapping.models.slice(1)) !== JSON.stringify(old.roles[role]?.models.slice(1) ?? []));
      const primaries = changed ? new Map(Object.entries(preset.roles).map(([role, mapping]) =>
        [role, JSON.stringify(mapping.models[0])])) : existing?.primaries;
      if (existing?.revision === revision) removed.push(...existing.removed);
      if (removed.length || primaries) next.set(preset.slim, { revision, removed, primaries });
    }
    pending.clear();
    for (const [name, entry] of next) pending.set(name, entry);
  }
  function blocked(preset: PresetDefinition, revision: string, state?: SlimPresetState) {
    const entry = pending.get(preset.slim);
    if (!entry) return false;
    const verified = state && loadedPreset(state, preset) && state.team;
    if (entry.revision === revision && entry.removed.length &&
        (!verified || entry.removed.some(role => Object.hasOwn(verified.agentModels, role)))) return true;
    const { primaries } = entry;
    return !!primaries && (!verified || !Object.keys(verified.agentModels).some(role =>
      primaries.has(role) && primaries.get(role) !== JSON.stringify(preset.roles[role]?.models[0])));
  }
  function observe(preset: PresetDefinition, revision: string, state: SlimPresetState) {
    if (blocked(preset, revision, state)) return false;
    if (pending.get(preset.slim)?.revision === revision && loadedPreset(state, preset)) pending.delete(preset.slim);
    return true;
  }
  return { committed, blocked, observe };
}

/** Upstream RPC inputs are strict objects with non-empty strings. */
const slimReadInputSchema = z.strictObject({
  sessionID: z.string().min(1),
});

const slimApplyInputSchema = z.strictObject({
  sessionID: z.string().min(1),
  presetName: z.string().min(1),
});

/**
 * Local replica of the Slim portable RPC definition. The plugin package
 * is not a dependency of Trophilot, so the definition is declared here and
 * handed to the host `ctx.rpc(...)` client exactly like the upstream one.
 */
export const slimSessionPresetRpcDefinition = {
  id: slimSessionPresetRpcID,
  methods: {
    read: {
      input: slimReadInputSchema,
      output: slimPresetStateSchema,
      errors: {
        session_location_mismatch: z.null(),
      },
    },
    apply: {
      input: slimApplyInputSchema,
      output: slimPresetStateSchema,
    },
  },
  events: {},
} as const;

export interface ReadSlimPresetRequest {
  readonly sessionID: string;
  readonly signal?: AbortSignal;
}

export interface ApplySlimPresetRequest {
  readonly sessionID: string;
  readonly presetName: string;
  readonly signal?: AbortSignal;
}

const readSlimPresetRequestSchema = z.strictObject({
  sessionID: nonBlank("request.sessionID must be a non-empty string"),
  signal: abortSignalSchema.optional(),
});

const applySlimPresetRequestSchema = z.strictObject({
  sessionID: nonBlank("request.sessionID must be a non-empty string"),
  presetName: nonBlank("request.presetName must be a non-empty string"),
  signal: abortSignalSchema.optional(),
});

/**
 * - `invalid_input`: request failed zod validation before any RPC call.
 * - `aborted`: the caller's signal was already aborted, aborted during the
 *   call, or aborted before its receipt could be confirmed.
 * - `location_mismatch`: Slim returned its declared
 *   `session_location_mismatch` method error.
 * - `unavailable` / `apply_failed`: the RPC call itself failed (read /
 *   apply); system errors such as `rpc.method_not_found` keep their type in
 *   the message and the original value in `cause`.
 * - `invalid_output`: the returned value failed the state output schema.
 * - `mismatch`: the receipt names a different session than requested.
 * - `receipt_mismatch`: an apply receipt that does not confirm the write
 *   (not bound, or a different preset than requested).
 */
export type SlimFailureReason =
  | "invalid_input"
  | "aborted"
  | "location_mismatch"
  | "unavailable"
  | "apply_failed"
  | "invalid_output"
  | "mismatch"
  | "receipt_mismatch";

export interface SlimFailure {
  readonly ok: false;
  readonly reason: SlimFailureReason;
  readonly message: string;
  readonly cause?: unknown;
  /** Parsed receipt, present when the failure came from a received state. */
  readonly state?: SlimPresetState;
}

export type ReadSlimPresetResult =
  | { readonly ok: true; readonly state: SlimPresetState }
  | SlimFailure;

export type ApplySlimPresetResult =
  | { readonly ok: true; readonly state: SlimPresetState }
  | SlimFailure;

/** What a policy requires of one critical role: the exact model and variant. */
export interface SlimRoleRequirement {
  readonly model: string;
  readonly variant: string;
}

/** Every critical role of a policy preset, keyed by role name. */
export type SlimRoleRequirements = Readonly<Record<string, SlimRoleRequirement>>;

/** How one required role looks in a state Slim reported. */
export interface SlimRoleObservation {
  readonly role: string;
  /** `match` only for exactly the required model and variant. */
  readonly status: "match" | "mismatch" | "missing";
  /** What the policy required of this role. */
  readonly expected: {
    readonly model: string;
    readonly variant: string;
  };
  /** Raw Slim values; a role Slim does not report has both parts `undefined`. */
  readonly observed: {
    readonly model: string | undefined;
    readonly variant: string | undefined;
  };
}

// Own properties only: a role named like `constructor` must not resolve to
// something inherited and masquerade as a Slim report.
function own(record: Record<string, string> | undefined, role: string): string | undefined {
  return record !== undefined && Object.hasOwn(record, role) ? record[role] : undefined;
}

/**
 * Compares every required role with the team a state reports. Upstream maps
 * role name to `provider/model` in `agentModels` and to a variant in
 * `agentVariants`; `team` is optional, and a role absent from both maps is
 * `missing`, never a match. Values are compared exactly.
 */
export function observeSlimRoles(
  state: SlimPresetState,
  roles: SlimRoleRequirements,
): SlimRoleObservation[] {
  const team = state.team;
  return Object.entries(roles).map(([role, required]) => {
    const model = own(team?.agentModels, role);
    const variant = own(team?.agentVariants, role);
    const status =
      model === undefined && variant === undefined
        ? "missing"
        : model === required.model && variant === required.variant
          ? "match"
          : "mismatch";
    return {
      role,
      status,
      expected: { model: required.model, variant: required.variant },
      observed: { model, variant },
    };
  });
}

/**
 * `true` only when Slim reports exactly the required model and variant for
 * every role. No roles prove nothing, so an empty requirement is `false`.
 */
export function slimRolesProve(state: SlimPresetState, roles: SlimRoleRequirements): boolean {
  return Object.keys(roles).length > 0 && observeSlimRoles(state, roles).every((role) => role.status === "match");
}

function failure(
  reason: SlimFailureReason,
  message: string,
  extra?: { readonly cause?: unknown; readonly state?: SlimPresetState },
): SlimFailure {
  return {
    ok: false,
    reason,
    message,
    ...(extra?.cause !== undefined ? { cause: extra.cause } : {}),
    ...(extra?.state !== undefined ? { state: extra.state } : {}),
  };
}

function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid value";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(error);
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { readonly name?: unknown }).name === "AbortError";
  }
  return false;
}

/**
 * Reads the RPC error type off a thrown MethodError / system error. The host
 * client surfaces them as `{ type, message, data }` values (or Error objects
 * carrying a `type`), possibly wrapped in a `cause` chain; classification
 * uses only that declared type, never message text.
 */
function thrownRpcType(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== "object" || current === null) return undefined;
    const record = current as {
      readonly type?: unknown;
      readonly _tag?: unknown;
      readonly cause?: unknown;
    };
    if (typeof record.type === "string" && record.type.length > 0) {
      return record.type;
    }
    if (typeof record._tag === "string" && record._tag.length > 0) {
      return record._tag;
    }
    if (record.cause === undefined || record.cause === current) {
      return undefined;
    }
    current = record.cause;
  }
  return undefined;
}

type SlimOperation = "read" | "apply";

type SlimCallResult =
  | { readonly ok: true; readonly state: SlimPresetState }
  | SlimFailure;

async function runSlimCall(
  operation: SlimOperation,
  signal: AbortSignal | undefined,
  call: () => Promise<unknown>,
): Promise<SlimCallResult> {
  let raw: unknown;
  try {
    raw = await call();
  } catch (error) {
    if (isAbortFailure(error, signal)) {
      return failure("aborted", errorMessage(error), { cause: error });
    }
    const rpcType = thrownRpcType(error);
    if (rpcType === "session_location_mismatch") {
      return failure("location_mismatch", errorMessage(error), {
        cause: error,
      });
    }
    const reason: SlimFailureReason =
      operation === "apply" ? "apply_failed" : "unavailable";
    const message = errorMessage(error);
    return failure(
      reason,
      rpcType !== undefined && !message.includes(rpcType)
        ? `${rpcType}: ${message}`
        : message,
      { cause: error },
    );
  }

  if (signal?.aborted) {
    // The call may have landed (for apply, the write may already be in
    // effect); without a confirmed receipt it must not count as success.
    return failure(
      "aborted",
      `Slim preset ${operation} aborted before its receipt could be confirmed`,
    );
  }

  const parsed = slimPresetStateSchema.safeParse(raw);
  if (!parsed.success) {
    return failure(
      "invalid_output",
      `Slim preset ${operation} returned invalid output: ${describeIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return { ok: true, state: parsed.data };
}

/** Reads one session's Slim preset state. Never writes. */
export async function readSlimPreset(
  ctx: Pick<Plugin.Context, "rpc">,
  request: ReadSlimPresetRequest,
): Promise<ReadSlimPresetResult> {
  const parsed = readSlimPresetRequestSchema.safeParse(request);
  if (!parsed.success) {
    return failure(
      "invalid_input",
      `Invalid Slim preset read request: ${describeIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }

  const { sessionID, signal } = parsed.data;
  if (signal?.aborted) {
    return failure(
      "aborted",
      "Slim preset read aborted before it started",
    );
  }

  const result = await runSlimCall("read", signal, async () =>
    ctx
      .rpc(slimSessionPresetRpcDefinition)
      .read({ sessionID }, { signal }),
  );
  if (!result.ok) return result;

  if (result.state.sessionID !== sessionID) {
    return failure(
      "mismatch",
      `Slim preset read returned state for session ${result.state.sessionID} instead of requested ${sessionID}`,
      { state: result.state },
    );
  }
  return { ok: true, state: result.state };
}

/**
 * Explicitly applies a named preset to one session. Success requires the
 * returned receipt to confirm the write: same session, `bound`, and the
 * requested preset name (the session ID check runs first and reports as
 * `mismatch`, the write-confirmation checks as `receipt_mismatch`).
 */
export async function applySlimPreset(
  ctx: Pick<Plugin.Context, "rpc">,
  request: ApplySlimPresetRequest,
): Promise<ApplySlimPresetResult> {
  const parsed = applySlimPresetRequestSchema.safeParse(request);
  if (!parsed.success) {
    return failure(
      "invalid_input",
      `Invalid Slim preset apply request: ${describeIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }

  const { sessionID, presetName, signal } = parsed.data;
  if (signal?.aborted) {
    return failure(
      "aborted",
      "Slim preset apply aborted before it started; no write was sent",
    );
  }

  const result = await runSlimCall("apply", signal, async () =>
    ctx
      .rpc(slimSessionPresetRpcDefinition)
      .apply({ sessionID, presetName }, { signal }),
  );
  if (!result.ok) return result;

  if (result.state.sessionID !== sessionID) {
    return failure(
      "mismatch",
      `Slim preset apply returned state for session ${result.state.sessionID} instead of requested ${sessionID}`,
      { state: result.state },
    );
  }
  if (
    result.state.status !== "bound" ||
    result.state.presetName !== presetName
  ) {
    return failure(
      "receipt_mismatch",
      `Slim preset apply receipt does not confirm requested preset ${presetName} for session ${sessionID}: status=${result.state.status}, presetName=${result.state.presetName ?? "null"}`,
      { state: result.state },
    );
  }
  return { ok: true, state: result.state };
}

// --- Apply and confirm -------------------------------------------------------

/** Per-step bound, in milliseconds, used when `timeoutMs` is omitted. */
export const slimConfirmDefaultTimeoutMs = 10_000;

/** Largest delay `setTimeout` accepts without overflowing. */
const maxTimeoutMs = 2 ** 31 - 1;

/** `applySlimPreset`'s request plus a per-step bound for each step below. */
export interface ApplySlimPresetAndConfirmRequest
  extends ApplySlimPresetRequest {
  /** Bound in milliseconds for the pre-read, the apply and the read-back. */
  readonly timeoutMs?: number;
}

const slimConfirmRequestSchema = applySlimPresetRequestSchema.extend({
  timeoutMs: z
    .number()
    .positive("request.timeoutMs must be a positive number of milliseconds")
    .max(maxTimeoutMs, `request.timeoutMs must be at most ${maxTimeoutMs}`)
    .optional(),
});

/** The step that decided a failure; a write was sent only from `apply` on. */
export type SlimConfirmStage = "preread" | "apply" | "readback";

/**
 * `SlimFailureReason` of the step that decided the outcome, plus:
 * - `timeout`: the step outlived its `timeoutMs` bound. For the apply this
 *   means no receipt arrived in time; the write may still land.
 * - `readback_failed`: the read-back could not reach Slim. Its `unavailable`
 *   is re-labelled, as `switchModelExplicit` does, so that the reason alone
 *   shows a write was already sent.
 */
export type SlimConfirmFailureReason =
  | SlimFailureReason
  | "timeout"
  | "readback_failed";

export type ApplySlimPresetAndConfirmResult =
  | {
      readonly ok: true;
      readonly confirmed: true;
      /** State before the apply (the pre-read). */
      readonly before: SlimPresetState;
      /** The receipt that confirmed the apply: same session, bound, requested name. */
      readonly receipt: SlimPresetState;
      /** The independent read-back: same session, bound, requested name. */
      readonly observed: SlimPresetState;
    }
  | {
      readonly ok: false;
      /**
       * Decided by the read-back alone: `true` only when it showed the
       * requested session bound to the requested preset, even if the apply
       * receipt failed or never arrived. `false` when no read-back ran, it
       * failed, or it showed anything less.
       */
      readonly confirmed: boolean;
      readonly reason: SlimConfirmFailureReason;
      readonly stage: SlimConfirmStage;
      readonly message: string;
      readonly cause?: unknown;
      /** Pre-read state; present once the pre-read succeeded. */
      readonly before?: SlimPresetState;
      /** State the apply returned, whatever it said; absent when it returned none. */
      readonly receipt?: SlimPresetState;
      /** State the read-back returned, whatever it said; absent when it returned none. */
      readonly observed?: SlimPresetState;
    };

/** A failed step: its own failure, or `timeout` when it outlived its bound. */
interface StepFailure {
  readonly reason: SlimConfirmFailureReason;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * A step that outlived its bound has no result of its own: it counts as the
 * caller's cancellation when the caller had cancelled by the time the step
 * ended, else as a timeout. Evaluated straight after the step, so later
 * cancellations cannot change it.
 */
function stepFailure(
  result: SlimFailure | undefined,
  caller: AbortSignal | undefined,
  timeoutMs: number,
): StepFailure {
  const expired: StepFailure = caller?.aborted
    ? { reason: "aborted", message: "aborted before it returned" }
    : { reason: "timeout", message: `did not return within ${timeoutMs}ms` };
  return result ?? expired;
}

/**
 * Runs one step under a bound of `timeoutMs` and, when given, the caller's
 * signal. Both reach the step as one derived signal, and the timer and the
 * listener are released when the step settles or the bound expires.
 * If the peer ignores cancellation, the wait ends at the deadline.
 * The peer may still finish later, but its result is
 * discarded, since a step that outlived the bound resolves here to
 * `undefined`. Without a caller signal nothing but the bound can end the
 * step, which is what keeps the read-back independent.
 */
async function boundedStep<T>(
  timeoutMs: number,
  caller: AbortSignal | undefined,
  step: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  const cancel = () => controller.abort(caller?.reason);
  if (caller?.aborted) cancel();
  else caller?.addEventListener("abort", cancel);
  let expire = () => {};
  const expired = new Promise<undefined>((resolve) => {
    expire = () => resolve(undefined);
  });
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(`Slim preset step exceeded ${timeoutMs}ms`, "TimeoutError"),
    );
    expire();
  }, timeoutMs);
  try {
    return await Promise.race([step(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", cancel);
  }
}

/**
 * Explicitly applies a named preset to one session and confirms it, in three
 * bounded steps: a pre-read, at most one apply, and an independent read-back.
 *
 * - Invalid input, a cancelled caller, or a pre-read that fails or outlives
 *   its bound send no write and read nothing back.
 * - Once sent, the apply is never retried, and the session is read back on a
 *   fresh signal even if the apply threw, was cancelled, or outlived its
 *   bound. That read-back is a point-in-time observation: a write may still
 *   land after it.
 * - `confirmed` comes from the read-back alone: the requested session,
 *   bound, with the requested name. `ok` additionally requires the receipt
 *   to have confirmed the same, so a failed or missing receipt over a
 *   matching read-back is `confirmed: true, ok: false`, and a confirmed
 *   receipt without a matching read-back is `confirmed: false`.
 * - The caller's signal requests cancellation. A peer that ignores it can
 *   keep us waiting until the step's deadline. A cancellation that arrives
 *   during the read-back changes nothing: the read-back still runs, and the
 *   reason already settled for the apply stands.
 *
 * The binding affects future child sessions only. Nothing here writes config.
 */
export async function applySlimPresetAndConfirm(
  ctx: SlimRpcContext,
  request: ApplySlimPresetAndConfirmRequest,
  // Trusted backend only: acquire the policy lane after the pre-read and
  // keep it across dispatch. A denied guard throws before any write.
  dispatch?: (signal: AbortSignal, send: () => Promise<ApplySlimPresetResult>, before: SlimPresetState) => Promise<ApplySlimPresetResult>,
): Promise<ApplySlimPresetAndConfirmResult> {
  const parsed = slimConfirmRequestSchema.safeParse(request);
  if (!parsed.success) {
    return {
      ok: false,
      confirmed: false,
      reason: "invalid_input",
      stage: "preread",
      message: `Invalid Slim preset confirm request: ${describeIssues(parsed.error)}`,
      cause: parsed.error,
    };
  }
  const { sessionID, presetName, signal } = parsed.data;
  const timeoutMs = parsed.data.timeoutMs ?? slimConfirmDefaultTimeoutMs;
  const read = (step: AbortSignal) =>
    readSlimPreset(ctx, { sessionID, signal: step });

  // 1. Explicit pre-read: a session Slim cannot show is not written.
  const before = await boundedStep(timeoutMs, signal, read);
  if (!before?.ok) {
    const failed = stepFailure(before, signal, timeoutMs);
    return {
      ok: false,
      confirmed: false,
      stage: "preread",
      reason: failed.reason,
      message: `Slim preset pre-read failed: ${failed.message}; no write was sent`,
      ...(failed.cause !== undefined ? { cause: failed.cause } : {}),
    };
  }
  // A caller that cancelled while the pre-read was returning stops here.
  if (signal?.aborted) {
    return {
      ok: false,
      confirmed: false,
      stage: "apply",
      reason: "aborted",
      message: "Slim preset apply aborted before it was sent; no write was sent",
      before: before.state,
    };
  }

  // 2. At most one apply, never retried. Its outcome, including the reason
  //    of a missing receipt, is settled here, before the read-back: a caller
  //    that cancels during the read-back cannot relabel an apply that
  //    outlived its bound as its own cancellation.
  const applied = await boundedStep(timeoutMs, signal, step => {
    const send = () => applySlimPreset(ctx, { sessionID, presetName, signal: step });
    return dispatch ? dispatch(step, send, before.state) : send();
  });
  const outcome = applied?.ok
    ? { ok: true as const, state: applied.state }
    : { ok: false as const, failure: stepFailure(applied, signal, timeoutMs), state: applied?.state };
  // 3. An independent read-back: the apply was sent, so the session is
  //    observed whatever the caller's signal says by now, and only this
  //    observation decides `confirmed`. Same session is enforced by
  //    `readSlimPreset` itself.
  const observed = await boundedStep(timeoutMs, undefined, read);
  const confirmed =
    observed?.ok === true &&
    observed.state.status === "bound" &&
    observed.state.presetName === presetName;
  const states = {
    before: before.state,
    ...(outcome.state ? { receipt: outcome.state } : {}),
    ...(observed?.state ? { observed: observed.state } : {}),
  };

  // The receipt decides first: a matching read-back cannot make up for it.
  if (!outcome.ok) {
    return {
      ok: false,
      confirmed,
      stage: "apply",
      reason: outcome.failure.reason,
      message: `Slim preset apply did not confirm preset ${presetName} for session ${sessionID}: ${outcome.failure.message}${applied ? "" : "; the write may still land"}`,
      ...(outcome.failure.cause !== undefined ? { cause: outcome.failure.cause } : {}),
      ...states,
    };
  }
  if (!observed?.ok || !confirmed) {
    const failed: StepFailure = !observed?.ok
      ? stepFailure(observed, undefined, timeoutMs)
      : {
          reason: "mismatch",
          message: `the session shows status=${observed.state.status}, presetName=${observed.state.presetName ?? "null"}`,
        };
    return {
      ok: false,
      confirmed: false,
      stage: "readback",
      reason: failed.reason === "unavailable" ? "readback_failed" : failed.reason,
      message: `Slim preset read-back did not confirm preset ${presetName} for session ${sessionID}: ${failed.message}`,
      ...(failed.cause !== undefined ? { cause: failed.cause } : {}),
      ...states,
    };
  }
  return {
    ok: true,
    confirmed: true,
    before: before.state,
    receipt: outcome.state,
    observed: observed.state,
  };
}
