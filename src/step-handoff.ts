import { acquire, retain, settle } from "./execution-fence";
import { ReadFailure } from "./catalog";
import { bounded } from "./session-tree";
import { checkBoundary, same, type BoundaryPort, type Observation } from "./boundary";
import { ModelRef, type Operation, type OperationPhase, type Reason } from "./phase6-contract";
import type { JournalRow, operationJournal } from "./operation-journal";

export interface Start {
  id: string; digest: string; root: string; session: string; nodeKey: string; role: string | null;
  from: ModelRef | null; target: ModelRef; timeout: number; compression: boolean;
  fresh?: boolean; activity?: Observation["activity"]; signal?: AbortSignal;
  validate(signal: AbortSignal): Promise<void>;
  dispatch?(signal: AbortSignal, send: () => Promise<void>): Promise<void>;
  record?(op: Operation, messageID?: string): void;
}
type Live = {
  request: Start; initial?: Observation; op: Operation; controller: AbortController;
  deadline: AbortSignal;
  expire(): void; release(): void; working: boolean; dispatched: boolean;
};
export function createHandoff(port: BoundaryPort, journal: ReturnType<typeof operationJournal>) {
  const live = new Map<string, Live>();
  const expired = new Map<string, { root: string; op: Operation }>();
  function drop(job: Live) {
    job.deadline.removeEventListener("abort", job.expire);
    live.delete(job.request.session);
    if (job.dispatched && !["adopted","confirmed"].includes(job.op.phase))
      retain(job.request.session, job.request.id);
    else job.release();
  }
  async function save(job: Live, phase: OperationPhase, reason: Reason | null = null, messageID?: string) {
    const { request: r } = job;
    const done = ["blocked","uncertain","adopted","confirmed","cancelled"].includes(phase);
    const op = { ...job.op, phase, reason, updatedAt: Date.now(), canCancel: !done && !job.dispatched,
      switchVerified: job.op.switchVerified || ["adopted","switched"].includes(phase),
      executionVerified: phase === "confirmed" };
    const row: JournalRow = { id: r.id, root: r.root, session: r.session, digest: r.digest,
      intent: done ? "ack" : "handoff", result: op };
    // An expired write may still land. Never race it with a second write,
    // and never resume dispatch from its late completion.
    if (!job.deadline.aborted) {
      try { await bounded(journal.write(row), job.deadline); }
      catch (error) {
        if (!job.deadline.aborted) { drop(job); throw error; }
      }
    }
    if (job.deadline.aborted) {
      job.controller.abort("TIMEOUT");
      if (!done) throw new ReadFailure("TIMEOUT");
      op.phase = job.dispatched ? "uncertain" : "blocked";
      op.reason = "TIMEOUT";
      op.executionVerified = false;
      expired.set(r.id, { root: r.root, op });
      if (expired.size > 128) expired.delete(expired.keys().next().value!);
    }
    job.op = op;
    if (done) {
      drop(job);
      r.record?.(op, messageID);
    }
    return op;
  }
  async function stop(job: Live, error: unknown) {
    if (live.get(job.request.session) !== job) throw error;
    const code = job.controller.signal.aborted ? job.controller.signal.reason :
      error instanceof ReadFailure ? error.code : "BOUNDARY_EXPIRED";
    return save(job, job.dispatched ? "uncertain" : code === "CANCELLED" ? "cancelled" : "blocked", code);
  }
  function abort(job: Live, code: Reason) {
    job.controller.abort(code);
    if (!job.working) {
      job.working = true;
      return stop(job, new ReadFailure(code));
    }
  }
  async function dispatch(job: Live, idle: boolean) {
    const { request: r, controller: { signal } } = job;
    const send = (action: () => Promise<void>) => {
      const guarded = () => {
        signal.throwIfAborted();
        job.deadline.throwIfAborted();
        job.dispatched = true;
        return action();
      };
      return bounded(r.dispatch ? r.dispatch(signal, guarded) : guarded(), signal);
    };
    if (!idle) await save(job, "boundary_ready");
    await save(job, idle ? "idle_switch_pending" : "switch_pending");
    await bounded(r.validate(signal), signal);
    const latest = await bounded(port.observe(r.session, signal), signal);
    checkBoundary(latest, job.initial, r.fresh);
    if (r.fresh && !latest.fresh) throw new ReadFailure("EXECUTION_CHANGED");
    signal.throwIfAborted();
    await send(() => port.switchAtBoundary(r.session, r.target, signal));
    const after = await bounded(port.observe(r.session, signal), signal);
    if (!same(after.model, r.target)) throw new ReadFailure("READBACK_MISMATCH");
    checkBoundary(after, { ...job.initial!, model: r.target }, r.fresh);
    if (idle) return save(job, "adopted");
    await save(job, "switched");
    await save(job, "continuation_pending");
    await bounded(r.validate(signal), signal);
    const ready = await bounded(port.observe(r.session, signal), signal);
    checkBoundary(ready, { ...job.initial!, model: r.target });
    signal.throwIfAborted();
    await send(() => port.continue(r.session, r.compression, signal));
    return save(job, "awaiting_execution");
  }
  async function run(job: Live, work: () => Promise<Operation>) {
    job.working = true;
    try {
      const op = await work();
      if (job.controller.signal.aborted && live.get(job.request.session) === job) return await stop(job, null);
      return op;
    } catch (error) { return await stop(job, error); }
    finally { job.working = false; }
  }
  return {
    active(root: string, ids: Map<string,string>) {
      return [...ids].flatMap(([nodeKey, id]) => {
        const job = live.get(id);
        return job?.request.root === root ? [{ ...job.op, nodeKey }] : [];
      });
    },
    async start(r: Start) {
      const deadline = AbortSignal.timeout(r.timeout);
      const existing = await bounded(journal.read(r.id, r.digest), deadline);
      if (existing) {
        if (existing.result && "phase" in existing.result) return existing.result;
        throw new ReadFailure("OPERATION_CONFLICT");
      }
      const release = acquire(r.session);
      const job: Live = {
        request: r, release, deadline, controller: new AbortController(), working: true, dispatched: false,
        expire() { void abort(job, "TIMEOUT")?.catch(() => {}); },
        op: { operationID: r.id, phase: "requested", nodeKey: r.nodeKey, role: r.role,
          from: r.from, target: r.target, updatedAt: Date.now(), switchVerified: false,
          executionVerified: false, canCancel: true, reason: null },
      };
      live.set(r.session, job);
      deadline.addEventListener("abort", job.expire, { once: true });
      const cancel = () => abort(job, r.signal?.reason?.name === "TimeoutError" ? "TIMEOUT" : "CANCELLED");
      if (r.signal?.aborted) cancel();
      else r.signal?.addEventListener("abort", cancel, { once: true });
      return run(job, async () => {
        const { signal } = job.controller;
        await save(job, "requested");
        await bounded(journal.claim(r.session, r.id, deadline), deadline);
        signal.throwIfAborted();
        await bounded(r.validate(signal), signal);
        const state = job.initial = { ...await bounded(port.observe(r.session, signal), signal) };
        checkBoundary(state, undefined, r.fresh);
        if (r.activity && state.activity !== r.activity) throw new ReadFailure("MODE_EXCLUDED");
        if (!same(state.model, r.from)) throw new ReadFailure("MODEL_CHANGED");
        if (same(state.model, r.target)) throw new ReadFailure("UNCHANGED");
        await save(job, "validated");
        if (state.activity !== "busy") return dispatch(job, true);
        await save(job, "boundary_pending");
        const armed = await save(job, "armed");
        return state.tools ? save(job, "waiting_tool") : armed;
      }).finally(() => r.signal?.removeEventListener("abort", cancel));
    },
    async step(id: string) {
      const job = live.get(id);
      if (!job || job.working || !["armed","waiting_tool"].includes(job.op.phase)) return;
      return run(job, () => dispatch(job, false));
    },
    async executed(id: string, messageID: string, model: unknown) {
      const job = live.get(id);
      if (!job || job.working || job.op.phase !== "awaiting_execution") return;
      return run(job, async () => {
        if (!same(ModelRef.parse(model), job.op.target)) throw new ReadFailure("MODEL_CHANGED");
        const state = await bounded(port.observe(id, job.controller.signal), job.controller.signal);
        if (state.generation !== job.initial?.generation) throw new ReadFailure("EXECUTION_CHANGED");
        if (!same(state.model, job.op.target)) throw new ReadFailure("MODEL_CHANGED");
        return save(job, "confirmed", null, messageID);
      });
    },
    async status(root: string, operationID: string, action: string) {
      const timeout = expired.get(operationID);
      if (timeout?.root === root && action !== "operationReconcile") return timeout.op;
      const deadline = [...live.values()].find(j => j.request.id === operationID)?.deadline ?? AbortSignal.timeout(5000);
      const row = await bounded(journal.read(operationID), deadline);
      if (!row?.result || !("phase" in row.result) || row.root !== root || !row.session)
        throw new ReadFailure("NO_TARGET");
      const job = live.get(row.session);
      if (job?.request.id === operationID) {
        if (action !== "operationCancel") return job.op;
        if (job.dispatched || job.working) throw new ReadFailure("OPERATION_CONFLICT");
        return abort(job, "CANCELLED")!;
      }
      if (row.intent === "ack") {
        if (action === "operationReconcile" && (row.result.phase === "adopted" && row.result.switchVerified ||
            row.result.phase === "confirmed" && row.result.switchVerified && row.result.executionVerified)) {
          settle(row.session, operationID);
          expired.delete(operationID);
        }
        return row.result;
      }
      // Only phases before switch intent prove that dispatch never started.
      // A matching native selection alone is not an execution receipt.
      const before = ["requested","validated","boundary_pending","armed","waiting_tool","boundary_ready"].includes(row.result.phase);
      const op: Operation = { ...row.result, phase: before ? "blocked" : "uncertain", canCancel: false,
        reason: before ? "BOUNDARY_EXPIRED" : "EXECUTION_UNCONFIRMED" };
      if (action === "operationReconcile") await bounded(journal.write({ ...row, result: op, intent: "ack" }), deadline);
      return op;
    },
    dispose() {
      for (const job of live.values()) void abort(job, "DISPOSED")?.catch(() => {});
    },
  };
}
