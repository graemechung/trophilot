import type {
  Action, ApplyBlock, Decision, Policy, Preset, PresetName, QuotaCondition, Result, RoleEvidence, Status,
  StatusEvidence, Team, TimeWindow,
} from "./model";

// Rune receives JSON, not a typed RPC client. Keep the accepted wire format
// closed: no host errors, extra fields, or free-form reasons reach panel state,
// and a status counts only when its policy, decision and evidence agree.

const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain object holding every required key, and no key beyond those named. */
function shape(value: unknown, keys: string, optional = ""): value is Record<string, unknown> {
  if (!object(value)) return false;
  const allowed = keys.split(" ");
  const maybe = optional.split(" ");
  return Object.keys(value).every(key => allowed.includes(key))
    && allowed.every(key => maybe.includes(key) || own(value, key));
}

const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

function one<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return (allowed as readonly string[]).includes(value as string);
}

// Wire identifiers as the backend bounds them: safe to show as text.
const wire = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
// A policy identifier also never names a prototype member.
const key = (value: unknown): value is string =>
  wire(value) && !own(Object.prototype, value) && value !== "prototype";
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** `provider/model` as evidence may show it. */
const model = (value: unknown): value is string =>
  typeof value === "string" && REFERENCE.test(value);
/** `provider/model` as a policy may require it. */
const ref = (value: unknown): value is string => {
  if (!model(value)) return false;
  const [provider, id] = value.split("/");
  return key(provider) && key(id);
};

const ZONE = /^[A-Za-z][A-Za-z0-9_+/-]{0,127}$/;

function timeWindow(t: unknown): t is TimeWindow {
  return shape(t, "timeZone days start end", "days") && typeof t.timeZone === "string" && ZONE.test(t.timeZone)
    && integer(t.start, 0, 1439) && integer(t.end, 0, 1440) && t.start !== t.end
    && (t.days === undefined || (Array.isArray(t.days) && integer(t.days.length, 1, 7)
      && t.days.every(day => integer(day, 1, 7)) && new Set(t.days).size === t.days.length));
}

function quota(q: unknown): q is QuotaCondition {
  return shape(q, "providerId rowId minPercentRemaining") && key(q.providerId) && key(q.rowId)
    && q.rowId.startsWith(`${q.providerId}.`) && q.rowId.length > q.providerId.length + 1
    && integer(q.minPercentRemaining, 0, 100);
}

function team(value: unknown): value is Team {
  if (!object(value)) return false;
  const names = Object.keys(value);
  for (const role of names) {
    const need = value[role];
    if (!key(role) || !shape(need, "model variant") || !ref(need.model) || !key(need.variant)) return false;
  }
  return names.includes("deep") && names.length <= 16;
}

function preset(value: unknown): value is Preset {
  return shape(value, "slim roles") && key(value.slim) && team(value.roles);
}

// A rule's zone is proven by Intl itself, and only by an Intl that refuses a
// zone no engine knows. Anything else leaves time rules unverified, closed.
const control = "Trophilot/None";
function accepts(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Policy version 2 exactly as the backend publishes it; version 1 is rejected. */
function policy(p: unknown): p is Policy {
  if (!shape(p, "version auto presets maxAgeMs rules fallback") || p.version !== 2 || typeof p.auto !== "boolean"
    || !integer(p.maxAgeMs, 1, 86_400_000) || p.fallback !== "default"
    || !shape(p.presets, "default gpt-led", "gpt-led") || !Array.isArray(p.rules) || p.rules.length > 64) return false;
  const base = p.presets.default;
  const led = p.presets["gpt-led"];
  if (!preset(base) || base.roles.deep.model !== "zhipuai-coding-plan/glm-5.4" || base.roles.deep.variant !== "max") {
    return false;
  }
  if (led !== undefined) {
    if (!preset(led) || led.slim === base.slim) return false;
    const id = led.roles.deep.model.slice(led.roles.deep.model.indexOf("/") + 1);
    if (!/^gpt-[A-Za-z0-9]/.test(id)) return false;
  }
  const zones: string[] = [];
  for (const item of p.rules) {
    if (!shape(item, "preset time quota", "time quota")) return false;
    const { preset: name, time, quota: condition } = item;
    if (!one(name, presets) || (time === undefined && condition === undefined)) return false;
    // GPT is never reached without a rule, and a rule needs a defined preset.
    if (name === "gpt-led" && led === undefined) return false;
    if (time !== undefined && !timeWindow(time)) return false;
    if (condition !== undefined && !quota(condition)) return false;
    // Each distinct zone is proven once per status.
    if (time !== undefined && !zones.includes(time.timeZone)) zones.push(time.timeZone);
  }
  return !zones.length || (!accepts(control) && zones.every(accepts));
}

const presets = ["default", "gpt-led"] as const;
const holds = [
  "cancelled", "invalid configuration", "invalid timeout", "invalid session", "invalid control", "invalid setting",
  "session limit", "disable queued", "setting busy", "evaluation busy", "setting pending", "auto enabled",
  "auto disabled", "quota unavailable", "decision expired", "invalid time", "no matching rule", "child unbound",
  "child bound",
] as const;
const failures = [
  "session unavailable", "preset unavailable", "apply unconfirmed", "apply timeout", "apply interrupted",
  "readback mismatch", "decision expired", "timeout", "operation unavailable", "evidence mismatch",
] as const;
const reasons = ["rule matched", "fallback"] as const;

function decision(d: unknown): d is Decision {
  if (!shape(d, "at result reason preset", "preset") || !integer(d.at, 0, 8_640_000_000_000_000)
    || typeof d.reason !== "string") return false;
  if (d.result === "hold") return !own(d, "preset") && one(d.reason, holds);
  if (d.result === "failed") return !own(d, "preset") && one(d.reason, failures);
  // Only the auto setting is recorded without a preset.
  if (!own(d, "preset")) {
    return d.result === "unchanged" && one(d.reason, ["auto enabled", "auto disabled"] as const);
  }
  return (d.result === "selected" || d.result === "unchanged" || d.result === "applied")
    && one(d.preset, presets) && one(d.reason, reasons);
}

/** A preset decision is one this policy defines, reached the way its reason claims. */
export function consistent(d: Decision, config: Policy | null): boolean {
  const name = d.preset;
  if (!name) return true;
  if (!config?.presets[name]) return false;
  return d.reason === "fallback" ? name === "default" : config.rules.some(rule => rule.preset === name);
}

/**
 * Whether a verified status proves `name` for this session's future children:
 * apply is eligible, policy targets it now, the binding is its mapped name and
 * every one of its critical roles matches exactly. The native model, the
 * target, the binding and the roles are separate facts; only all of them
 * together prove anything.
 */
export function proves(status: Status, name: PresetName): boolean {
  const mapped = status.policy?.presets[name];
  const { apply, target, slim, roles } = status.evidence;
  return !!mapped && apply.eligible === true && target?.preset === name && slim.status === "bound"
    && slim.presetName === mapped.slim && !!roles?.length && roles.every(role => role.status === "match");
}

const sessions = ["root", "child", "invalid"] as const;
const policyHolds = ["quota unavailable", "invalid time", "no matching rule", "invalid configuration"] as const;
// The holds a decided policy produces; anything else is an invalid configuration.
const reached = ["quota unavailable", "invalid time", "no matching rule"] as const;
const statuses = ["match", "mismatch", "missing"] as const;
const blocks = [
  "invalid", "unbound child", "child bound", "evidence mismatch", "no target", "stale", "unavailable",
] as const;

function role(r: unknown): r is RoleEvidence {
  return shape(r, "role status expected observed") && wire(r.role)
    && shape(r.expected, "model variant") && model(r.expected.model) && wire(r.expected.variant)
    && shape(r.observed, "model variant") && (r.observed.model === null || model(r.observed.model))
    && (r.observed.variant === null || wire(r.observed.variant)) && one(r.status, statuses);
}

/**
 * Structural bounds, then the agreements the backend guarantees: a report
 * without a policy is withheld whole; a pending setting or an invalid session
 * reports nothing else; target and hold are exclusive; roles exist exactly for
 * a binding with a target and are that target's team; and each reason apply is
 * blocked follows from the facts the same report shows.
 */
function report(e: unknown, config: Policy | null, pending: boolean): e is StatusEvidence {
  if (!shape(e, "session model slim roles target hold apply")) return false;
  const { session, model: native, slim, roles, target, hold } = e;
  if ((session !== null && !one(session, sessions)) || (hold !== null && !one(hold, policyHolds))) return false;
  if (native !== null && !(shape(native, "providerID id variant", "variant") && wire(native.providerID) && wire(native.id)
    && (native.variant === undefined || wire(native.variant)))) return false;
  if (!shape(slim, "status presetName", "presetName")) return false;
  let bound: string | null | undefined;
  if (slim.status === "bound") {
    if (!own(slim, "presetName") || (slim.presetName !== null && !wire(slim.presetName))) return false;
    bound = slim.presetName;
  } else if ((slim.status === "unbound" || slim.status === "unavailable") && !own(slim, "presetName")) {
    bound = undefined;
  } else return false;
  if (roles !== null && !(Array.isArray(roles) && roles.length <= 16 && roles.every(role))) return false;
  if (target !== null && !(shape(target, "preset reason slim") && one(target.preset, presets)
    && one(target.reason, reasons) && wire(target.slim))) return false;
  const apply = e.apply;
  if (!shape(apply, "eligible reason", "reason")) return false;
  let block: ApplyBlock | undefined;
  if (apply.eligible === true) {
    if (own(apply, "reason")) return false;
  } else if (apply.eligible === false && one(apply.reason, blocks)) block = apply.reason;
  else return false;

  if (config === null) {
    return session === null && native === null && slim.status === "unavailable" && roles === null && target === null
      && hold === "invalid configuration" && block === "invalid";
  }
  if (pending) {
    return session !== null && slim.status === "unavailable" && roles === null && target === null && hold === null
      && block === "stale";
  }
  if (session === "invalid") {
    return native === null && slim.status === "unavailable" && roles === null && target === null && hold === null
      && block === "invalid";
  }
  // A decided status is only produced after the session is read.
  if (session !== "root" && session !== "child") return false;
  const child = session === "child";
  const maps = bound !== undefined && bound !== null
    && (config.presets.default.slim === bound || config.presets["gpt-led"]?.slim === bound);
  if (target === null) {
    if (roles !== null || !one(hold, reached)) return false;
    // A child is judged on its own binding first, whatever policy holds.
    if (child && slim.status === "unbound") return block === "unbound child";
    if (child && bound !== undefined && !maps) return block === "child bound";
    if (child && maps) return block === "no target" || block === "evidence mismatch";
    return block === "no target";
  }
  if (hold !== null || !one(target.preset, presets) || !one(target.reason, reasons)) return false;
  const group = target.preset === "default" ? config.presets.default : config.presets["gpt-led"];
  if (!group || group.slim !== target.slim) return false;
  if (target.reason === "fallback" ? target.preset !== "default"
    : !config.rules.some(rule => rule.preset === target.preset)) return false;
  if (bound === undefined) {
    if (roles !== null) return false;
    if (slim.status === "unavailable") return block === "stale" || block === "unavailable";
    return child ? block === "unbound child" : block === undefined || block === "stale";
  }
  if (roles === null || roles.length !== Object.keys(group.roles).length
    || new Set(roles.map(item => item.role)).size !== roles.length) return false;
  for (const item of roles) {
    if (!own(group.roles, item.role)) return false;
    const need = group.roles[item.role];
    if (item.expected.model !== need.model || item.expected.variant !== need.variant) return false;
    const same = item.observed.model === need.model && item.observed.variant === need.variant;
    if (item.status === "match" ? !same
      : item.status === "missing" ? item.observed.model !== null || item.observed.variant !== null : same) return false;
  }
  const exact = roles.every(item => item.status === "match");
  const on = bound === group.slim;
  if (child && !maps) return block === "child bound";
  // The target's mapped name without every critical role proves nothing.
  if (on && !exact) return block === "evidence mismatch";
  // A child on another mapped name is judged on roles this report cannot show.
  if (child && !on) {
    if (block === undefined && maps) {
      // Eligible on another mapped name: every role shown for both teams
      // (deep always, since every team names it) must match the bound preset
      // exactly, or the claim is refused. Roles only the bound team names are
      // not shown here; the server's eligibility proof is retained for those.
      const boundGroup = bound === config.presets.default.slim ? config.presets.default : config.presets["gpt-led"];
      if (!boundGroup) return false;
      for (const item of roles) {
        if (!own(boundGroup.roles, item.role)) continue;
        const need = boundGroup.roles[item.role];
        if (need.model !== item.observed.model || need.variant !== item.observed.variant) return false;
      }
    }
    return block === undefined || block === "stale" || block === "evidence mismatch";
  }
  return block === undefined || block === "stale";
}

// Panel state holds plain own data, detached from the host's reply object.
function plain<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(item => plain(item)) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const name of Object.keys(value)) {
    Object.defineProperty(copy, name, {
      value: plain((value as Record<string, unknown>)[name]), enumerable: true, writable: true, configurable: true,
    });
  }
  return copy as T;
}

function check(response: ServerResponse<unknown>, action: Action, sessionID: string, requestID: string): Status | Result {
  const body = response.json;
  if (response.ok !== true || response.status !== 200 || response.error || !shape(body, "output")) throw Error();
  const data = body.output;
  const status = action === "refresh";
  if (!shape(data, "sessionID requestID enabled decision recent" + (status ? " policy evidence" : ""))
    || data.sessionID !== sessionID || data.requestID !== requestID || typeof data.enabled !== "boolean"
    || !decision(data.decision) || !Array.isArray(data.recent) || data.recent.length > 10
    || !data.recent.every(decision)) throw Error();
  const { enabled, decision: d, recent } = data;
  if (status) {
    const config = data.policy;
    if (config === null) {
      if (d.result !== "hold" || d.reason !== "invalid configuration" || enabled || recent.length
        || !report(data.evidence, null, false)) throw Error();
      return { enabled, decision: plain(d), recent: recent.map(item => plain(item)), policy: null,
        evidence: plain(data.evidence) as StatusEvidence };
    } else {
      if (!policy(config)) throw Error();
      const pending = d.result === "hold" && d.reason === "setting pending";
      if (d.result !== "hold" || !(d.reason === (enabled ? "auto enabled" : "auto disabled") || (pending && !enabled))
        || !report(data.evidence, config, pending) || recent.some(item => !consistent(item, config))) throw Error();
      return {
        enabled, decision: plain(d), recent: recent.map(item => plain(item)),
        policy: plain(config), evidence: plain(data.evidence),
      };
    }
  } else if (d.result !== "hold" && d.result !== "failed") {
    if (action === "on" || action === "off") {
      if (d.result !== "unchanged" || d.preset !== undefined || enabled !== (action === "on")
        || d.reason !== (enabled ? "auto enabled" : "auto disabled")) throw Error();
    } else if (!d.preset || (d.result !== "unchanged" && d.result !== (action === "preview" ? "selected" : "applied"))) {
      throw Error();
    }
  }
  return { enabled, decision: plain(d), recent: recent.map(item => plain(item)) };
}

export function validate(response: ServerResponse<unknown>, action: "refresh", sessionID: string, requestID: string): Status;
export function validate(response: ServerResponse<unknown>, action: Action, sessionID: string, requestID: string): Result;
export function validate(response: ServerResponse<unknown>, action: Action, sessionID: string, requestID: string): Status | Result {
  return check(response, action, sessionID, requestID);
}
