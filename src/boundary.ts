import type { Plugin } from "@opencode/plugin";
import type { createActivity } from "./activity";
import { readSession, switchModelExplicit } from "./host";
import { ReadFailure } from "./catalog";
import { ModelRef, type Activity } from "./phase6-contract";

export interface Observation {
  activity: Activity; generation?: string; pending?: number; tools: number;
  token?: string; toolEpoch?: number; model: ModelRef | null; fresh?: boolean;
}
export interface BoundaryPort {
  observe(id: string, signal: AbortSignal): Promise<Observation>;
  switchAtBoundary(id: string, model: ModelRef, signal: AbortSignal): Promise<void>;
  continue(id: string, compression: boolean, signal: AbortSignal): Promise<void>;
}
export function same(a: ModelRef | null, b: ModelRef | null) {
  return a?.providerID === b?.providerID && a?.id === b?.id && a?.variant === b?.variant;
}
export function checkBoundary(s: Observation, initial?: Observation, fresh = false) {
  if (initial && initial.generation !== s.generation) throw new ReadFailure("EXECUTION_CHANGED");
  if (initial && !same(initial.model, s.model)) throw new ReadFailure("MODEL_CHANGED");
  if (s.tools < 0) throw new ReadFailure("TOOL_UNTRACKED");
  if (s.tools > 1) throw new ReadFailure("MULTIPLE_TOOLS");
  if (initial && initial.toolEpoch !== s.toolEpoch) throw new ReadFailure("TOOL_UNTRACKED");
  if (s.pending) throw new ReadFailure("INPUT_PENDING");
  if (fresh && s.fresh && !s.tools && s.activity === "unknown") return;
  if (s.activity !== "idle" && s.activity !== "busy") throw new ReadFailure("ACTIVITY_UNKNOWN");
  if (initial && initial.activity !== s.activity) throw new ReadFailure("EXECUTION_CHANGED");
  if (s.activity === "busy" && (!s.generation || s.pending !== 0)) throw new ReadFailure("INBOX_UNKNOWN");
  if (s.tools && (initial || s.activity !== "busy" || !s.token)) throw new ReadFailure("TOOL_UNTRACKED");
}
export function cooperativeBoundary(ctx: Plugin.Context, index: ReturnType<typeof createActivity>): BoundaryPort {
  return {
    async observe(id, signal) {
      const result = await readSession(ctx.session, id, { signal });
      if (!result.ok || result.session.time.archived !== undefined) throw new ReadFailure("SESSION_UNAVAILABLE");
      if (index.disconnected()) throw new ReadFailure("INBOX_UNKNOWN");
      return { ...index.evidence(id), activity: index.read(id), model: ModelRef.safeParse(result.session.model).data ?? null };
    },
    async switchAtBoundary(sessionID, model, signal) {
      const result = await switchModelExplicit(ctx.session, { sessionID, model, signal });
      if (!result.ok) throw new ReadFailure("READBACK_MISMATCH");
    },
    async continue(sessionID, compression, signal) {
      await ctx.session.prompt({ sessionID, delivery: "steer", text: compression
        ? "Briefly summarize progress and remaining work, then continue the current task."
        : "Continue the current task." }, { signal });
    },
  };
}
