import type { Plugin } from "@opencode/plugin";
import { ID, type Activity } from "./phase6-contract";

const types = [
  "session.status", "session.idle", "session.execution.started", "session.execution.succeeded",
  "session.execution.failed", "session.execution.interrupted", "session.tool.called",
  "session.tool.success", "session.tool.failed", "session.model.selected",
  "session.inbox.cancelled", "session.inbox.delivered", "session.inbox.delivery.changed", "session.inbox.enqueued",
  "session.step.started", "session.created", "session.agent.selected",
] as const;

type Evidence = { status: Activity; tools: Set<string>; inbox: Set<string>; inboxKnown?: boolean; generation?: string;
  launchAgent?: string; stepAgent?: string; toolAgent?: string; toolConflict?: boolean; toolEpoch?: number;
  agent?: string; fresh?: boolean; overflow: boolean; created?: number; seq?: number };
type Call = { sessionID: string; messageID: string; id: string; agent?: string };

export function createActivity(notify?: (id: string, trigger: "created" | "idle" | "step" | "prompt", messageID?: string, model?: unknown) => void) {
  const entries = new Map<string, Evidence>();
  const lifetime = new AbortController();
  let disconnected = false;
  function update(id: string) {
    if (lifetime.signal.aborted || disconnected || !ID.safeParse(id).success) return;
    const state: Evidence = entries.get(id) ?? { status: "unknown", tools: new Set(), inbox: new Set(), overflow: false };
    entries.delete(id);
    entries.set(id, state);
    if (entries.size > 512) entries.delete(entries.keys().next().value!);
    return state;
  }
  function observe(id: string, status: Activity) {
    const state = update(id);
    if (!state) return;
    state.status = status === "idle" && state.tools.size ? "unknown" : status;
  }
  function tool({ sessionID, messageID, id, agent }: Call, started: boolean) {
    const state = update(sessionID);
    if (!state) return;
    if (!ID.safeParse(messageID).success || !ID.safeParse(id).success) {
      state.overflow = true;
      return;
    }
    const key = `${messageID}\0${id}`;
    if (!started) {
      state.tools.delete(key);
      return;
    }
    // Hook agent identifies the executing session, not a future child.
    // Never inspect input to infer a delegation target.
    if (agent !== undefined) {
      if (!ID.safeParse(agent).success || (state.toolAgent && agent !== state.toolAgent)) state.toolConflict = true;
      else state.toolAgent = agent;
    }
    if (!state.tools.has(key)) state.toolEpoch = (state.toolEpoch ?? 0) + 1;
    if (state.tools.size >= 64) state.overflow = true;
    else state.tools.add(key);
    if (state.status !== "retry") state.status = "busy";
  }
  function subscribe(event: Plugin.Context["event"]) {
    const stream = event.subscribe({ types, signal: lifetime.signal });
    disconnected = false;
    void (async () => {
      try {
        for await (const event of stream) {
          if (lifetime.signal.aborted) break;
          const { type, data, created } = event;
          const state = update(data.sessionID);
          if (!state) continue;
          const seq = "durable" in event ? event.durable?.seq : undefined;
          if (!Number.isFinite(created)) { state.status = "unknown"; continue; }
          if (state.created !== undefined && created < state.created) continue;
          if (seq !== undefined && (!Number.isSafeInteger(seq) || (state.seq !== undefined && seq <= state.seq))) continue;
          // A non-durable idle at a tied timestamp cannot prove that a
          // busy/retry event has already finished.
          const idle = type === "session.idle" || (type === "session.status" && data.status.type === "idle");
          if (idle && created === state.created && state.status !== "idle") continue;
          state.created = created;
          if (seq !== undefined) state.seq = seq;
          if (type === "session.created") {
            state.fresh = true;
            state.launchAgent = ID.safeParse(data.agent).data;
            notify?.(data.sessionID, "created");
          }
          else if (type === "session.agent.selected") state.agent = ID.safeParse(data.agent).data;
          else if (type === "session.step.started") {
            state.fresh = false;
            state.stepAgent = ID.safeParse(data.agent).data;
            if (!state.stepAgent) state.toolConflict = true;
            state.status = "busy";
            notify?.(data.sessionID, "step", data.assistantMessageID, data.model);
          }
          else if (type === "session.inbox.enqueued" || type === "session.inbox.delivery.changed") {
            if (state.inbox.size >= 128 || !ID.safeParse(data.inboxID).success) state.overflow = true;
            else state.inbox.add(data.inboxID);
            state.status = "unknown";
          }
          else if (type === "session.inbox.cancelled" || type === "session.inbox.delivered") {
            state.inbox.delete(data.inboxID);
            state.status = "unknown";
          }
          else if (type === "session.status") observe(data.sessionID, data.status.type);
          else if (type === "session.idle") observe(data.sessionID, "idle");
          else if (type === "session.execution.started") {
            state.generation = event.id;
            state.inboxKnown = true;
            state.fresh = false;
            observe(data.sessionID, "busy");
            notify?.(data.sessionID, "prompt");
          }
          else if (type === "session.tool.called" || type === "session.tool.success" || type === "session.tool.failed")
            tool({ sessionID: data.sessionID, messageID: data.assistantMessageID, id: data.id }, type === "session.tool.called");
          else if (type === "session.model.selected") continue;
          else {
            state.generation = undefined;
            if (state.status !== "retry") observe(data.sessionID, "unknown");
          }
          if (idle && state.status === "idle") notify?.(data.sessionID, "idle");
        }
      } catch {
        // Never surface transport errors. Loss of the stream invalidates evidence.
      } finally {
        disconnected = true;
        entries.clear();
      }
    })();
  }
  return {
    observe, tool, subscribe, disconnected: () => disconnected,
    evidence(id: string) {
      const s = entries.get(id);
      return { generation: s?.generation, pending: s && (s.inbox.size || (s.inboxKnown && !s.overflow)) ? s.inbox.size : undefined,
        stepAgent: s?.stepAgent,
        tools: s?.overflow ? -1 : s?.tools.size ?? 0, token: s?.tools.values().next().value,
        toolEpoch: s?.toolEpoch ?? 0, agent: s?.agent, launchAgent: s?.launchAgent,
        toolAgent: s?.toolAgent, toolConflict: s?.toolConflict, fresh: s?.fresh === true };
    },
    provisionalIdle(id: string) {
      // experimental.idle runs *before* the idle decision. Another input
      // may continue the execution, so wait for fresh status/idle evidence.
      const state = entries.get(id);
      if (state?.status === "idle") state.status = "unknown";
    },
    read(id: string): Activity {
      const state = entries.get(id);
      if (!state || state.overflow) return "unknown";
      if (state.status === "retry") return "retry";
      return state.tools.size ? "busy" : state.status;
    },
    dispose() { lifetime.abort(); entries.clear(); },
  };
}
