import { Plugin } from "@opencode/plugin";
import { configRoot, loadPresetConfig } from "./config-file";
import { setupControls } from "./controls";
import {
  readSession,
  type HostFailureReason,
  type SessionInfo,
  type SessionReader,
} from "./host";
import {
  readDcpSnapshot,
  readDcpStatus,
  type DcpFailureReason,
  type ReadDcpSnapshotResult,
  type ReadDcpStatusResult,
} from "./dcp";
import {
  readQuotaSnapshot,
  type QuotaFailureReason,
  type ReadQuotaSnapshotRequest,
  type ReadQuotaSnapshotResult,
} from "./quota";
import {
  readSlimPreset,
  type ReadSlimPresetResult,
  type SlimFailureReason,
} from "./slim";

export { trophilotRpc } from "./controls";
export type { Phase6RpcMethods, Reply, Revisions, PanelSnapshot, Summary, Capabilities } from "./phase6-contract";
// `statusEvidenceSchema` is the wire contract of a correlated status reply.
// It is for trusted host clients; the model-facing tool never receives it.
export { statusEvidenceSchema } from "./control-contract";
export type {
  ApplyEligibility,
  Control,
  ControlResult,
  DecisionRecord,
  PolicyHold,
  PolicyTarget,
  RoleEvidence,
  SessionKind,
  SlimBinding,
  StatusEvidence,
} from "./control-contract";

/** Only the backend supplies filesystem roots; never accept paths via RPC. */
export const plugin = Plugin.define({
  id: "trophilot",
  setup: (ctx) => setupControls(ctx, loadPresetConfig, { config: { root: configRoot() } }),
});

export default plugin;

/**
 * Narrow context for `readBackendState`: only the session reader and the
 * host RPC client. The adapters keep their own narrow
 * `Pick<Plugin.Context, "rpc">` context types; this context satisfies each
 * of them without widening to a full plugin context.
 */
export interface ReadBackendStateContext {
  readonly session: SessionReader;
  readonly rpc: Plugin.Context["rpc"];
}

/**
 * Quota options a caller may explicitly request. `sessionID` and `signal`
 * are intentionally excluded: the unified top-level values always win, in
 * the type system and again at runtime for callers that bypass the types.
 */
export type ReadBackendStateQuotaRequest = Omit<
  ReadQuotaSnapshotRequest,
  "sessionID" | "signal"
>;

export interface ReadBackendStateRequest {
  readonly sessionID: string;
  readonly signal?: AbortSignal;
  /**
   * Quota is read only when this object is explicitly passed (an empty
   * object counts as a request). Absent or `undefined` means not requested.
   */
  readonly quota?: ReadBackendStateQuotaRequest;
}

export type BackendStateSlim = Extract<ReadSlimPresetResult, { ok: true }> | {
  readonly ok: false;
  readonly reason: SlimFailureReason;
};

export type BackendStateDcpStatus =
  | Extract<ReadDcpStatusResult, { ok: true }>
  | { readonly ok: false; readonly reason: DcpFailureReason };

export type BackendStateDcpSnapshot =
  | Extract<ReadDcpSnapshotResult, { ok: true }>
  | { readonly ok: false; readonly reason: DcpFailureReason };

/**
 * Quota state: `{ requested: false }` when the caller did not explicitly
 * pass a quota object, the adapter's successful result when it was
 * requested and succeeded, or a concise `{ ok: false, reason }` failure.
 */
export type BackendStateQuota =
  | { readonly requested: false }
  | Extract<ReadQuotaSnapshotResult, { ok: true }>
  | { readonly ok: false; readonly reason: QuotaFailureReason };

export interface ReadBackendStateSuccess {
  readonly ok: true;
  readonly session: SessionInfo;
  readonly slim: BackendStateSlim;
  readonly dcp: {
    readonly status: BackendStateDcpStatus;
    readonly snapshot: BackendStateDcpSnapshot;
  };
  readonly quota: BackendStateQuota;
}

/** Session-stage failure reasons, as returned by `readSession`. */
export type ReadBackendStateFailureReason = HostFailureReason;

/**
 * A session-stage failure carries only `ok` and `reason`: no error session,
 * preset, snapshot, message or raw cause is passed through.
 */
export interface ReadBackendStateFailure {
  readonly ok: false;
  readonly reason: ReadBackendStateFailureReason;
}

export type ReadBackendStateResult =
  | ReadBackendStateSuccess
  | ReadBackendStateFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortSignalLike(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { readonly aborted?: unknown }).aborted === "boolean"
  );
}

/**
 * Explicit, read-only composition of the backend reads for one session.
 *
 * The session is verified first via `readSession`; if that fails, or if the
 * signal was aborted while the session read was in flight, this returns a
 * concise `{ ok: false, reason }` and sends no plugin RPC at all. Only then
 * are Slim, DCP (`status` and `snapshot` separately) and — only when the
 * caller explicitly passed a `quota` object — Quota read in parallel for
 * the same verified session, reusing each adapter's validation, cancelling
 * and failure reasons. The result is that composition of independent
 * reads, not an atomic snapshot: a component failure is reported next to
 * the other components as a concise `{ ok: false, reason }`, without its
 * message, cause, preset or snapshot. Nothing is cached, scored, shared
 * across sessions, or written. A quota request may start the peer's own
 * provider background polling; this function neither requests nor cancels
 * it, and the quota `sourceScope` is checked by echo only.
 */
export async function readBackendState(
  ctx: ReadBackendStateContext,
  request: ReadBackendStateRequest,
): Promise<ReadBackendStateResult> {
  // Runtime envelope checks for callers that bypass the types. A malformed
  // envelope fails before any session or RPC call; the sessionID itself is
  // left to `readSession`'s own validation below.
  const rawRequest: unknown = request;
  if (!isRecord(rawRequest)) {
    return { ok: false, reason: "invalid_input" };
  }
  let sessionID: unknown;
  let signal: unknown;
  let quota: unknown;
  try {
    ({ sessionID, signal, quota } = rawRequest);
  } catch {
    return { ok: false, reason: "invalid_input" };
  }
  const abortSignal = signal as AbortSignal | undefined;
  try {
    if (signal !== undefined && !isAbortSignalLike(signal)) {
      return { ok: false, reason: "invalid_input" };
    }
  } catch {
    return { ok: false, reason: "invalid_input" };
  }
  const quotaRequested = quota !== undefined;
  if (quotaRequested && !isRecord(quota)) {
    return { ok: false, reason: "invalid_input" };
  }

  let sessionResult;
  try {
    sessionResult = await readSession(
      ctx?.session as SessionReader,
      sessionID as string,
      { signal: abortSignal },
    );
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!sessionResult.ok) {
    return { ok: false, reason: sessionResult.reason };
  }
  // The host may have ignored the signal and still returned the session;
  // a cancellation that landed during the read must send no RPC.
  if (abortSignal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  const verifiedSessionID = sessionResult.session.id;

  const loadSlim = async (): Promise<BackendStateSlim> => {
    try {
      const result = await readSlimPreset(ctx, {
        sessionID: verifiedSessionID,
        signal: abortSignal,
      });
      return result.ok
        ? { ok: true, state: result.state }
        : { ok: false, reason: result.reason };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };

  const loadDcpStatus = async (): Promise<BackendStateDcpStatus> => {
    try {
      const result = await readDcpStatus(ctx, { signal: abortSignal });
      return result.ok
        ? { ok: true, status: result.status }
        : { ok: false, reason: result.reason };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };

  const loadDcpSnapshot = async (): Promise<BackendStateDcpSnapshot> => {
    try {
      const result = await readDcpSnapshot(ctx, {
        sessionID: verifiedSessionID,
        signal: abortSignal,
      });
      return result.ok
        ? { ok: true, sessionID: result.sessionID, snapshot: result.snapshot }
        : { ok: false, reason: result.reason };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };

  const loadQuota = async (): Promise<BackendStateQuota> => {
    if (!quotaRequested) return { requested: false };
    try {
      // Strip any caller-supplied sessionID/signal so the unified
      // top-level session and signal always win at runtime too.
      const { sessionID: _ignoredSessionID, signal: _ignoredSignal, ...options } =
        quota as Record<string, unknown>;
      const result = await readQuotaSnapshot(
        ctx,
        {
          ...options,
          sessionID: verifiedSessionID,
          signal: abortSignal,
        } as unknown as ReadQuotaSnapshotRequest,
      );
      return result.ok
        ? result
        : { ok: false, reason: result.reason };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };

  const [slim, dcpStatus, dcpSnapshot, quotaState] = await Promise.all([
    loadSlim(),
    loadDcpStatus(),
    loadDcpSnapshot(),
    loadQuota(),
  ]);

  return {
    ok: true,
    session: sessionResult.session,
    slim,
    dcp: { status: dcpStatus, snapshot: dcpSnapshot },
    quota: quotaState,
  };
}
