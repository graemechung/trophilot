import type {
  Action, ApplyBlock, Decision, Policy, Preset, PresetName, QuotaCondition, Result, RoleEvidence, Status,
  StatusEvidence, Team, TeamCondition, TeamPolicy, TimeWindow, V2,
} from "./model.ts";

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
function v2(p: unknown): p is V2 {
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
const teams = ["default", "opencode-go", "zhipu"] as const;
const names = [...teams, "gpt-led"] as const;
const clock = (s: unknown): s is string => typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

function source(s: unknown, windowOnly = false) {
  return shape(s, "provider period") && (s.provider === "openai" || s.provider === "zhipu")
    && (s.period === "five_hour" || (!windowOnly && s.period === "week"));
}

function condition(c: unknown, ids: Set<string>, depth = 1): boolean {
  if (depth > 4 || !object(c) || !key(c.id) || ids.has(c.id)) return false;
  ids.add(c.id);
  switch (c.type) {
    case "remaining":
    case "pacing-surplus":
      return shape(c, "id type source op value") && source(c.source)
        && one(c.op, ["lt", "lte", "gt", "gte"]) && integer(c.value, 0, 100);
    case "weekday":
      return shape(c, "id type days") && Array.isArray(c.days) && integer(c.days.length, 1, 7)
        && c.days.every(day => integer(day, 1, 7)) && new Set(c.days).size === c.days.length;
    case "time-range":
      return shape(c, "id type start end") && clock(c.start) && (clock(c.end) || c.end === "24:00") && c.start < c.end;
    case "normal-task":
      return shape(c, "id type value") && typeof c.value === "boolean";
    case "window-state":
      return shape(c, "id type source value") && source(c.source, true)
        && one(c.value, ["active", "inactive-confirmed", "unknown"]);
    case "reset-by":
      return shape(c, "id type source time") && source(c.source, true) && clock(c.time);
    case "not":
      return shape(c, "id type child") && condition(c.child, ids, depth + 1);
    case "all":
    case "any":
      return shape(c, "id type children") && Array.isArray(c.children) && integer(c.children.length, 1, 8)
        && c.children.every(child => condition(child, ids, depth + 1));
    default: return false;
  }
}

function policy(p: unknown): p is Policy {
  if (!object(p) || p.version !== 3) return v2(p);
  if (!shape(p, "version auto timeZone presets maxAgeMs rules fallback") || typeof p.auto !== "boolean"
    || p.timeZone !== "Asia/Shanghai" || !integer(p.maxAgeMs, 1, 86_400_000)
    || !shape(p.presets, "default opencode-go zhipu") || !Array.isArray(p.rules) || p.rules.length > 16
    || !shape(p.fallback, "type preset") || p.fallback.type !== "select" || !one(p.fallback.preset, teams)) return false;
  for (const name of teams) {
    const group = p.presets[name];
    if (!preset(group) || group.slim !== name || !shape(group.roles, "deep designer fixer")) return false;
  }
  const seen = new Set<string>();
  for (const r of p.rules) {
    if (!shape(r, "id enabled when then") || !key(r.id) || seen.has(r.id) || typeof r.enabled !== "boolean"
      || !condition(r.when, new Set()) || !(shape(r.then, "type") && r.then.type === "observe"
        || shape(r.then, "type preset") && r.then.type === "select" && one(r.then.preset, teams))) return false;
    seen.add(r.id);
  }
  return true;
}

const teamHolds = ["condition unknown", "earlier unknown", "observed"] as const;
const holds = [
  "cancelled", "invalid configuration", "invalid timeout", "invalid session", "invalid control", "invalid setting",
  "session limit", "disable queued", "setting busy", "evaluation busy", "setting pending", "auto enabled",
  "auto disabled", "quota unavailable", "decision expired", "invalid time", "no matching rule", "child unbound",
  "child bound", ...teamHolds,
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
    && one(d.preset, names) && one(d.reason, reasons);
}

function mapping(config: Policy | null, name: PresetName): Preset | undefined {
  if (!config) return;
  if (config.version === 3) return name === "gpt-led" ? undefined : config.presets[name];
  return one(name, presets) ? config.presets[name] : undefined;
}

function reachable(config: Policy, name: PresetName, reason: string) {
  if (config.version === 2) return reason === "fallback" ? name === "default" : config.rules.some(r => r.preset === name);
  // Even an activity wake (unknown task) needs a definite winner and
  // definite earlier nonmatches to write. Those facts must remain possible
  // when the unknown task is resolved to "none".
  for (const r of config.rules) {
    if (!r.enabled) continue;
    if (reason === "rule matched" && r.then.type === "select" && r.then.preset === name && possible(r.when, true)) return true;
    if (!possible(r.when, false)) return false;
  }
  return reason === "fallback" && name === config.fallback.preset;
}

/** A preset decision is one this policy defines, reached the way its reason claims. */
export function consistent(d: Decision, config: Policy | null): boolean {
  if (!config) return false;
  if (d.preset) return reachable(config, d.preset, d.reason);
  if (config.version === 2) return !one(d.reason, teamHolds);
  if (d.reason === "observed") return config.rules.some(r => r.enabled && r.then.type === "observe" && possible(r.when, true));
  if (d.reason === "condition unknown") return config.rules.some(r => r.enabled && possible(r.when, "unknown", undefined, "activity"));
  if (d.reason === "earlier unknown") return config.rules.some((r, i) => r.enabled && r.then.type === "select" && possible(r.when, true)
    && config.rules.slice(0, i).some(prior => prior.enabled && possible(prior.when, "unknown", undefined, "activity")));
  if (d.reason === "quota unavailable") return snapshotHold(config);
  return d.reason !== "no matching rule";
}

/**
 * Whether a verified status proves `name` for this session's future children:
 * apply is eligible, policy targets it now, the binding is its mapped name and
 * every one of its critical roles matches exactly. The native model, the
 * target, the binding and the roles are separate facts; only all of them
 * together prove anything.
 */
export function proves(status: Status, name: PresetName): boolean {
  const mapped = mapping(status.policy, name);
  const { apply, target, slim, roles } = status.evidence;
  return !!mapped && apply.eligible === true && target?.preset === name && slim.status === "bound"
    && slim.presetName === mapped.slim && !!roles?.length && roles.every(role => role.status === "match");
}

const sessions = ["root", "child", "invalid"] as const;
const policyHolds = ["quota unavailable", "invalid time", "no matching rule", "invalid configuration", ...teamHolds] as const;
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

function needsQuota(c: TeamCondition): boolean {
  return "children" in c ? c.children.some(needsQuota) : c.type === "not" ? needsQuota(c.child) : "source" in c;
}

// A failed snapshot suppresses a would-be selection. Unknown conditions
// and observations instead carry their own proof, even on this path.
function snapshotHold(config: TeamPolicy) {
  if (!config.rules.some(r => r.enabled && needsQuota(r.when))) return false;
  for (const r of config.rules) {
    if (!r.enabled) continue;
    if (r.then.type === "select" && possible(r.when, true, undefined, "missing quota")) return true;
    if (!possible(r.when, false, undefined, "missing quota")) return false;
  }
  return true;
}

// Manual controls have no ordinary task. Leave clock and quota opaque,
// checking only that the claimed result is possible with this known fact.
// For an unknown rule the backend reports evaluated unknowns in pre-order,
// capped at 16. A short-circuited branch cannot contribute any such IDs.
type Truth = boolean | "unknown";
function possible(root: TeamCondition, claimed: Truth, ids?: readonly unknown[], context?: "activity" | "missing quota") {
  let next = 0;
  function visit(c: TeamCondition): Set<Truth> {
    const constrain = ids !== undefined && next < 16;
    const listed = ids?.[next] === c.id;
    if (listed) next++;
    let values: Set<Truth>;
    if (c.type === "not") {
      values = new Set();
      for (const v of visit(c.child)) values.add(v === "unknown" ? v : !v);
    } else if ("children" in c) {
      const settles = c.type === "any";
      values = new Set<Truth>([!settles]);
      for (const child of c.children) {
        const before = next;
        const choices = visit(child);
        const combined = new Set<Truth>();
        for (const prior of values) {
          if (prior === settles) {
            if (next === before) combined.add(settles);
          } else for (const v of choices) {
            combined.add(v === settles ? settles : prior === "unknown" ? prior : v);
          }
        }
        values = combined;
      }
    } else {
      if (c.type === "normal-task") values = new Set<Truth>([context === "activity" ? "unknown" : !c.value]);
      else if ("source" in c) values = new Set<Truth>(context === "missing quota" ? ["unknown"] : [true, false, "unknown"]);
      else values = new Set<Truth>([true, false]);
    }
    if (constrain) for (const v of values) if ((v === "unknown") !== listed) values.delete(v);
    return values;
  }
  return visit(root).has(claimed) && next === (ids?.length ?? 0);
}

function proof(config: TeamPolicy, team: unknown, target: unknown, hold: unknown): boolean {
  if (team === null) return target === null && (hold === "invalid time"
    || (hold === "quota unavailable" && snapshotHold(config)));
  if (!shape(team, "rule unknown authorized task") || team.task !== "none"
    || !Array.isArray(team.unknown) || team.unknown.length > 16) return false;
  const { rule, unknown, authorized } = team;
  if (rule !== null && !shape(rule, "id action preset")) return false;
  let next = 0;
  let action: TeamPolicy["rules"][number]["then"] | undefined;
  for (const r of config.rules) {
    if (!r.enabled) continue;
    if (rule?.id === r.id) {
      if (!possible(r.when, true)) return false;
      action = r.then;
      break;
    }
    const gap = unknown[next];
    if (shape(gap, "ruleId nodeIds") && gap.ruleId === r.id) {
      if (!Array.isArray(gap.nodeIds) || !integer(gap.nodeIds.length, 1, 16)
        || !possible(r.when, "unknown", gap.nodeIds)) return false;
      next++;
    } else if (!possible(r.when, false)) return false;
  }
  if (next !== unknown.length) return false;
  const held = (reason: string) => target === null && authorized === false && hold === reason;
  const selected = (preset: string, reason: string) => authorized === true && hold === null
    && object(target) && target.preset === preset && target.reason === reason;
  if (rule === null) return unknown.length ? held("condition unknown") : selected(config.fallback.preset, "fallback");
  if (!action || rule.action !== action.type) return false;
  if (action.type === "observe") return rule.preset === null && held("observed");
  return rule.preset === action.preset && (unknown.length ? held("earlier unknown") : selected(action.preset, "rule matched"));
}

/**
 * Structural bounds, then the agreements the backend guarantees: a report
 * without a policy is withheld whole; a pending setting or an invalid session
 * reports nothing else; target and hold are exclusive; roles exist exactly for
 * a binding with a target and are that target's team; and each reason apply is
 * blocked follows from the facts the same report shows.
 */
function report(e: unknown, config: Policy | null, pending: boolean): e is StatusEvidence {
  if (!shape(e, "session model slim roles target hold apply" + (config?.version === 3 ? " team" : ""))) return false;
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
  if (target !== null && !(shape(target, "preset reason slim") && one(target.preset, names)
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
    return (config.version !== 3 || e.team === null)
      && session !== null && slim.status === "unavailable" && roles === null && target === null && hold === null
      && block === "stale";
  }
  if (session === "invalid") {
    return (config.version !== 3 || e.team === null)
      && native === null && slim.status === "unavailable" && roles === null && target === null && hold === null
      && block === "invalid";
  }
  // A decided status is only produced after the session is read.
  if (session !== "root" && session !== "child") return false;
  if (config.version === 3 && !proof(config, e.team, target, hold)) return false;
  const child = session === "child";
  const boundGroup: Preset | undefined = Object.values(config.presets).find(group => group.slim === bound);
  if (target === null) {
    if (roles !== null || (config.version === 2 && !one(hold, reached))) return false;
    // A child is judged on its own binding first, whatever policy holds.
    if (child && slim.status === "unbound") return block === "unbound child";
    if (child && bound !== undefined && !boundGroup) return block === "child bound";
    if (child && boundGroup) return block === "no target" || block === "evidence mismatch";
    return block === "no target";
  }
  if (hold !== null || !one(target.preset, names) || !one(target.reason, reasons)) return false;
  const group = mapping(config, target.preset);
  if (!group || group.slim !== target.slim) return false;
  if (config.version === 2 && !reachable(config, target.preset, target.reason)) return false;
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
  if (child && !boundGroup) return block === "child bound";
  // The target's mapped name without every critical role proves nothing.
  if (on && !exact) return block === "evidence mismatch";
  // A child on another mapped name is judged on roles this report cannot show.
  if (child && !on) {
    if (boundGroup && (block === undefined || config.version === 3)) {
      // Eligible on another mapped name: every role shown for both teams
      // (deep always, since every team names it) must match the bound preset
      // exactly, or the claim is refused. Roles only the bound team names are
      // not shown here; the server's eligibility proof is retained for those.
      for (const item of roles) {
        if (!own(boundGroup.roles, item.role)) continue;
        const need = boundGroup.roles[item.role];
        if (need.model !== item.observed.model || need.variant !== item.observed.variant) return block === "evidence mismatch";
      }
      if (config.version === 3 && block === "evidence mismatch") return false;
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
    || !data.recent.every(item => decision(item) && item.result !== "selected"
      && item.reason !== "setting pending" && !(item.result === "hold" && item.reason === "auto enabled"))) throw Error();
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
  } else if (d.result === "hold" || d.result === "failed") {
    if (one(d.reason, ["auto enabled", "auto disabled", "setting pending"])) throw Error();
    if ((action === "on" || action === "off") && (one(d.reason, teamHolds)
      || one(d.reason, [...reached, "child bound", "child unbound", "evidence mismatch", "preset unavailable"]))) throw Error();
    if (action !== "apply" && one(d.reason, ["apply unconfirmed", "apply timeout", "apply interrupted", "readback mismatch"])) {
      throw Error();
    }
  } else {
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
