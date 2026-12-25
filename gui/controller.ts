import type { Action, Block, Decision, Notice, PanelStateModel, Result, Status } from "./model";
import { consistent, proves, validate } from "./validate.ts";

interface Target { server: string; directory: string; sessionID: string }

// ServerInfo.key is opaque (contributed key or address), never a URL to
// resolve here. Pass accepted keys verbatim, never wildcard or userinfo.
function serverKey(key: string) {
  const address = key.replace(/^https?:\/\//i, "");
  return !address.includes("://") && !address.includes("//")
    && /^(?:[a-z0-9][a-z0-9._:-]*|\[[a-f0-9:.]+\](?::\d+)?)(?:\/[a-z0-9._~%/-]*)?$/i.test(address);
}

function identity(ctx: WindowContext, props: PanelProps): Target | undefined {
  try {
    if ((ctx.contract !== "1.22" && ctx.contract !== "1.23") || props.active !== true) return;
    const { App, Sessions, Server } = ctx.services;
    if (typeof Server.RpcAsync !== "function") return;
    const route = App.Route();
    if (route.kind !== "session") return;
    const { directory, sessionId: sessionID } = route;
    // Desktop 2.6.6 calls its own server "sidecar" on the route only.
    const server = route.server === "sidecar" ? "local" : route.server;
    if (!server || !directory || !sessionID || sessionID.length > 256
      || [server, directory, sessionID].some(s => typeof s !== "string" || s.trim() !== s || /[\x00-\x1f\x7f]/.test(s))
      || !serverKey(server) || /[\s*]/.test(sessionID)
      || props.sessionId !== sessionID || props.directory !== directory) return;
    const session = Sessions.Routed();
    if (session?.id === sessionID && session.serverId === server && session.directory === directory) {
      return { server, directory, sessionID };
    }
  } catch {
    // Optional services may also throw when a capability is unavailable.
  }
}

function same(a: Target, b?: Target) {
  return a.server === b?.server && a.directory === b.directory && a.sessionID === b.sessionID;
}

const timeout = 30;
const methods = { refresh: "status", preview: "preview", on: "auto", off: "auto", apply: "applyOnce" };
const gestures: Action[] = ["preview", "on", "off", "apply"];
const prefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let sequence = 0;

/**
 * Every gesture that is not offered, with the reason it is withheld. Reasons
 * come only from verified status: nothing is offered before a status is
 * verified, while a write is unconfirmed, while the policy is invalid, the
 * setting is changing or the session does not classify. A stale team
 * reading cannot authorize any write, including an Auto change.
 */
function reasons(status: Status | undefined, fence?: Notice | "no session"): Partial<Record<Action, Block>> {
  const blocked: Partial<Record<Action, Block>> = {};
  let common: Block | undefined = fence;
  if (!common) {
    if (!status) common = "unverified";
    else if (!status.policy) common = "invalid configuration";
    else if (status.decision.reason === "setting pending") common = "setting pending";
    else if (status.evidence.session === "invalid") common = "invalid session";
  }
  if (common) {
    for (const action of gestures) blocked[action] = common;
  } else if (status) {
    const { apply } = status.evidence;
    if (apply.eligible === false) {
      blocked.apply = apply.reason === "invalid" ? "invalid configuration" : apply.reason;
      if (status.policy?.version === 3 && apply.reason === "stale") blocked.on = blocked.off = "stale";
    }
  }
  return blocked;
}

/**
 * Whether a preview outcome contradicts the verified status it was previewed
 * from. A contradiction drops that status in the caller (the outcome is kept
 * and a refresh must re-verify); a merely stale or unavailable snapshot does
 * not by itself contradict an outcome that matches what it showed.
 */
function contradictsPreview(status: Status | undefined, d: Decision, enabled: boolean) {
  if (!status || !status.policy || enabled !== status.enabled) return true;
  const { evidence: ev, policy } = status;
  const block = ev.apply.eligible === false ? ev.apply.reason : undefined;
  const boundName = ev.slim.status === "bound" ? ev.slim.presetName : undefined;
  const maps = boundName != null && Object.values(policy.presets).some(group => group.slim === boundName);
  if (d.result === "hold") {
    switch (d.reason) {
      case "child unbound": return !(ev.session === "child" && ev.slim.status === "unbound");
      case "child bound": return !(ev.session === "child" && ev.slim.status === "bound" && !maps);
      case "quota unavailable":
      case "condition unknown":
      case "earlier unknown":
      case "observed":
      case "invalid time":
      case "no matching rule":
        return !(ev.target === null && ev.hold === d.reason && block === "no target");
      case "invalid session": return ev.session !== "invalid";
      default: return true;
    }
  }
  if (d.result === "failed") {
    if (d.reason === "evidence mismatch") return block !== "evidence mismatch";
    if (d.reason === "preset unavailable") return ev.slim.status !== "unavailable";
    return true;
  }
  if (!ev.target || d.preset !== ev.target.preset || d.reason !== ev.target.reason) return true;
  if (block === "unbound child" || block === "child bound" || block === "evidence mismatch" || block === "invalid") return true;
  const proven = boundName === ev.target.slim && !!ev.roles?.length && ev.roles.every(r => r.status === "match");
  return proven ? d.result !== "unchanged" : d.result !== "selected";
}

// Validated JSON only. Object field order is not part of the policy;
// array order (notably rule priority) is.
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const fields = Object.entries(a);
  return fields.length === Object.keys(b).length && fields.every(([k, v]) =>
    Object.prototype.hasOwnProperty.call(b, k) && equal(v, (b as Record<string, unknown>)[k]));
}

const noSession = (): PanelStateModel => ({ available: false, blocked: reasons(undefined, "no session") });

const detailed = (reply: Status | Result): reply is Status => "policy" in reply;

export function createController(ctx: WindowContext, invalidate: () => void) {
  let revision = 0;
  let target: Target | undefined;
  let state: PanelStateModel = noSession();
  // A reset revokes handlers, not a write already sent to the server.
  let writing = false;

  function reset() {
    revision++;
    target = undefined;
    state = noSession();
  }

  async function rpc(to: Target, action: "refresh"): Promise<Status>;
  async function rpc(to: Target, action: Action): Promise<Result>;
  async function rpc({ server, directory, sessionID }: Target, action: Action): Promise<Status | Result> {
    const requestID = `${prefix}-${++sequence}`;
    const auto = action === "on" || action === "off";
    // The only inputs the methods accept: scope, correlation and the setting.
    const input = { sessionID, requestID, ...(auto ? { enabled: action === "on" } : {}) };
    const write = auto || action === "apply";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error()), timeout * 1000);
      });
      const result = ctx.services.Server.RpcAsync<unknown>("trophilot.v1", methods[action], input,
        { server, directory, timeout });
      if (write) writing = true;
      const response = await Promise.race([result.finally(() => { if (write) writing = false; }), deadline]);
      return validate(response, action, sessionID, requestID);
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(props: PanelProps, to: Target, action: Action) {
    const token = ++revision;
    function current() {
      if (token !== revision) return false;
      if (same(to, identity(ctx, props))) return true;
      reset();
      return false;
    }
    const read = action === "refresh";
    const write = !read && action !== "preview";
    // A write sent earlier may still land; nothing is offered over it.
    const racing = writing;
    const before = state;
    target = to;
    state = { available: true, pending: action, status: before.status, blocked: reasons(before.status, before.notice) };
    const request: Promise<Status | Result> = rpc(to, action);
    invalidate();
    let status: Status | undefined;
    let failure: Decision | undefined;
    try {
      const result = await request;
      if (!current()) return;
      const d = result.decision;
      if (read) {
        if (!detailed(result)) throw Error();
        status = result;
      } else {
        const policy = before.status?.policy;
        if (!policy || result.recent.some(item => !consistent(item, policy))) throw Error();
        failure = d.result === "hold" || d.result === "failed" ? d : undefined;
        if (failure && !consistent(d, policy)) {
          failure = undefined;
          throw Error();
        }
        status = write ? undefined : before.status;
        if (write) {
          // A write is confirmed only by a fresh status that agrees with the reply.
          const fresh = await rpc(to, "refresh");
          if (!current()) return;
          status = fresh;
          // A pending or stale fresh status raced a concurrent write and may
          // still show the obsolete setting; it confirms nothing, for any write.
          const stale = fresh.evidence.apply.eligible === false && fresh.evidence.apply.reason === "stale";
          if (!fresh.policy || !equal(policy, fresh.policy) || fresh.evidence.session !== before.status?.evidence.session
            || fresh.decision.reason === "setting pending" || stale || failure || fresh.enabled !== result.enabled) throw Error();
          // Team writes are remembered first in the immediate reply and
          // must still be current in the independent same-session readback.
          if (policy.version === 3 && (!equal(result.recent[0], d) || !equal(fresh.recent[0], d))) throw Error();
          if (action === "apply") {
            if (result.enabled !== before.status?.enabled || (d.result !== "applied" && d.result !== "unchanged")
              || !d.preset || !consistent(d, fresh.policy)
              || fresh.evidence.target?.reason !== d.reason || !proves(fresh, d.preset)
              || !equal(fresh.recent[0], d)) throw Error();
          }
        } else if (!consistent(d, status?.policy ?? null)) throw Error();
        else if (contradictsPreview(before.status, d, result.enabled)) {
          // Preserve the outcome, drop the contradicted status in the catch
          // below: nothing is offered until a refresh re-verifies. No extra RPC.
          failure = d;
          throw Error();
        }
      }
      state = { available: true, blocked: reasons(status, racing ? "unconfirmed" : undefined), status,
        outcome: read ? undefined : d, uncertain: racing || undefined };
    } catch {
      if (!current()) return;
      const notice: Notice = write || racing ? "unconfirmed" : "unverified";
      state = { available: true, blocked: reasons(status, notice), status: write ? status : undefined, outcome: failure,
        uncertain: write || racing || undefined, notice };
    }
    invalidate();
  }

  function snapshot(props: PanelProps) {
    const to = identity(ctx, props);
    if (target && (!to || !same(target, to))) reset();
    const token = revision;
    const view: PanelStateModel = target ? state : { available: !!to, blocked: reasons(undefined, to ? undefined : "no session") };
    return {
      state: view,
      act(action: Action) {
        if (!to || token !== revision || !view.available || view.pending || typeof action !== "string"
          || !Object.prototype.hasOwnProperty.call(methods, action)
          || (action !== "refresh" && (view.blocked[action] !== undefined || writing))) return;
        if (!same(to, identity(ctx, props))) {
          reset();
          return;
        }
        void run(props, to, action);
      },
    };
  }

  function focus(props: PanelProps) {
    snapshot(props).act("refresh");
  }

  return { focus, reset, snapshot };
}
