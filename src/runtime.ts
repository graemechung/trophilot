import { exclusive } from "./execution-fence";
import {
  controlSessionIDSchema,
  nativeModelSchema,
  type ApplyEligibility,
  type Control,
  type DecisionRecord,
  type PolicyHold,
  type PolicyTarget,
  type Runtime,
  type RuntimeContext,
  type RuntimeOptions,
  type RuntimeRequestOptions,
  type RuntimeResult,
  type SessionKind,
  type StatusEvidence,
  type TeamPolicyHold,
  type TeamPolicyTarget,
  type TeamStatusEvidence,
} from "./control-contract";
import { readSession, type SessionInfo } from "./host";
import { TEAM_PRESETS, decidePreset, needsQuota, type Policy, type TeamPresetName } from "./presets";
import { readQuotaSnapshot, type QuotaSnapshotSuccess } from "./quota";
import {
  applySlimPreset,
  observeSlimRoles,
  readSlimPreset,
  slimRolesProve,
  type SlimPresetState,
  type SlimRoleRequirements,
} from "./slim";
import { decideTeam, teamNeedsQuota, type Decision, type TeamTrigger } from "./team";
import type { Trigger } from "./phase6-contract";

export function autoKey(policy: Policy, sessionID: string) {
  return policy.version === 3 ? `trophilot.v3.auto.${sessionID}` : `trophilot.v1.auto.${sessionID}`;
}

interface Session {
  recent: DecisionRecord[];
  /** Counts settled and started writes, so a concurrent read can date itself. */
  revision: number;
  evaluation?: AbortController;
  changing?: boolean;
  disableQueued?: boolean;
  applying?: boolean;
  saving?: boolean;
  cancel?: () => void;
  pendingWake?: boolean;
}

const minute = 60_000;
const sessionLimit = 64;
const historyLimit = 10;

const wake: NonNullable<RuntimeOptions["schedule"]> = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  timer.unref();
  return () => clearTimeout(timer);
};

class Timeout extends Error {}

// Bound the caller's wait, not the lifetime of a write. Storage has no
// cancellation API and an RPC peer may ignore the signal.
async function bounded<T>(
  timeout: number,
  signal: AbortSignal,
  start: (step: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const deadline = performance.now() + timeout;
  const step = new AbortController();
  const cancel = () => step.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => step.abort(new Timeout()), timeout);
  try {
    const stopped = new Promise<never>((_, reject) => {
      step.signal.addEventListener("abort", () => reject(step.signal.reason), { once: true });
    });
    const value = await Promise.race([start(step.signal), stopped]);
    step.signal.throwIfAborted();
    // A delayed timer must not authorize a late receipt.
    if (performance.now() >= deadline) throw new Timeout();
    return value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

// Locked @opencode/schema 2.6.6 `Session.Info`: `parentID` is optional and is
// the only root/child marker. Absent means root. A parent must be another
// session, named with the same syntax as a control session ID; anything else
// cannot be classified and is never written.
export function classifySession(session: SessionInfo): SessionKind {
  const parent = session.parentID;
  if (parent === undefined) return "root";
  if (!controlSessionIDSchema.safeParse(parent).success || parent === session.id) return "invalid";
  return "child";
}

type Blocked = Extract<ApplyEligibility, { eligible: false }>["reason"];

// Evidence for a reply that left before anything was observed. Fresh on every
// call: reports are returned by reference, so no caller can corrupt a later
// reply through an earlier one. A team report also says nothing was evaluated.
function withheld(
  config: Policy | undefined,
  apply: Blocked = "stale",
  hold: PolicyHold | null = null,
): Evidence {
  const report: StatusEvidence = {
    session: null,
    model: null,
    slim: { status: "unavailable" },
    roles: null,
    target: null,
    hold,
    apply: { eligible: false, reason: apply },
  };
  return config?.version === 3 ? { ...report, team: null } : report;
}

// Wire bounds mirror the policy: only safe identifiers are shown, and an
// unsafe value is withheld whole rather than truncated or rewritten.
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const modelRef = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const shown = (value: unknown, pattern: RegExp): string | null =>
  typeof value === "string" && pattern.test(value) ? value : null;

// The session's current native model is separate evidence from the binding
// future children would inherit. Unknown or unsafe parts withhold the whole.
function nativeModel(model: SessionInfo["model"]): StatusEvidence["model"] {
  const checked = nativeModelSchema.safeParse(model);
  return checked.success ? checked.data : null;
}

const holds: readonly PolicyHold[] = [
  "quota unavailable",
  "invalid time",
  "no matching rule",
  "invalid configuration",
];
const holdReason = (reason: string): PolicyHold =>
  holds.find((hold) => hold === reason) ?? "invalid configuration";
const teamHolds: readonly TeamPolicyHold[] = [
  ...holds,
  "condition unknown",
  "earlier unknown",
  "observed",
];
const teamHoldReason = (reason: string): TeamPolicyHold =>
  teamHolds.find((hold) => hold === reason) ?? "invalid configuration";

/** Status evidence of either policy version, each in its own closed shape. */
type Evidence = StatusEvidence | TeamStatusEvidence;

/** A logical preset as its policy maps it, tagged with the policy's version. */
interface Target<Version extends 2 | 3 = 2 | 3> {
  readonly version: Version;
  readonly name: Version extends 2 ? PolicyTarget["preset"] : TeamPolicyTarget["preset"];
  /** The Slim preset this logical preset maps to. */
  readonly slim: string;
  /** The critical roles that prove the mapping. */
  readonly roles: SlimRoleRequirements;
}

/** A decision's target, or its policy's version when it names none. */
type Resolved =
  | { readonly version: 2; readonly selected: Target<2> | undefined }
  | { readonly version: 3; readonly selected: Target<3> | undefined };

const isTeamPreset = (name: string): name is TeamPresetName =>
  (TEAM_PRESETS as readonly string[]).includes(name);

// Only the policy's own preset names resolve, under its own version. A
// decision naming anything else is a configuration fault and never reaches
// a write.
function targetPreset(config: Policy, name: string): Target<2> | Target<3> | undefined {
  if (config.version === 2) {
    if (name !== "default" && name !== "gpt-led") return;
    const preset = config.presets[name];
    return preset ? { version: 2, name, slim: preset.slim, roles: preset.roles } : undefined;
  }
  if (!isTeamPreset(name)) return;
  return { version: 3, name, slim: config.presets[name].slim, roles: config.presets[name].roles };
}

// The target carries its policy's version: a version 2 policy resolves only
// version 2 targets and a version 3 policy only version 3 ones. With no
// target, the policy's own version still decides the shape of the report.
function resolve(policy: Policy, name: string | undefined): Resolved {
  const selected = name ? targetPreset(policy, name) : undefined;
  if (selected?.version === 3) return { version: 3, selected };
  if (selected?.version === 2) return { version: 2, selected };
  return policy.version === 2 ? { version: 2, selected: undefined } : { version: 3, selected: undefined };
}

// The preset names a policy maps, for judging a child's own binding.
const presetNames = (config: Policy): readonly string[] =>
  config.version === 2 ? ["default", "gpt-led"] : TEAM_PRESETS;

// Whether any rule needs quota evidence; a policy without one never reads it.
const needsEvidence = (config: Policy): boolean =>
  config.version === 2 ? needsQuota(config) : teamNeedsQuota(config);

// The same decision, not merely the same preset: rule identity and
// authorization must hold too. Version 2 decisions carry neither, so for
// them this is exactly the earlier preset comparison.
const sameDecision = (after: Decision, before: Decision): boolean =>
  after.preset === before.preset && after.ruleId === before.ruleId &&
  after.proof?.authorized === before.proof?.authorized;

// A report's target names exactly the presets its policy version defines.
const targetOf = <Version extends 2 | 3>(
  selected: Target<Version> | undefined,
  reason: PolicyTarget["reason"],
): { preset: Target<Version>["name"]; reason: PolicyTarget["reason"]; slim: string } | null =>
  selected ? { preset: selected.name, reason, slim: selected.slim } : null;

// Proof needs the same session, a bound state, the mapped name and the exact
// model and variant of every critical role. Less than that never counts as
// unchanged, as a receipt, as a read-back, or as a binding a child may switch.
// It is still only what Slim reports for future children, not what the host
// dispatches.
function provesTarget(
  sessionID: string,
  selected: Target,
  state: SlimPresetState | undefined,
): boolean {
  return state !== undefined && state.sessionID === sessionID && state.status === "bound" &&
    state.presetName === selected.slim && slimRolesProve(state, selected.roles);
}

type BlockReason = "child unbound" | "child bound" | "evidence mismatch";
interface Block {
  readonly result: "hold" | "failed";
  readonly reason: BlockReason;
}

// A child's binding is its own session's future team, never its parent's. It
// may switch only a binding the policy knows and Slim proves: a configured
// preset's mapped name with that preset's exact critical roles. An unbound
// child has nothing to switch. A name the policy does not map, or a mapped
// name without its roles, is not this session's to change and blocks closed.
function childBlock(config: Policy, sessionID: string, state: SlimPresetState): Block | undefined {
  if (state.status !== "bound") return { result: "hold", reason: "child unbound" };
  for (const name of presetNames(config)) {
    const found = targetPreset(config, name);
    if (!found || found.slim !== state.presetName) continue;
    return provesTarget(sessionID, found, state) ? undefined
      : { result: "failed", reason: "evidence mismatch" };
  }
  return { result: "hold", reason: "child bound" };
}

// The status word for each way a child is not written.
const eligibilityOf: Record<BlockReason, Blocked> = {
  "child unbound": "unbound child",
  "child bound": "child bound",
  "evidence mismatch": "evidence mismatch",
};

export function createRuntime(
  ctx: RuntimeContext,
  config: Policy | undefined,
  options: RuntimeOptions = {},
  onRootApplied?: (id: string, preset: string, at: number, trigger: Trigger) => void,
  beforeApply?: (id: string) => Promise<void>,
): Runtime & { delegation(id: string): Promise<void> } {
  const { now = Date.now, timeoutMs = 10_000, schedule = wake } = options;
  const lifetime = new AbortController();
  const sessions = new Map<string, Session>();
  // In-flight status fences, by session. Creation is marked here because a
  // session created and evicted again during one status would otherwise
  // leave that status looking at the same absent snapshot it started with.
  const statusFences = new Map<string, Set<{ changed: boolean }>>();

  function markStatusFences(id: string) {
    const fences = statusFences.get(id);
    if (fences) for (const fence of fences) fence.changed = true;
  }

  function track(id: string, promote: boolean): Session | undefined {
    const existing = sessions.get(id);
    if (existing && !promote) return existing;
    if (existing) sessions.delete(id);
    if (sessions.size >= sessionLimit) {
      // Never evict an outstanding write, even after its caller timed out.
      const idle = [...sessions].find(([, s]) =>
        !s.evaluation && !s.changing && !s.applying && !s.saving);
      if (!idle) return;
      idle[1].cancel?.();
      sessions.delete(idle[0]);
    }
    const session = existing ?? { recent: [], revision: 0 };
    if (!existing) markStatusFences(id);
    sessions.set(id, session);
    return session;
  }

  function stopPolling(session: Session) {
    session.pendingWake = false;
    session.cancel?.();
    session.cancel = undefined;
  }

  // Either the caller or the underlying storage write may finish first.
  // Keep a single disable intent until both have released the setting.
  function flushDisable(id: string, session: Session) {
    if (!session.disableQueued || session.changing || session.saving ||
        lifetime.signal.aborted || sessions.get(id) !== session) return;
    session.disableQueued = false;
    void run(id, { action: "auto", enabled: false });
  }

  // A wake belongs to the new minute. Coalesce missed boundaries, but
  // consume the latest one as soon as both evaluation and write settle.
  function drain(id: string, session: Session) {
    if (!session.pendingWake || session.evaluation || session.applying ||
        session.changing || session.saving || sessions.get(id) !== session) return;
    session.pendingWake = false;
    void run(id, { action: "activity" }, undefined, true);
  }

  function poll(id: string, session: Session) {
    if (session.cancel || lifetime.signal.aborted) return;
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) return;
    const cancel = schedule(() => {
      if (session.cancel !== cancel || sessions.get(id) !== session) return;
      session.cancel = undefined;
      session.pendingWake = true;
      drain(id, session);
    }, minute - at % minute);
    session.cancel = cancel;
  }

  async function run(
    sessionID: string,
    request: Control | { action: "activity"; delegation?: boolean },
    caller?: AbortSignal,
    polling = false,
    options: RuntimeRequestOptions = {},
  ): Promise<RuntimeResult> {
    const { action } = request;
    const readOnly = action === "preview" || action === "status";
    // Evidence is computed only for a status a trusted, correlated caller
    // asked about. The model-facing tool never asks.
    const inspect = action === "status" && options.evidence === true;
    let enabled = false;
    let session = sessions.get(sessionID);
    // A status never creates a tracked session, so fence the whole setting
    // and evidence observation on this session alone: snapshot its identity
    // and revision before the first await (absent is its own snapshot). A
    // creation, eviction/recreation, revision move or pending setting change
    // for this session during the read makes the setting it started with
    // obsolete, even when that read later resolves with the old value; other
    // sessions are never consulted.
    const fencedSession = action === "status" ? session : undefined;
    const fencedRevision = fencedSession?.revision;
    let fence: { changed: boolean } | undefined;
    if (action === "status") {
      fence = { changed: false };
      let fences = statusFences.get(sessionID);
      if (!fences) statusFences.set(sessionID, fences = new Set<{ changed: boolean }>());
      fences.add(fence);
    }
    const settingFenced = (): boolean => {
      if (action !== "status") return false;
      const current = sessions.get(sessionID);
      return fence?.changed === true || current !== fencedSession || current?.revision !== fencedRevision ||
        current?.changing === true || current?.saving === true || current?.disableQueued === true;
    };
    // Every run path returns through finish(), so the fence's lifetime is
    // exactly the reply's.
    const releaseFence = () => {
      if (!fence) return;
      const fences = statusFences.get(sessionID);
      fences?.delete(fence);
      if (fences?.size === 0) statusFences.delete(sessionID);
      fence = undefined;
    };
    let verified = false;
    let remember = false;
    let report: Evidence | undefined;
    function finish(result: DecisionRecord["result"], reason: string, preset?: string): RuntimeResult {
      releaseFence();
      const decision = { at: now(), result, reason, ...(preset ? { preset } : {}) };
      if (remember && session && !lifetime.signal.aborted) {
        session.recent = [decision, ...session.recent].slice(0, historyLimit);
      }
      const recent = verified ? session?.recent.map(d => ({ ...d })) ?? [] : [];
      // A reply that left before a report exists says so instead of guessing.
      const evidence = inspect ? report ?? withheld(config) : undefined;
      return {
        enabled: enabled && !session?.disableQueued,
        decision: { ...decision },
        recent,
        ...(evidence ? { evidence } : {}),
      };
    }
    if (lifetime.signal.aborted || caller?.aborted) return finish("hold", "cancelled");
    if (!config || typeof config.auto !== "boolean") {
      if (inspect) report = withheld(config, "invalid", "invalid configuration");
      return finish("hold", "invalid configuration");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
      if (inspect) report = withheld(config, "invalid");
      return finish("hold", "invalid timeout");
    }
    if (typeof sessionID !== "string" || !sessionID.trim()) {
      if (inspect) report = withheld(config, "invalid");
      return finish("hold", "invalid session");
    }
    if (!readOnly && action !== "auto" && action !== "apply-once" && action !== "activity") {
      return finish("hold", "invalid control");
    }
    if (action === "auto" && typeof request.enabled !== "boolean") return finish("hold", "invalid setting");
    if (!readOnly) {
      session = track(sessionID, !polling);
      if (!session) return finish("hold", "session limit");
      if (session.changing || session.saving) {
        if (action === "auto" && !request.enabled) {
          session.disableQueued = true;
          session.evaluation?.abort();
          stopPolling(session);
          return finish("hold", "disable queued");
        }
        return finish("hold", "setting busy");
      }
      if (action === "auto") {
        session.changing = true;
        session.revision += 1;
        session.evaluation?.abort();
        stopPolling(session);
      } else if (session.evaluation || session.applying) {
        return finish("hold", "evaluation busy");
      }
    }
    // Narrowed once: the hoisted inspector below does not inherit it.
    const policy = config;
    // A trigger's task state is never read from a prompt or a tool argument.
    // A prompt or task wake reports it unknown. A timer wake or a manual
    // control reports no ordinary task, as the legacy timer and manual paths
    // did not.
    const trigger: TeamTrigger = {
      normalTask: action === "activity" && !polling ? "unknown" : false,
    };
    const choose = (evidence: QuotaSnapshotSuccess | undefined): Decision => {
      if (policy.version === 2) return decidePreset(policy, now(), evidence);
      const decision = decideTeam(policy, now(), evidence, trigger);
      // A failed snapshot may still explain unknown rules or an observation,
      // but must not make a time-only winner look writable in status.
      return decision.preset && !evidence && teamNeedsQuota(policy)
        ? { reason: "quota unavailable" } : decision;
    };
    const evaluation = new AbortController();
    if (!readOnly && action !== "auto") session!.evaluation = evaluation;
    const signal = AbortSignal.any([lifetime.signal, evaluation.signal, ...(caller ? [caller] : [])]);
    const step = <T>(start: (signal: AbortSignal) => Promise<T>) => bounded(timeoutMs, signal, start);
    const key = autoKey(policy, sessionID);
    async function setting(): Promise<boolean> {
      const value = await step(() => ctx.storage.get(key));
      if (value === undefined) return config!.auto;
      if (typeof value !== "boolean") throw new Error();
      return value;
    }
    try {
      // A previously enabled session stays subscribed across transient
      // verification or storage failures. Only a known false stops it.
      if (polling) poll(sessionID, session!);
      const read = await step(signal => readSession(ctx.session, sessionID, { signal }));
      verified = read.ok;
      if (!read.ok) return finish("failed", "session unavailable");
      remember = !readOnly;
      // Identity is exact by now (the reader enforces it). Classification is
      // required before anything else: a session that is neither root nor
      // child is never written, whatever the control.
      const kind = classifySession(read.session);
      if (kind === "invalid" && action !== "status") return finish("hold", "invalid session");
      enabled = await setting();
      signal.throwIfAborted();
      if (action === "status") {
        if (settingFenced()) {
          enabled = false;
          if (inspect) report = { ...withheld(config), session: kind, model: nativeModel(read.session.model) };
          return finish("hold", "setting pending");
        }
        if (inspect) {
          report = kind === "invalid"
            ? { ...withheld(config, "invalid"), session: "invalid" }
            : await inspectSession(read.session, kind);
          // The setting moved while evidence was read. Neither that report
          // nor the enabled/reason from the earlier setting read is current,
          // so discard the report for the same withheld pending shape as
          // above: a decided target, hold, child block or eligibility from
          // the raced observation must not leak into a pending reply.
          if (settingFenced()) {
            enabled = false;
            report = { ...withheld(config), session: kind, model: nativeModel(read.session.model) };
            return finish("hold", "setting pending");
          }
        }
        return finish("hold", enabled ? "auto enabled" : "auto disabled");
      }
      if (action === "auto") {
        const state = session!;
        if (state.disableQueued && request.enabled) return finish("hold", "disable queued");
        await step(async () => {
          state.saving = true;
          state.revision += 1;
          try {
            await ctx.storage.set(key, request.enabled);
            // A disable already in flight also satisfies later disables.
            if (!request.enabled) state.disableQueued = false;
          } finally {
            state.saving = false;
            state.revision += 1;
            flushDisable(sessionID, state);
          }
        });
        signal.throwIfAborted();
        if (state.disableQueued) {
          enabled = false;
          return finish("hold", "disable queued");
        }
        enabled = request.enabled;
        if (enabled) poll(sessionID, state);
        return finish("unchanged", enabled ? "auto enabled" : "auto disabled");
      }
      const readSlim = (signal: AbortSignal) => readSlimPreset(ctx, { sessionID, signal });
      // A blocked child has no continuation: a later explicit control re-reads.
      // A preview is read-only and stops nothing, not even a wake an earlier
      // control armed.
      const blockedChild = (block: Block): RuntimeResult => {
        if (action !== "preview" && session) stopPolling(session);
        return finish(block.result, block.reason);
      };
      if (action === "activity" && !enabled) {
        stopPolling(session!);
        return finish("hold", "auto disabled");
      }
      if (kind === "child") {
        // A child is judged on its own binding first, so a quota hold never
        // hides why it cannot be written and a blocked child never keeps
        // polling. Only the child's own session is ever read or named.
        const binding = await step(readSlim);
        if (!binding.ok) return finish("failed", "preset unavailable");
        const block = childBlock(config, sessionID, binding.state);
        if (block) return blockedChild(block);
      }
      if (action === "activity") poll(sessionID, session!);
      const snapshot = needsEvidence(policy)
        ? await step(signal => readQuotaSnapshot(ctx, { sessionID, signal, now, maxAgeMs: policy.maxAgeMs }))
        : undefined;
      if (policy.version === 2 && snapshot && !snapshot.ok) return finish("hold", "quota unavailable");
      const quota = snapshot?.ok ? snapshot : undefined;
      const first = choose(quota);
      const { preset, reason } = first;
      if (!preset) return finish("hold", reason);
      // The Slim preset and the critical roles come from the policy's mapping
      // of this logical preset, never from the caller or a literal.
      const selected = targetPreset(policy, preset);
      if (!selected) return finish("hold", "invalid configuration");
      const slimName = selected.slim;
      const proves = (state: SlimPresetState | undefined) => provesTarget(sessionID, selected, state);
      // The last await before a write must be the write's own evidence, so the
      // setting is re-read first and the Slim state after it. The checks below
      // then sit next to the apply with nothing asynchronous in between, and a
      // binding that moved during the setting read is read as it is now. A
      // disable that lands during the final read still stops the write: every
      // disable aborts this evaluation before it saves the setting.
      if (action !== "preview") {
        enabled = false;
        enabled = await setting();
      }
      const before = await step(readSlim);
      if (!before.ok) return finish("failed", "preset unavailable");
      // A child's binding may have moved while quota and the setting were read.
      // It is checked again here, next to the write.
      if (kind === "child") {
        const block = childBlock(config, sessionID, before.state);
        if (block) return blockedChild(block);
      }
      const proven = proves(before.state);
      // Already bound to the mapped name but the critical roles are missing or
      // wrong: the name alone proves nothing, so fail closed, no write.
      if (!proven && before.state.status === "bound" && before.state.presetName === slimName) {
        return finish("failed", "evidence mismatch");
      }
      signal.throwIfAborted();
      if (action === "activity" && !enabled) {
        stopPolling(session!);
        return finish("hold", "auto disabled");
      }
      if (!sameDecision(choose(quota), first)) return finish("hold", "decision expired");
      if (proven) return finish("unchanged", reason, preset);
      if (action === "preview") return finish("selected", reason, preset);

      const state = session!;
      let failure: string | undefined;
      try {
        const receipt = await step(async signal => {
          state.applying = true;
          state.revision += 1;
          try {
            const send = () => applySlimPreset(ctx, { sessionID, presetName: slimName, signal });
            if (!beforeApply) return await send();
            return await exclusive(sessionID, "root", () => exclusive(sessionID, "policy", async () => {
              await beforeApply(sessionID);
              signal.throwIfAborted();
              return send();
            }));
          } finally {
            state.applying = false;
            state.revision += 1;
            drain(sessionID, state);
          }
        });
        if (!receipt.ok || !proves(receipt.state)) failure = "apply unconfirmed";
      } catch (error) {
        failure = error instanceof Timeout ? "apply timeout" : "apply interrupted";
      }
      // Even an ambiguous apply may have landed. Observe independently,
      // but a matching observation never repairs a missing receipt.
      const observed = await bounded(timeoutMs, lifetime.signal, readSlim);
      signal.throwIfAborted();
      if (failure) return finish("failed", failure);
      if (!observed.ok || !proves(observed.state)) {
        return finish("failed", "readback mismatch");
      }
      if (!sameDecision(choose(quota), first)) return finish("failed", "decision expired");
      const applied = finish("applied", reason, preset);
      if (kind === "root" && onRootApplied) {
        const cause = request.action !== "activity" ? "manual" : polling ? "minute" :
          request.delegation ? "delegation" : "prompt";
        try { onRootApplied(sessionID, preset, applied.decision.at, cause); }
        catch { /* Reporting cannot change the outcome of a verified write. */ }
      }
      return applied;
    } catch (error) {
      if (evaluation.signal.aborted) {
        remember = false;
        enabled = false;
      }
      if (signal.aborted) return finish("hold", "cancelled");
      return finish("failed", error instanceof Timeout ? "timeout" : "operation unavailable");
    } finally {
      if (action === "auto") {
        session!.changing = false;
        session!.revision += 1;
        flushDisable(sessionID, session!);
      }
      if (session?.evaluation === evaluation) {
        session.evaluation = undefined;
        drain(sessionID, session);
      }
    }

    // One bounded, read-only observation: the policy target and the binding
    // Slim reports for this session. A report that raced a write or a moved
    // decision is marked stale rather than presented as current. It carries
    // identifiers only: no session, parent or project ID, no quota.
    async function inspectSession(info: SessionInfo, kind: "root" | "child"): Promise<Evidence> {
      const watched = sessions.get(sessionID);
      const revision = watched?.revision;
      // A failed quota read is a policy hold, not an error: the status still
      // reports the binding and why apply is not offered.
      const quota = needsEvidence(policy)
        ? await step(signal => readQuotaSnapshot(ctx, { sessionID, signal, now, maxAgeMs: policy.maxAgeMs }))
            .catch(() => undefined)
        : undefined;
      signal.throwIfAborted();
      const fresh: QuotaSnapshotSuccess | undefined = quota?.ok ? quota : undefined;
      const decision = choose(fresh);
      // The report takes its policy's version: a preset only a version 3
      // policy resolves is reported in the version 3 shape, never the reverse.
      const resolved = resolve(policy, decision.preset);
      const selected = resolved.selected;
      let state: SlimPresetState | undefined;
      try {
        const slim = await step(signal => readSlimPreset(ctx, { sessionID, signal }));
        if (slim.ok) state = slim.state;
      } catch {
        // Unavailable, as reported below; an abort is rethrown next.
      }
      signal.throwIfAborted();
      const after = sessions.get(sessionID);
      // The same decision, not merely the same preset: a moved rule or a
      // moved authorization is as stale as a moved target.
      const stale = settingFenced() || (after !== undefined &&
          (after !== watched || after.revision !== revision || after.evaluation !== undefined ||
            after.changing || after.saving || after.applying || after.disableQueued)) ||
        !sameDecision(choose(fresh), decision);
      const bound = state?.status === "bound" ? state : undefined;
      // A decision that names a preset the policy cannot map is a fault.
      const fault = decision.preset !== undefined && !selected;
      // Apply eligibility mirrors the write path: a child is judged on its own
      // binding first, then the target, the freshness of this report, whether
      // the binding could be read, and the evidence a root needs not to fail
      // closed. An eligible status therefore never hides a blocked write.
      const child = state && kind === "child" ? childBlock(policy, sessionID, state) : undefined;
      const blocked: Blocked | undefined = child
        ? eligibilityOf[child.reason]
        : fault
          ? "invalid"
          : !selected
            ? "no target"
            : stale
              ? "stale"
              : !state
                ? "unavailable"
                : bound && bound.presetName === selected.slim && !provesTarget(sessionID, selected, bound)
                  ? "evidence mismatch"
                  : undefined;
      const apply: ApplyEligibility = blocked ? { eligible: false, reason: blocked } : { eligible: true };
      const reason = decision.reason === "rule matched" ? "rule matched" : "fallback";
      const binding = bound
        ? { status: "bound" as const, presetName: shown(bound.presetName, identifier) }
        : state ? { status: "unbound" as const } : { status: "unavailable" as const };
      // Observed parts are shown only when they are safe; the status stays.
      const roles = selected && bound ? observeSlimRoles(bound, selected.roles).map((role) => ({
        role: role.role,
        status: role.status,
        expected: role.expected,
        observed: {
          model: shown(role.observed.model, modelRef),
          variant: shown(role.observed.variant, identifier),
        },
      })) : null;
      // Each version's report carries only its own preset names and holds.
      if (resolved.version === 3) {
        return {
          session: kind,
          model: nativeModel(info.model),
          slim: binding,
          roles,
          target: targetOf(resolved.selected, reason),
          hold: selected ? null : fault ? "invalid configuration" : teamHoldReason(decision.reason),
          apply,
          team: decision.proof ?? null,
        };
      }
      return {
        session: kind,
        model: nativeModel(info.model),
        slim: binding,
        roles,
        target: targetOf(resolved.selected, reason),
        hold: selected ? null : fault ? "invalid configuration" : holdReason(decision.reason),
        apply,
      };
    }
  }

  async function activity(id: string) {
    await run(id, { action: "activity" });
  }

  return {
    control(id, request, signal, options) {
      return run(id, request, signal, false, options);
    },
    activity,
    async delegation(id) { await run(id, { action: "activity", delegation: true }); },
    dispose() {
      lifetime.abort();
      for (const session of sessions.values()) session.cancel?.();
      sessions.clear();
    },
  };
}
