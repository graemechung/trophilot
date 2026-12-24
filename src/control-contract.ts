import type { Plugin } from "@opencode/plugin";

export type Control =
  | { action: "status" | "preview" | "apply-once" }
  | { action: "auto"; enabled: boolean };

export interface DecisionRecord {
  at: number;
  result: "hold" | "selected" | "unchanged" | "applied" | "failed";
  reason: string;
  preset?: string;
}

export interface ControlResult {
  enabled: boolean;
  decision: DecisionRecord;
  recent: DecisionRecord[];
}

export interface Runtime {
  control(sessionID: string, request: Control, signal?: AbortSignal): Promise<ControlResult>;
  activity(sessionID: string): Promise<void>;
  dispose(): void;
}

export interface RuntimeOptions {
  now?: () => number;
  timeoutMs?: number;
  /** Register a single wakeup; return its cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

export type RuntimeContext = Pick<Plugin.Context, "session" | "rpc" | "storage">;
