import type { Plugin } from "@opencode/plugin";
import { ID, type Activity } from "./phase6-contract";

const types = [
  "session.status", "session.idle", "session.execution.started", "session.execution.succeeded",
  "session.execution.failed", "session.execution.interrupted", "session.tool.called",
  "session.tool.success", "session.tool.failed", "session.model.selected",
  "session.inbox.cancelled", "session.inbox.delivered", "session.inbox.delivery.changed",
] as const;

type Evidence = { status: Activity; tools: Set<string>; overflow: boolean; created?: number; seq?: number };
type Call = { sessionID: string; messageID: string; id: string };

export function createActivity() {
  const entries = new Map<string, Evidence>();
  const lifetime = new AbortController();
  let disconnected = false;
  function update(id: string) {
    if (lifetime.signal.aborted || disconnected || !ID.safeParse(id).success) return;
    const state: Evidence = entries.get(id) ?? { status: "unknown", tools: new Set(), overflow: false };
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
  function tool({ sessionID, messageID, id }: Call, started: boolean) {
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
          if (type === "session.status") observe(data.sessionID, data.status.type);
          else if (type === "session.idle") observe(data.sessionID, "idle");
          else if (type === "session.execution.started") observe(data.sessionID, "busy");
          else if (entries.get(data.sessionID)?.status !== "retry") {
            // A completion, inbox change or model selection is not proof of idle.
            observe(data.sessionID, type.startsWith("session.tool.") ? "busy" : "unknown");
          }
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
    observe, tool, subscribe,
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
