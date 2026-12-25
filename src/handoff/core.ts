import { z } from "zod";
import { acquireLegacy } from "../execution-fence";
import { sessionIDSchema, type ModelRefInput } from "../host";
import type { Journal } from "./journal";

/**
 * Handoff coordinator: one durable state machine per operation, shared by the
 * `trophilot_handoff` tool and the `trophilot-handoff.v1` RPC (see
 * registration.ts). It has no events and no timers of its own.
 *
 * Actions (the tool input adds `action`; the RPC uses the method name):
 * - `begin(operationID, childID, model, pause?)` fixes the target and creates
 *   the record. Repeated by the same owner with identical parameters it is
 *   read-only and returns the record's current phase, whatever that is,
 *   including a pending one. Different parameters for the same ID, or a child
 *   that already has an open record, are a conflict.
 * - `status`, `verify`, `commit`, `confirm`, `abandon` take the operation ID
 *   only. `status` never probes the host and never writes; `verify` re-runs
 *   the boundary check and records `ready` only from `pause_queued`.
 * All six require an owner: a missing owner rejects even the local, read-only
 * `status`, and an operation owned by someone else is `unauthorized` for
 * every action. An unknown operation ID is `unauthorized` for every action
 * except `begin`, which creates the record.
 *
 * Boundary check: the caller must be the child's direct parent, the child
 * idle (busy only while a pause is being requested) and its inbox empty. The
 * target model is compared by exact read-back where the child should already
 * be on it: by `verify` from `switched` and right before a resume is sent.
 * A busy child is never interrupted; only an explicitly requested pause
 * coordinates it, and a pause steers a busy child without waking an idle one.
 * A resume is sent only for an operation whose pause enqueue receipt already
 * matched, once the boundary and model read-back pass.
 *
 * Every write records intent, rechecks the boundary, runs, then records its
 * result. Only the sender can undo an undispatched intent by CAS when the
 * boundary blocks it. A segment that already succeeded is never redone.
 * A timeout, cancellation, mismatch or post-write failure leaves the
 * uncertain phase in place: one unobserved result is not proof that a write
 * did not happen, so reconcile before doing anything else.
 *
 * Phases:
 * - `pause_pending` / `resume_pending`: intent recorded, outcome unknown.
 *   `status` and an identical `begin` stay read-only and every other action
 *   but `confirm` is refused. Only `confirm` advances them, and only when the
 *   fixed message receipt matches; it never resends.
 * - `pause_queued`: the pause's enqueue receipt matched. That proves the
 *   enqueue, not that the child has become idle; `verify` records `ready`
 *   once the boundary passes.
 * - `ready`: `commit` (also accepted from `pause_queued`) re-checks the
 *   boundary, then switches.
 * - `switch_pending`: only `confirm` with a terminal applied receipt for
 *   this exact attempt and a fresh direct-child model readback can advance
 *   to `switched` or `adopted`. It never sends. A stock switch has no such
 *   proof and remains locked even on matching readback.
 * - `switched`: switched, resume not yet sent; `commit` re-checks the
 *   boundary and model without switching again.
 * - `adopted` (switch read back, no pause sent) / `resume_queued`: `confirm`
 *   requires the execution evidence below; `abandon` can close `adopted`
 *   but never `resume_queued`. `status`, an identical `begin`, `verify` and `commit`
 *   are read-only in these phases.
 * - `confirmed` / `abandoned`: terminal. `abandoned` closes the record; it
 *   neither revokes accepted messages nor means the host rolled back. It is
 *   refused while a write is unreconciled (`*_pending`), so abandoning can
 *   never release a pending intent.
 *
 * For `pause_pending` / `resume_pending`, `confirm`
 * reconciles the fixed message receipt, nothing more; no execution evidence
 * is involved. For `adopted` / `resume_queued` it requires execution evidence
 * that correlates to this child, this operation and the target model
 * including variant, with an execution strictly after the recorded boundary
 * and, for a resume, matching the resume message ID. A reply from before the
 * handoff never counts, and without such proof the phase does not change.
 * In the other open phases `confirm` is read-only.
 *
 * Limits inherited from the ports: the host gives no atomicity between a
 * boundary check and a switch (the journal's version check protects the
 * write-ahead record only and does not lock host calls), and the external
 * handover and residue stop-write rules of trusted-file apply.
 */

const id = sessionIDSchema.max(256).regex(/^[^\p{Cc}]+$/u);
const modelRefSchema = z.strictObject({ id, providerID: id, variant: id.optional() });

export const handoffRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("begin"),
    operationID: id,
    childID: id,
    model: modelRefSchema,
    pause: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.enum(["status", "verify", "commit", "confirm", "abandon"]),
    operationID: id,
  }),
]);

const phaseSchema = z.enum([
  "pause_pending", "pause_queued", "ready", "switch_pending", "switched",
  "resume_pending", "resume_queued", "adopted", "confirmed", "abandoned",
]);
const failureSchema = z.enum([
  "invalid_input", "unauthorized", "aborted", "unavailable", "conflict",
  "busy", "inbox", "uncertain", "mismatch", "closed",
]);
export const handoffResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), operationID: id, phase: phaseSchema }),
  z.strictObject({ ok: z.literal(false), reason: failureSchema }),
]);
export type HandoffRequest = z.infer<typeof handoffRequestSchema>;
export type HandoffPhase = z.infer<typeof phaseSchema>;
export type HandoffFailure = z.infer<typeof failureSchema>;
export type HandoffResult = z.infer<typeof handoffResultSchema>;

export interface HandoffMessage {
  childID: string;
  operationID: string;
  messageID: string;
  kind: "pause" | "resume";
}
export interface HandoffReceipt {
  sessionID: string;
  messageID: string;
}
export interface HandoffExecution {
  childID: string;
  operationID: string;
  model: ModelRefInput;
  /** Exclusive lower bound in Unix milliseconds. */
  after: number;
  messageID?: string;
}
export interface HandoffEvidence {
  sessionID: string;
  operationID: string;
  model: ModelRefInput;
  createdAt: number;
  messageID?: string;
}

export interface HandoffSwitch {
  attemptID: string;
  operationID: string;
  childID: string;
  model: ModelRefInput;
}
/** Paired capability. A receipt attests terminal application, never just acceptance. */
export interface HandoffSwitchPort {
  dispatch(input: HandoffSwitch, signal?: AbortSignal): Promise<void>;
  receipt(input: HandoffSwitch, signal?: AbortSignal): Promise<(HandoffSwitch & { outcome: "applied" }) | undefined>;
}

/** Trusted readers must correlate receipts and subsequent assistant execution
 * to this operation, not merely find the last reply with the requested model. */
export interface HandoffHost {
  readonly correlatedSwitch?: HandoffSwitchPort;
  get(childID: string, signal?: AbortSignal): Promise<{
    id: string; parentID?: string; model?: ModelRefInput;
  }>;
  active(childID: string, signal?: AbortSignal): Promise<boolean | undefined>;
  /** True if there are pending messages. */
  inbox(childID: string, signal?: AbortSignal): Promise<boolean | undefined>;
  switchModel(childID: string, model: ModelRefInput, signal?: AbortSignal): Promise<void>;
  synthetic(input: HandoffMessage, signal?: AbortSignal): Promise<HandoffReceipt>;
  receipt(input: HandoffMessage, signal?: AbortSignal): Promise<HandoffReceipt | undefined>;
  execution(input: HandoffExecution, signal?: AbortSignal): Promise<HandoffEvidence | undefined>;
}
export interface HandoffCoordinator {
  run(request: HandoffRequest, ownerID: string | undefined, signal?: AbortSignal): Promise<HandoffResult>;
}

const messageID = z.string().regex(/^msg_[a-f0-9]{32}$/);
const attemptID = z.uuidv4();
const switchReceipt = z.strictObject({
  attemptID, operationID: id, childID: id, model: modelRefSchema, outcome: z.literal("applied"),
});
const recordSchema = z.strictObject({
  operationID: id, childID: id, ownerID: id, model: modelRefSchema,
  pause: z.boolean(),
  phase: phaseSchema,
  attemptID: attemptID.optional(),
  pauseID: messageID.optional(),
  resumeID: messageID.optional(),
  after: z.int().nonnegative().optional(),
}).refine(({ ownerID, childID, pause, phase, pauseID, resumeID, after, attemptID }) => {
  if (attemptID && phase !== "switch_pending") return false;
  if (ownerID === childID || (pauseID && !pause)) return false;
  switch (phase) {
    case "abandoned":
      return !pauseID && !resumeID && after === undefined;
    case "ready":
    case "switch_pending":
      return !resumeID && after === undefined;
    case "pause_pending":
    case "pause_queued":
    case "switched":
      return !!pauseID && !resumeID && after === undefined;
    case "adopted":
      return !pauseID && !resumeID && after !== undefined;
    case "resume_pending":
    case "resume_queued":
      return !!pauseID && !!resumeID && after !== undefined;
    case "confirmed":
      return !!pauseID === !!resumeID && after !== undefined;
  }
});
type Entry = z.infer<typeof recordSchema>;
const closed = (r: Entry) => r.phase === "confirmed" || r.phase === "abandoned";
const graphSchema = z.strictObject({
  version: z.literal(1),
  records: z.array(recordSchema),
}).refine(({ records }) => {
  const operations = new Set<string>(), children = new Set<string>(), intents = new Set<string>();
  for (const r of records) {
    if (operations.has(r.operationID)) return false;
    operations.add(r.operationID);
    if (!closed(r)) {
      if (children.has(r.childID)) return false;
      children.add(r.childID);
    }
    for (const key of [r.pauseID, r.resumeID, r.attemptID]) {
      if (!key) continue;
      if (intents.has(key)) return false;
      intents.add(key);
    }
  }
  return true;
});

export const emptyHandoffGraph: string = JSON.stringify({ version: 1, records: [] });
function parseGraph(data: string) {
  try {
    return graphSchema.parse(JSON.parse(data));
  } catch {
    // Neither a JSON excerpt nor validation details belong in setup errors.
    throw new Error("Invalid handoff graph");
  }
}
export function validateHandoffGraph(data: string): void {
  parseGraph(data);
}

function sameModel(actual: ModelRefInput | undefined, target: ModelRefInput) {
  return actual?.id === target.id && actual.providerID === target.providerID &&
    actual.variant === target.variant;
}
function newID() {
  return `msg_${crypto.randomUUID().replaceAll("-", "")}`;
}
class Rejection {
  constructor(readonly reason: HandoffFailure) {}
}
function reject(reason: HandoffFailure): never {
  throw new Rejection(reason);
}
function check(signal?: AbortSignal) {
  if (signal?.aborted) reject("aborted");
}

// Race individual calls, never the workflow: an ignored cancellation must not
// leave a continuation that can issue a later write.
async function call<T>(signal: AbortSignal | undefined, invoke: () => Promise<T>): Promise<T> {
  if (!signal) return invoke();
  check(signal);
  let abort!: () => void;
  try {
    const value = await new Promise<T>((resolve, fail) => {
      abort = () => fail(new Rejection("aborted"));
      signal.addEventListener("abort", abort, { once: true });
      invoke().then(resolve, fail);
    });
    check(signal);
    return value;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createHandoffCoordinator(
  { journal, host }: { journal: Journal; host: HandoffHost },
): HandoffCoordinator {
  const run: HandoffCoordinator["run"] = async (input, ownerID, signal) => {
    // All state below is per invocation. Only a successful whole-graph CAS
    // elects a sender, including across reconstructed coordinators.
    let dispatched = false;
    let release: (() => void) | undefined;
    try {
      if (!ownerID || !id.safeParse(ownerID).success) reject("unauthorized");
      const parsed = handoffRequestSchema.safeParse(input);
      if (!parsed.success) reject("invalid_input");
      const request = parsed.data;
      const { operationID } = request;
      const invoke = <T>(fn: () => Promise<T>) => call(signal, fn);
      async function load() {
        const { version, data } = await invoke(() => journal.read());
        const graph = parseGraph(data === null ? emptyHandoffGraph : data);
        const current = graph.records.find(r => r.operationID === operationID);
        return { version, graph, current };
      }
      let snapshot = await load();
      let saved: Entry | undefined;
      // Refresh the CAS token after a previous save, allowing unrelated child
      // progress but never overwriting a concurrent reconciliation of our row.
      async function refresh() {
        snapshot = await load();
        if (JSON.stringify(snapshot.current) !== JSON.stringify(saved)) reject("conflict");
        saved = undefined;
      }
      async function save(next: Entry): Promise<Entry>;
      async function save(next: undefined): Promise<undefined>;
      async function save(next: Entry | undefined): Promise<Entry | undefined> {
        if (saved) await refresh();
        const { version, graph, current } = snapshot;
        const index = current ? graph.records.indexOf(current) : graph.records.length;
        if (next) graph.records[index] = next;
        else graph.records.splice(index, 1);
        const checked = graphSchema.parse(graph);
        const data = JSON.stringify(checked);
        await invoke(() => journal.write(version, data));
        saved = next && checked.records[index];
        dispatched = false;
        return saved;
      }
      const result = (r: Entry): HandoffResult => {
        check(signal);
        return { ok: true, operationID, phase: r.phase };
      };
      async function get(childID: string) {
        if (ownerID === childID) reject("unauthorized");
        const session = await invoke(() => host.get(childID, signal));
        if (session?.id !== childID || session.parentID !== ownerID) reject("unauthorized");
        return session;
      }
      async function boundary(childID: string, allowBusy = false, target?: ModelRefInput) {
        const session = await get(childID);
        if (target && !sameModel(session.model, target)) reject("mismatch");
        const active = await invoke(() => host.active(childID, signal));
        if (typeof active !== "boolean") reject("unavailable");
        if (active && !allowBusy) reject("busy");
        const inbox = await invoke(() => host.inbox(childID, signal));
        if (typeof inbox !== "boolean") reject("unavailable");
        if (inbox) reject("inbox");
        return active;
      }
      async function beforeDispatch(intent: Entry, prior: Entry | undefined) {
        const pause = intent.phase === "pause_pending";
        try {
          const busy = await boundary(intent.childID, pause,
            intent.phase === "resume_pending" ? intent.model : undefined);
          if (pause && !busy) reject("conflict");
        } catch (error) {
          // No host write has been attempted. save compares the full intent
          // and uses a fresh version (even identical bytes after rollback
          // invalidate old CAS tokens). A blocked begin had no prior row.
          check(signal);
          if (prior) await save(prior);
          else await save(undefined);
          throw error;
        }
      }
      function recordSwitch(intent: Entry) {
        const { attemptID: _, ...entry } = intent;
        return save(entry.pauseID ? { ...entry, phase: "switched" } :
          { ...entry, phase: "adopted", after: Date.now() });
      }
      async function message(r: Entry, send: boolean) {
        const pause = r.phase === "pause_pending";
        const messageID = (pause ? r.pauseID : r.resumeID)!;
        const input: HandoffMessage = {
          operationID, childID: r.childID, messageID, kind: pause ? "pause" : "resume",
        };
        dispatched = send;
        const receipt = await invoke(() => send ? host.synthetic(input, signal) : host.receipt(input, signal));
        if (receipt?.sessionID !== r.childID || receipt.messageID !== messageID) reject("uncertain");
        return save({ ...r, phase: pause ? "pause_queued" : "resume_queued" });
      }

      let r = snapshot.current;
      if (r && r.ownerID !== ownerID) reject("unauthorized");
      const target = request.action === "begin" ? request.childID : r?.childID;
      if (target && request.action !== "status") {
        try { release = acquireLegacy(target); } catch { reject("conflict"); }
      }
      if (request.action === "begin") {
        const { childID, model, pause = false } = request;
        if (r) {
          if (r.childID !== childID || r.pause !== pause || !sameModel(r.model, model)) reject("conflict");
          return result(r);
        }
        const busy = await boundary(childID, pause);
        if (snapshot.graph.records.some(other => !closed(other) && other.childID === childID)) reject("conflict");
        const base = { operationID, ownerID, childID, model, pause };
        if (!busy) return result(await save({ ...base, phase: "ready" }));
        const pending = await save({ ...base, phase: "pause_pending", pauseID: newID() });
        await beforeDispatch(pending, undefined);
        return result(await message(pending, true));
      }
      if (!r) reject("unauthorized");
      if (request.action === "status" || r.phase === "confirmed") return result(r);
      if (r.phase === "abandoned") {
        if (request.action === "abandon") return result(r);
        reject("closed");
      }
      const { childID, model } = r;
      // A matching model alone cannot prove a pending switch completed (it
      // may have been set already). No replay or release on negative probes.
      if (r.phase === "switch_pending") {
        const { attemptID } = r;
        if (request.action !== "confirm" || !attemptID) reject("uncertain");
        const port = host.correlatedSwitch;
        if (!port) reject("uncertain");
        await get(childID);
        const proof = switchReceipt.safeParse(await invoke(() => port.receipt({
          attemptID, operationID, childID, model: { ...model },
        }, signal)));
        if (!proof.success || proof.data.attemptID !== attemptID || proof.data.operationID !== operationID ||
            proof.data.childID !== childID || !sameModel(proof.data.model, model)) reject("uncertain");
        if (!sameModel((await get(childID)).model, model)) reject("uncertain");
        return result(await recordSwitch(r));
      }
      if (r.phase === "pause_pending" || r.phase === "resume_pending") {
        if (request.action !== "confirm") reject("uncertain");
        await get(childID);
        return result(await message(r, false));
      }
      if (request.action === "abandon") {
        if (r.phase === "resume_queued") reject("uncertain");
        return result(await save({ operationID, ownerID, childID, model, pause: r.pause, phase: "abandoned" }));
      }
      if (r.phase === "adopted" || r.phase === "resume_queued") {
        if (request.action !== "confirm") return result(r);
        await get(childID);
        const after = r.after!, messageID = r.resumeID;
        const proof = await invoke(() => host.execution({
          operationID, childID, model: { ...model }, after, messageID,
        }, signal));
        if (proof?.sessionID !== childID || proof.operationID !== operationID ||
            proof.messageID !== messageID || !sameModel(proof.model, model) ||
            !Number.isSafeInteger(proof.createdAt) || proof.createdAt <= after) return result(r);
        return result(await save({ ...r, phase: "confirmed" }));
      }
      if (request.action === "confirm") return result(r);
      if (request.action === "verify") {
        await boundary(childID, false, r.phase === "switched" ? model : undefined);
        return result(r.phase === "pause_queued" ? await save({ ...r, phase: "ready" }) : r);
      }

      if (request.action !== "commit") reject("invalid_input");
      if (r.phase !== "switched") {
        await boundary(childID);
        const port = host.correlatedSwitch;
        const attemptID = port !== undefined ? crypto.randomUUID() : undefined;
        const pending = await save({ ...r, phase: "switch_pending", attemptID });
        await beforeDispatch(pending, r);
        dispatched = true;
        await invoke(() => port !== undefined
          ? port.dispatch({ attemptID: attemptID!, operationID, childID, model: { ...model } }, signal)
          : host.switchModel(childID, { ...model }, signal));
        if (!sameModel((await get(childID)).model, model)) reject("uncertain");
        r = await recordSwitch(pending);
        if (!r.pauseID) return result(r);
        // Pin the version before probing for resume: another commit could
        // claim and undo an unsent resume, restoring identical switched bytes.
        await refresh();
      }
      await boundary(childID, false, model);
      const resume = await save({ ...r, phase: "resume_pending", resumeID: newID(), after: Date.now() });
      await beforeDispatch(resume, r);
      return result(await message(resume, true));
    } catch (error) {
      const reason = signal?.aborted ? "aborted" : dispatched ? "uncertain" :
        error instanceof Rejection ? error.reason : "unavailable";
      return { ok: false, reason };
    } finally { release?.(); }
  };
  return { run };
}
