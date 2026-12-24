import type {
  Control, ControlResult, DecisionRecord, Runtime, RuntimeContext, RuntimeOptions,
} from "./control-contract";
import { readSession } from "./host";
import { decidePreset, needsQuota, type PresetConfig } from "./presets";
import { readQuotaSnapshot } from "./quota";
import { applySlimPreset, readSlimPreset } from "./slim";

interface Session {
  recent: DecisionRecord[];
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

export function createRuntime(
  ctx: RuntimeContext,
  config: PresetConfig | undefined,
  options: RuntimeOptions = {},
): Runtime {
  const { now = Date.now, timeoutMs = 10_000, schedule = wake } = options;
  const lifetime = new AbortController();
  const sessions = new Map<string, Session>();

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
    const session = existing ?? { recent: [] };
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
    request: Control | { action: "activity" },
    caller?: AbortSignal,
    polling = false,
  ): Promise<ControlResult> {
    const { action } = request;
    const readOnly = action === "preview" || action === "status";
    let enabled = false;
    let session = sessions.get(sessionID);
    let verified = false;
    let remember = false;
    function finish(result: DecisionRecord["result"], reason: string, preset?: string): ControlResult {
      const decision = { at: now(), result, reason, ...(preset ? { preset } : {}) };
      if (remember && session && !lifetime.signal.aborted) {
        session.recent = [decision, ...session.recent].slice(0, historyLimit);
      }
      const recent = verified ? session?.recent.map(d => ({ ...d })) ?? [] : [];
      return { enabled: enabled && !session?.disableQueued, decision: { ...decision }, recent };
    }
    if (lifetime.signal.aborted || caller?.aborted) return finish("hold", "cancelled");
    if (!config || typeof config.auto !== "boolean") return finish("hold", "invalid configuration");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
      return finish("hold", "invalid timeout");
    }
    if (typeof sessionID !== "string" || !sessionID.trim()) return finish("hold", "invalid session");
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
        session.evaluation?.abort();
        stopPolling(session);
      } else if (session.evaluation || session.applying) {
        return finish("hold", "evaluation busy");
      }
    }
    const evaluation = new AbortController();
    if (!readOnly && action !== "auto") session!.evaluation = evaluation;
    const signal = AbortSignal.any([lifetime.signal, evaluation.signal, ...(caller ? [caller] : [])]);
    const step = <T>(start: (signal: AbortSignal) => Promise<T>) => bounded(timeoutMs, signal, start);
    const key = `trophilot.v1.auto.${sessionID}`;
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
      verified = (await step(signal => readSession(ctx.session, sessionID, { signal }))).ok;
      if (!verified) return finish("failed", "session unavailable");
      remember = !readOnly;
      enabled = await setting();
      signal.throwIfAborted();
      if (action === "status") {
        if (session?.disableQueued || session?.changing || session?.saving) {
          enabled = false;
          return finish("hold", "setting pending");
        }
        return finish("hold", enabled ? "auto enabled" : "auto disabled");
      }
      if (action === "auto") {
        const state = session!;
        if (state.disableQueued && request.enabled) return finish("hold", "disable queued");
        await step(async () => {
          state.saving = true;
          try {
            await ctx.storage.set(key, request.enabled);
            // A disable already in flight also satisfies later disables.
            if (!request.enabled) state.disableQueued = false;
          } finally {
            state.saving = false;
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
      if (action === "activity") {
        if (!enabled) {
          stopPolling(session!);
          return finish("hold", "auto disabled");
        }
        poll(sessionID, session!);
      }
      const quota = needsQuota(config)
        ? await step(signal => readQuotaSnapshot(ctx, { sessionID, signal, now, maxAgeMs: config.maxAgeMs }))
        : undefined;
      if (quota && !quota.ok) return finish("hold", "quota unavailable");
      const choose = () => decidePreset(config, now(), quota);
      const { preset, reason } = choose();
      if (!preset) return finish("hold", reason);
      if (!config.allowedPresets.includes(preset)) return finish("hold", "preset not allowed");
      const read = (signal: AbortSignal) => readSlimPreset(ctx, { sessionID, signal });
      const before = await step(read);
      if (!before.ok) return finish("failed", "preset unavailable");
      if (action !== "preview") {
        enabled = false;
        enabled = await setting();
      }
      signal.throwIfAborted();
      if (action === "activity" && !enabled) {
        stopPolling(session!);
        return finish("hold", "auto disabled");
      }
      if (choose().preset !== preset) return finish("hold", "decision expired");
      if (before.state.status === "bound" && before.state.presetName === preset) {
        return finish("unchanged", reason, preset);
      }
      if (action === "preview") return finish("selected", reason, preset);

      const state = session!;
      let failure: string | undefined;
      try {
        const receipt = await step(async signal => {
          state.applying = true;
          try {
            return await applySlimPreset(ctx, { sessionID, presetName: preset, signal });
          } finally {
            state.applying = false;
            drain(sessionID, state);
          }
        });
        if (!receipt.ok) failure = "apply unconfirmed";
      } catch (error) {
        failure = error instanceof Timeout ? "apply timeout" : "apply interrupted";
      }
      // Even an ambiguous apply may have landed. Observe independently,
      // but a matching observation never repairs a missing receipt.
      const observed = await bounded(timeoutMs, lifetime.signal, read);
      signal.throwIfAborted();
      if (failure) return finish("failed", failure);
      if (!observed.ok || observed.state.status !== "bound" || observed.state.presetName !== preset) {
        return finish("failed", "readback mismatch");
      }
      if (choose().preset !== preset) return finish("failed", "decision expired");
      return finish("applied", reason, preset);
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
        flushDisable(sessionID, session!);
      }
      if (session?.evaluation === evaluation) {
        session.evaluation = undefined;
        drain(sessionID, session);
      }
    }
  }

  async function activity(id: string) {
    await run(id, { action: "activity" });
  }

  return {
    control(id, request, signal) {
      return run(id, request, signal);
    },
    activity,
    dispose() {
      lifetime.abort();
      for (const session of sessions.values()) session.cancel?.();
      sessions.clear();
    },
  };
}
