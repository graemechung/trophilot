import { expect, spyOn, test } from "bun:test";
import { createController } from "../gui/controller";
import type {
  Block, Decision, V2 as Policy, PolicyHold, Preset, PresetName, RoleEvidence, SessionKind, StatusEvidence, Team, TimeWindow,
} from "../gui/model";

const requirement = (model: string, variant: string) => ({ model, variant });
const deep = requirement("zhipuai-coding-plan/glm-5.4", "max");
const quota = { providerId: "openai", rowId: "openai.week", minPercentRemaining: 10 };
const hours: TimeWindow = { timeZone: "UTC", days: [1, 2, 3, 4, 5], start: 540, end: 1020 };
const base: Preset = { slim: "base", roles: { deep } };
const led: Preset = { slim: "fast", roles: { deep: requirement("openai/gpt-5.3-codex", "high"), coordinator: deep } };
const policy: Policy = {
  version: 2, auto: false, presets: { default: base, "gpt-led": led }, maxAgeMs: 1000,
  rules: [{ preset: "gpt-led", time: hours, quota }], fallback: "default",
};
/** A GPT-led team as sent, well-formed or not. */
const withLed = (roles: object): Policy =>
  ({ ...policy, presets: { default: base, "gpt-led": { ...led, roles } } }) as Policy;
/** The GPT-led rule with a time window as sent, well-formed or not. */
const zoned = (time: string | object): Policy => (({
  ...policy, rules: [{ preset: "gpt-led", time: typeof time === "string" ? { ...hours, timeZone: time } : time, quota }],
}) as Policy);
const limited = (rest: object): Policy =>
  ({ ...policy, rules: [{ preset: "gpt-led", time: hours, quota: { ...quota, ...rest } }] });
const both: Policy = { ...policy, rules: [...policy.rules, { preset: "default", quota }] };
const unzoned: Policy = { ...policy, rules: [{ preset: "default", quota }] };
const noRule: Policy = { ...policy, rules: [] };
const full: Team = { deep: led.roles.deep };
for (let i = 1; i < 16; i++) full[`role${i}`] = deep;

function group(config: Policy, preset: PresetName): Preset {
  const chosen = preset === "default" ? config.presets.default : config.presets["gpt-led"];
  if (!chosen) throw Error("fixture has no such preset");
  return chosen;
}

const roles = (config: Policy, preset: PresetName): RoleEvidence[] =>
  Object.entries(group(config, preset).roles).map(([role, expected]): RoleEvidence =>
    ({ role, status: "match", expected, observed: { model: expected.model, variant: expected.variant } }));
/** A root session bound to `preset` with every critical role matching. */
const observing = (preset: PresetName = "gpt-led", config: Policy = policy): StatusEvidence => ({
  session: "root",
  model: { providerID: "anthropic", id: "claude-opus-4-6", variant: "thinking" },
  slim: { status: "bound", presetName: group(config, preset).slim },
  roles: roles(config, preset),
  target: { preset, reason: preset === "default" ? "fallback" : "rule matched", slim: group(config, preset).slim },
  hold: null,
  apply: { eligible: true },
});
/** The first role observed with another variant. */
const differs = (config: Policy, preset: PresetName): RoleEvidence[] => roles(config, preset).map((item, index): RoleEvidence =>
  index ? item : { ...item, status: "mismatch", observed: { model: item.expected.model, variant: "low" } });
/** Every role unreported by Slim. */
const absent = (config: Policy, preset: PresetName): RoleEvidence[] => roles(config, preset).map((item): RoleEvidence =>
  ({ ...item, status: "missing", observed: { model: null, variant: null } }));
/** A report the backend withholds whole, with nothing but an apply reason. */
const withheld = (apply: "invalid" | "stale", session: SessionKind | null = "root",
  hold: PolicyHold | null = null): StatusEvidence =>
  ({ session, model: null, slim: { status: "unavailable" }, roles: null, target: null, hold,
    apply: { eligible: false, reason: apply } });

const applied = { at: 2, result: "applied", reason: "rule matched", preset: "gpt-led" } as const;
const mode = (enabled: boolean, result = "hold") =>
  ({ at: 1, result, reason: enabled ? "auto enabled" : "auto disabled" });
const all = (reason: Block) => ({ preview: reason, on: reason, off: reason, apply: reason });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

interface Call {
  id: string;
  method: string;
  input: { requestID: string; sessionID: string; enabled?: boolean };
  options: ServerRequestOptions;
  resolve: (response: unknown) => void;
  reject: (error: unknown) => void;
}

function fixture() {
  const calls: Call[] = [];
  const route = { kind: "session", server: "remote", directory: "/workspace", sessionId: "ses_a" };
  const session = { id: route.sessionId, directory: route.directory, serverId: route.server,
    get title() { throw Error("unrelated"); } };
  const props: PanelProps = { sessionId: route.sessionId, directory: route.directory,
    active: true, width: 400, height: 500, placement: "side" };
  const ctx = {
    contract: "1.22",
    services: {
      App: { Route: () => route },
      Sessions: { Routed: () => session },
      Server: {
        RpcAsync(id: string, method: string, input: Call["input"], options: ServerRequestOptions) {
          return new Promise((resolve, reject) => calls.push({ id, method, input, options, resolve, reject }));
        },
      },
    },
  };
  const controller = createController(ctx as unknown as WindowContext, () => {});
  const view = () => controller.snapshot(props);
  const focus = () => controller.focus(props);
  /** Resolves `call` with a status or result reply; a field set to `undefined` is left out. */
  async function reply(fields: object = {}, envelope: object = {}, call = calls[calls.length - 1]) {
    const { requestID, sessionID } = call.input;
    const output: Record<string, unknown> = { requestID, sessionID, enabled: false, decision: mode(false), recent: [],
      ...(call.method === "status" && { policy, evidence: observing() }), ...fields };
    for (const name of Object.keys(output)) if (output[name] === undefined) delete output[name];
    call.resolve({ ok: true, status: 200, text: "private", json: { output }, ...envelope });
    await flush();
    return output as Record<string, unknown> & { evidence: StatusEvidence };
  }
  return { ctx, route, session, props, calls, controller, view, focus, reply };
}
type Fixture = ReturnType<typeof fixture>;

/** A refused status leaves nothing verified: no gesture but refresh is offered. */
async function refused(f: Fixture, fields: object) {
  f.focus();
  await f.reply(fields);
  const state = f.view().state;
  expect(state.status).toBeUndefined();
  expect(state.outcome).toBeUndefined();
  expect(state.notice).toBe("unverified");
  expect(state.blocked).toEqual(all("unverified"));
  expect(JSON.stringify(state)).not.toContain("private");
  for (const action of ["on", "off", "apply", "preview"] as const) f.view().act(action);
  expect(f.calls.every(c => c.method === "status")).toBe(true);
}

test("render never dispatches; require exact routed identity, services and contract", () => {
  for (const change of [
    { contract: "1.24" }, { contract: "1.21" }, { services: {} },
    { services: { App: { Route() { throw Error("private"); } }, Server: { RpcAsync() {} } } },
  ]) {
    const f = fixture();
    Object.assign(f.ctx, change);
    f.focus();
    expect(f.view().state).toEqual({ available: false, blocked: all("no session") });
  }
  for (const mismatch of ["kind", "server", "directory", "sessionId", "active", "serverId", "id"]) {
    const f = fixture();
    const source = mismatch === "active" ? f.props : mismatch in f.route ? f.route : f.session;
    Object.assign(source, { [mismatch]: "different" });
    f.focus();
    f.view().act("refresh");
    expect(f.calls).toHaveLength(0);
    expect(f.view().state).toEqual({ available: false, blocked: all("no session") });
  }
  const f = fixture();
  // A routed session alone verifies nothing.
  expect(f.view().state).toEqual({ available: true, blocked: all("unverified") });
  for (const action of ["apply", "on", "off", "preview"] as const) f.view().act(action);
  expect(f.calls).toHaveLength(0);
});

test("focus, preview and explicit auto gestures use only current scope and correlated inputs", async () => {
  const f = fixture();
  f.ctx.contract = "1.23";
  f.focus();
  f.focus();
  const sent = await f.reply();
  const state = f.view().state;
  expect(state).toEqual({ available: true, status: expect.any(Object), blocked: {} });
  expect(state.status?.policy).toEqual(policy);
  expect(state.status?.enabled).toBe(false);
  // The native model, the policy target, the future binding and its critical roles are separate facts.
  const { evidence } = state.status!;
  expect(evidence).toEqual(observing());
  expect(evidence.session).toBe("root");
  expect(evidence.model).toEqual({ providerID: "anthropic", id: "claude-opus-4-6", variant: "thinking" });
  expect(evidence.target).toEqual({ preset: "gpt-led", reason: "rule matched", slim: "fast" });
  expect(evidence.slim).toEqual({ status: "bound", presetName: "fast" });
  expect(evidence.roles?.map(role => [role.role, role.status])).toEqual([["deep", "match"], ["coordinator", "match"]]);
  expect(evidence.apply).toEqual({ eligible: true });
  // State is a copy: later changes to the reply cannot reach it.
  sent.evidence.slim = { status: "unbound" };
  sent.evidence.target = null;
  expect(f.view().state.status?.evidence).toEqual(observing());
  const stale = f.view().act;
  stale("preview");
  await f.reply({ decision: { ...applied, result: "unchanged" } });
  expect(f.view().state.outcome).toEqual({ ...applied, result: "unchanged" });
  expect(f.view().state.status?.evidence).toEqual(observing());
  stale("apply");
  for (const enabled of [true, false]) {
    f.view().act(enabled ? "on" : "off");
    f.view().act("refresh");
    await f.reply({ enabled, decision: mode(enabled, "unchanged") });
    expect(f.view().state.outcome).toBeUndefined();
    await f.reply({ enabled, decision: mode(enabled) });
    expect(f.view().state.status?.enabled).toBe(enabled);
    expect(f.view().state.outcome).toEqual({ at: 1, result: "unchanged",
      reason: enabled ? "auto enabled" : "auto disabled" });
    expect(f.view().state.blocked).toEqual({});
    expect(f.view().state.uncertain).toBeUndefined();
  }
  expect(f.calls.map(c => c.method)).toEqual(["status", "preview", "auto", "status", "auto", "status"]);
  expect(new Set(f.calls.map(c => c.input.requestID)).size).toBe(f.calls.length);
  for (const [i, call] of f.calls.entries()) {
    expect(call.id).toBe("trophilot.v1");
    expect(call.options).toEqual({ server: "remote", directory: "/workspace", timeout: 30 });
    expect(call.input).toEqual({ sessionID: "ses_a", requestID: expect.stringMatching(/^[a-z0-9-]{1,64}$/i),
      ...(call.method === "auto" && { enabled: i === 2 }) });
  }
});

test("only the local route alias is normalized; reject ambiguous server and session keys", async () => {
  for (const key of ["sidecar", "local", "https://host:8000", "ssh:work"]) {
    const f = fixture();
    f.route.server = key;
    f.session.serverId = key === "sidecar" ? "local" : key;
    f.focus();
    await f.reply();
    f.view().act("preview");
    expect(f.calls.map(c => c.options.server)).toEqual([f.session.serverId, f.session.serverId]);
    await f.reply({ decision: { ...applied, result: "unchanged" } });
    expect(f.view().state.outcome).toEqual({ ...applied, result: "unchanged" });
  }
  for (const key of ["", "*", "sidecar", "local ", "a b", "a\nb", "https://u:p@host", "host?key", "https://"]) {
    const f = fixture();
    f.route.server = f.session.serverId = key;
    f.focus();
    expect(f.calls).toHaveLength(0);
  }
  for (const id of ["", "a".repeat(257), "ses_a ", "*", "ses_\0a"]) {
    const f = fixture();
    f.route.sessionId = f.props.sessionId = f.session.id = id;
    f.focus();
    expect(f.calls).toHaveLength(0);
  }
});

test("reject wrong envelopes, IDs, decisions and history, and unexpected private data", async () => {
  const f = fixture();
  for (const envelope of [{ ok: false }, { status: 500 }, { status: "200" }, { json: {} }, { json: { output: "private" } },
    { error: "private" }]) {
    f.focus();
    await f.reply({}, envelope);
    expect(f.view().state.status).toBeUndefined();
    expect(f.view().state.blocked).toEqual(all("unverified"));
    expect(JSON.stringify(f.view().state)).not.toContain("private");
  }
  for (const fields of [
    { requestID: "wrong" }, { sessionID: "other" }, { enabled: true }, { prompt: "private" }, { evidence: undefined },
    { decision: "private" }, { decision: { ...mode(false), reason: "private" } },
    { decision: { ...mode(false), reason: "disable queued" } }, { decision: { ...mode(false), reason: "invalid configuration" } },
    { decision: { ...mode(false), result: "selected", preset: "gpt-led" } }, { decision: { ...mode(false), preset: "default" } },
    { decision: { ...mode(false), raw: "private" } },
    { recent: Array(11).fill(applied) }, { recent: "private" }, { recent: [{ ...applied, rawQuota: "private" }] },
    { recent: [{ ...applied, preset: "private" }] }, { recent: [{ ...applied, preset: undefined }] },
    { recent: [{ ...applied, reason: "fallback" }] }, { recent: [{ ...applied, preset: "default" }] },
    { recent: [{ ...mode(false), reason: "private" }] }, { recent: [{ ...mode(false), result: "applied" }] },
    { policy: { ...policy, rules: [] }, evidence: observing() },
  ]) await refused(f, fields);
  // The same decisions are history once the policy reaches them.
  f.focus();
  await f.reply({ policy: both, recent: [{ ...applied, preset: "default" }, applied], evidence: observing("gpt-led", both) });
  expect(f.view().state.status?.recent).toHaveLength(2);
  expect(f.view().state.blocked).toEqual({});
});

test("reject malformed version 2 policy and mismatched versions", async () => {
  const f = fixture();
  const gpt = led.roles.deep;
  const rules = policy.rules[0];
  for (const config of [
    { version: 1, auto: false, allowedPresets: ["base"], maxAgeMs: 1000, rules: [], fallback: "base" },
    { ...policy, version: 3 }, { ...policy, version: "2" }, { ...policy, private: "raw" }, { ...policy, auto: undefined },
    { ...policy, auto: "false" }, { ...policy, maxAgeMs: 0 }, { ...policy, maxAgeMs: 86_400_001 }, { ...policy, maxAgeMs: 1.5 },
    // GPT is never the fallback, and nothing but the fallback is.
    { ...policy, fallback: "gpt-led" }, { ...policy, fallback: undefined }, { ...policy, fallback: "private" },
    { ...policy, presets: { "gpt-led": led } }, { ...policy, presets: "private" },
    { ...policy, presets: { default: { ...base, slim: "base lane" }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, slim: "constructor" }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: { quick: deep } }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: {} }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: { deep, constructor: deep } }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: { deep, prototype: deep } }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: { deep: { ...deep, variant: "high" } } }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: { deep: requirement("openai/gpt-5.3-codex", "max") } }, "gpt-led": led } },
    { ...policy, presets: { default: { ...base, roles: { deep: { ...deep, weight: 1 } } }, "gpt-led": led } },
    // The GPT-led team is led by a GPT model on its own mapped name.
    withLed({ coordinator: gpt }), withLed({ deep: requirement("openai/o3", "high"), coordinator: deep }),
    withLed({ deep }), withLed({ deep: requirement("openai/gpt_5", "high"), coordinator: deep }),
    withLed({ deep: requirement("gpt-5.3-codex", "high"), coordinator: deep }),
    withLed({ deep: { model: "openai/gpt-5.3-codex" }, coordinator: deep }),
    withLed({ deep: { ...gpt, variant: "high variant" }, coordinator: deep }),
    withLed({ deep: { ...gpt, weight: 1 }, coordinator: deep }), withLed({ ...full, role16: deep }),
    { ...policy, presets: { default: base, "gpt-led": { ...led, slim: "base" } } },
    // Every rule names a defined preset and carries a condition.
    { ...policy, presets: { default: base }, rules: policy.rules },
    { ...policy, rules: [{ preset: "gpt-led" }] }, { ...policy, rules: [{ preset: "turbo", time: hours }] },
    { ...policy, rules: [{ ...rules, raw: "private" }] }, { ...policy, rules: "private" },
    { ...policy, rules: Array(65).fill(rules) }, { ...policy, rules: [null] },
    // Time windows are bounded, and their zone is one the engine knows.
    zoned("Trophilot/None"), zoned("Mars/Olympus"), zoned("utc zone"), zoned("/UTC"), zoned("x".repeat(129)), zoned("private"),
    zoned({ ...hours, start: 1020 }), zoned({ ...hours, start: -1 }), zoned({ ...hours, start: 1440 }),
    zoned({ ...hours, end: 1441 }), zoned({ ...hours, days: [1, 1] }), zoned({ ...hours, days: [0] }),
    zoned({ ...hours, days: [] }), zoned({ ...hours, days: [1, 2, 3, 4, 5, 6, 7, 1] }), zoned({ ...hours, days: "1" }),
    zoned({ ...hours, start: "540" }), zoned({ ...hours, raw: "private" }),
    limited({ rowId: "other.week" }), limited({ rowId: "openai." }), limited({ rowId: "openai" }),
    limited({ minPercentRemaining: 101 }), limited({ minPercentRemaining: -1 }), limited({ minPercentRemaining: 10.5 }),
    limited({ providerId: "open ai" }), limited({ raw: "private" }), limited({ minPercentRemaining: undefined }),
  ]) await refused(f, { policy: config });
});

test("reject evidence that is malformed or contradicts its policy, decision or own facts", async () => {
  const f = fixture();
  const [lead, support] = roles(policy, "gpt-led");
  const stale = { eligible: false, reason: "stale" } as const;
  const unboundChild = { eligible: false, reason: "unbound child" } as const;
  const unreadable = { eligible: false, reason: "unavailable" } as const;
  for (const evidence of [
    undefined, "private", { ...observing(), raw: "private" },
    { ...observing(), session: null }, { ...observing(), session: "guest" }, { ...observing(), session: "invalid" },
    { ...observing(), model: "private" }, { ...observing(), model: { providerID: "openai" } },
    { ...observing(), model: { providerID: "open ai", id: "gpt-5" } },
    { ...observing(), model: { providerID: "openai", id: "gpt-5", variant: 7 } },
    { ...observing(), model: { providerID: "openai", id: "gpt-5", variant: "high", raw: "private" } },
    { ...observing(), slim: "private" }, { ...observing(), slim: { status: "bound" } },
    { ...observing(), slim: { status: "pending" } }, { ...observing(), slim: { status: "bound", presetName: "fast lane" } },
    { ...observing(), slim: { status: "bound", presetName: "fast", raw: "private" } },
    { ...observing(), slim: { status: "unbound", presetName: null } },
    // Roles exist exactly for a binding with a target.
    { ...observing(), slim: { status: "unbound" } }, { ...observing(), slim: { status: "unavailable" } },
    { ...observing(), target: null, roles: null }, { ...observing(), target: null, hold: "invalid configuration", roles: null },
    { ...observing(), roles: null }, { ...observing(), roles: [] }, { ...observing(), roles: [lead, lead] },
    { ...observing(), roles: [{ ...lead, role: "quick" }, support] }, { ...observing(), roles: [support] },
    { ...observing(), roles: [{ ...lead, expected: { ...deep, variant: "low" } }, support] },
    { ...observing(), roles: [{ ...lead, expected: { model: "openai/o3", variant: "high" } }, support] },
    { ...observing(), roles: [{ ...lead, status: "pending" }, support] },
    { ...observing(), roles: [{ ...lead, status: "missing" }, support] }, { ...observing(), roles: [{ ...lead, status: "mismatch" }, support] },
    { ...observing(), roles: [{ ...lead, status: "match", observed: { model: "open ai/gpt-5.3-codex", variant: "high" } }, support] },
    { ...observing(), roles: [{ ...lead, status: "match", observed: { model: "openai/gpt-5.3-codex", variant: null } }, support] },
    { ...observing(), roles: [{ ...lead, status: "missing", observed: { model: null, variant: "high" } }, support] },
    { ...observing("default"), roles: [lead] },
    // The target is a defined preset, reached the way its reason claims, and excludes a hold.
    { ...observing("default"), target: { preset: "default", reason: "rule matched", slim: "base" } },
    { ...observing(), target: { preset: "gpt-led", reason: "fallback", slim: "fast" } },
    { ...observing(), target: { preset: "gpt-led", reason: "rule matched", slim: "base" } },
    { ...observing(), target: { preset: "turbo", reason: "rule matched", slim: "fast" } },
    { ...observing(), target: { preset: "gpt-led", reason: "private", slim: "fast" } },
    { ...observing(), target: { preset: "gpt-led", reason: "rule matched", slim: "fast", raw: "private" } },
    { ...observing(), target: null }, { ...observing(), hold: "quota unavailable" },
    { ...observing(), hold: "invalid configuration" }, { ...observing(), hold: "private" },
    // A hold is one a decided policy reaches, and leaves Apply with no target.
    { ...observing(), target: null, roles: null, hold: "private", apply: { eligible: false, reason: "no target" } },
    { ...observing(), target: null, roles: null, hold: "quota unavailable", apply: stale },
    { ...observing(), target: null, roles: null, hold: "no matching rule", apply: { eligible: false, reason: "invalid" } },
    // Eligibility is a fact, stated once.
    { ...observing(), apply: {} }, { ...observing(), apply: "private" }, { ...observing(), apply: { eligible: "yes" } },
    { ...observing(), apply: { eligible: false } }, { ...observing(), apply: { eligible: true, reason: "stale" } },
    { ...observing(), apply: { eligible: true, raw: "private" } },
    { ...observing(), apply: { eligible: false, reason: "invalid" } },
    { ...observing(), apply: { eligible: false, reason: "private" } },
    // A root on the target with every role matching is eligible; no other reason follows.
    { ...observing(), apply: unboundChild }, { ...observing(), apply: { eligible: false, reason: "child bound" } },
    { ...observing(), apply: { eligible: false, reason: "no target" } },
    { ...observing(), apply: { eligible: false, reason: "evidence mismatch" } }, { ...observing(), apply: unreadable },
    // A child is judged on its own binding first.
    { ...observing(), session: "child", apply: unboundChild },
    { ...observing(), session: "child", slim: { status: "unbound" }, roles: null },
    { ...observing(), session: "child", slim: { status: "unbound" }, roles: null, apply: stale },
    { ...observing(), session: "child", slim: { status: "bound", presetName: "other" }, roles: absent(policy, "gpt-led") },
    { ...observing(), session: "child", slim: { status: "bound", presetName: "other" }, roles: absent(policy, "gpt-led"),
      apply: unboundChild },
    { ...observing(), session: "child", slim: { status: "unbound" }, roles: null, apply: unreadable },
  ]) await refused(f, { evidence });
});

test("stale gestures and settlement cannot act, display, or read back on another route", async () => {
  const f = fixture();
  f.focus();
  await f.reply();
  const old = f.view().act;
  f.session.serverId = "other";
  old("on");
  expect(f.calls).toHaveLength(1);
  f.session.serverId = "remote";
  old("on");
  expect(f.calls).toHaveLength(1);
  f.focus();
  await f.reply();
  f.view().act("apply");
  f.route.server = f.session.serverId = "other";
  await f.reply({ decision: applied });
  expect(f.calls).toHaveLength(3);
  expect(f.view().state.status).toBeUndefined();
  f.controller.reset();
  old("refresh");
  expect(f.calls).toHaveLength(3);
});

test("apply requires matching fresh receipt; failed writes never infer success from status", async () => {
  const f = fixture();
  f.focus();
  await f.reply();
  for (const receipt of [applied, { ...applied, at: 1 }]) {
    const confirmed = receipt === applied;
    f.view().act("apply");
    expect(f.view().state.pending).toBe("apply");
    expect(f.view().state.outcome).toBeUndefined();
    await f.reply({ decision: applied });
    expect(f.view().state.pending).toBe("apply");
    expect(f.view().state.outcome).toBeUndefined();
    await f.reply({ recent: [receipt] });
    expect(f.view().state.outcome).toEqual(confirmed ? applied : undefined);
    expect(f.view().state.uncertain).toBe(confirmed ? undefined : true);
    expect(f.view().state.notice).toBe(confirmed ? undefined : "unconfirmed");
    expect(f.view().state.blocked).toEqual(confirmed ? {} : all("unconfirmed"));
  }
  f.focus();
  await f.reply();
  f.view().act("on");
  await f.reply({ decision: mode(true, "unchanged"), enabled: true });
  await f.reply();
  expect(f.view().state.outcome).toBeUndefined();
  expect(f.view().state.uncertain).toBe(true);
  expect(f.view().state.blocked).toEqual(all("unconfirmed"));
  // A refresh after the write settles offers gestures again.
  f.focus();
  await f.reply();
  expect(f.view().state.blocked).toEqual({});
  // An auto reply must be the setting that was sent, and nothing more.
  for (const reply of [{ decision: mode(false, "unchanged"), enabled: false }, { decision: mode(true, "unchanged"), enabled: true, policy }]) {
    const count = f.calls.length;
    f.view().act("on");
    await f.reply(reply);
    expect(f.calls).toHaveLength(count + 1);
    expect(f.view().state.outcome).toBeUndefined();
    expect(f.view().state.uncertain).toBe(true);
    expect(f.view().state.notice).toBe("unconfirmed");
    f.focus();
    await f.reply();
  }
  f.view().act("apply");
  const failure = { at: 2, result: "failed", reason: "apply timeout" } as const;
  await f.reply({ decision: failure });
  await f.reply({ recent: [applied] });
  expect(f.view().state.outcome).toEqual(failure);
  expect(f.view().state.uncertain).toBe(true);
  expect(f.view().state.notice).toBe("unconfirmed");
  expect(f.view().state.blocked).toEqual(all("unconfirmed"));
  // The fresh status is shown, but it is not the write's outcome.
  expect(f.view().state.status?.recent).toEqual([applied]);
  expect(f.view().state.status?.evidence.apply).toEqual({ eligible: true });
});

test("discard late readback after reset; reject malformed receipts and a preview claiming a write", async () => {
  const f = fixture();
  f.focus();
  await f.reply();
  for (const fields of [
    { decision: applied }, { decision: { ...applied, result: "selected" }, policy },
    { decision: { ...applied, result: "selected" }, evidence: observing() },
    { decision: { ...applied, result: "selected", reason: "fallback" } },
    { decision: { ...applied, result: "selected", preset: "default" } },
    { decision: { ...mode(false), result: "selected" } },
  ]) {
    f.view().act("preview");
    await f.reply(fields);
    expect(f.view().state.outcome).toBeUndefined();
    expect(f.view().state.notice).toBe("unverified");
    expect(f.view().state.blocked).toEqual(all("unverified"));
    f.focus();
    await f.reply();
  }
  const count = f.calls.length;
  f.view().act("apply");
  await f.reply({ decision: applied, requestID: "stale" });
  expect(f.view().state.uncertain).toBe(true);
  expect(f.view().state.notice).toBe("unconfirmed");
  // An uncorrelated receipt is not read back.
  expect(f.calls).toHaveLength(count + 1);
  f.focus();
  await f.reply();
  f.view().act("apply");
  await f.reply({ decision: applied });
  const readback = f.calls[f.calls.length - 1];
  f.controller.reset();
  f.focus();
  await f.reply();
  await f.reply({ recent: [applied] }, {}, readback);
  expect(f.view().state.outcome).toBeUndefined();
  expect(f.view().state.status?.recent).toEqual([]);
  expect(f.view().state.uncertain).toBeUndefined();
});

test("timeout fences unresolved writes across reset; late replies cannot publish or retry", async () => {
  const f = fixture();
  f.focus();
  await f.reply();
  let expire!: () => void;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void) => {
    expire = cb;
    return 0;
  }) as typeof setTimeout);
  try {
    f.view().act("apply");
    expire();
    await flush();
  } finally {
    timer.mockRestore();
  }
  expect(f.view().state.uncertain).toBe(true);
  expect(f.view().state.notice).toBe("unconfirmed");
  expect(f.view().state.outcome).toBeUndefined();
  f.controller.reset();
  f.focus();
  await f.reply();
  expect(f.view().state.blocked).toEqual(all("unconfirmed"));
  f.view().act("apply");
  expect(f.calls).toHaveLength(3);
  await f.reply({ decision: applied }, {}, f.calls[1]);
  expect(f.view().state.outcome).toBeUndefined();
  expect(f.calls.map(c => c.method)).toEqual(["status", "applyOnce", "status"]);
  f.focus();
  await f.reply();
  expect(f.view().state.blocked).toEqual({});
  f.view().act("off");
  f.calls[4].reject(Error("private"));
  await flush();
  expect(f.view().state.uncertain).toBe(true);
  expect(JSON.stringify(f.view().state)).not.toContain("private");
});

test("an unbound child withholds Apply by name and sends nothing; preview and auto still dispatch", async () => {
  const f = fixture();
  const unbound: StatusEvidence = { ...observing(), session: "child", slim: { status: "unbound" }, roles: null,
    apply: { eligible: false, reason: "unbound child" } };
  f.focus();
  await f.reply({ evidence: unbound });
  expect(f.view().state.status?.evidence).toEqual(unbound);
  expect(f.view().state.status?.evidence.target?.preset).toBe("gpt-led");
  expect(f.view().state.blocked).toEqual({ apply: "unbound child" });
  f.view().act("apply");
  expect(f.calls).toHaveLength(1);
  f.view().act("preview");
  const heldPreview = { at: 2, result: "hold", reason: "child unbound" } as const;
  await f.reply({ decision: heldPreview });
  expect(f.view().state.outcome).toEqual(heldPreview);
  expect(f.view().state.status?.evidence).toEqual(unbound);
  expect(f.view().state.blocked).toEqual({ apply: "unbound child" });
  f.view().act("on");
  await f.reply({ enabled: true, decision: mode(true, "unchanged") });
  await f.reply({ enabled: true, decision: mode(true), evidence: unbound });
  expect(f.view().state.status?.enabled).toBe(true);
  expect(f.view().state.blocked).toEqual({ apply: "unbound child" });
  expect(f.calls.map(c => c.method)).toEqual(["status", "preview", "auto", "status"]);
  // The same child while policy holds: no target, and still nothing to switch.
  const held: StatusEvidence = { ...unbound, target: null, hold: "quota unavailable" };
  f.focus();
  await f.reply({ evidence: held });
  expect(f.view().state.status?.evidence.hold).toBe("quota unavailable");
  expect(f.view().state.blocked).toEqual({ apply: "unbound child" });
  f.view().act("apply");
  expect(f.calls).toHaveLength(5);
});

test("a root with no binding may apply; confirmation needs a readback that proves the preset", async () => {
  const f = fixture();
  const unbound: StatusEvidence = { ...observing(), slim: { status: "unbound" }, roles: null };
  f.focus();
  await f.reply({ evidence: unbound });
  expect(f.view().state.status?.evidence).toEqual(unbound);
  expect(f.view().state.blocked).toEqual({});
  f.view().act("apply");
  await f.reply({ decision: applied });
  expect(f.calls.map(c => c.method)).toEqual(["status", "applyOnce", "status"]);
  await f.reply({ recent: [applied] });
  expect(f.view().state.outcome).toEqual(applied);
  expect(f.view().state.uncertain).toBeUndefined();
  expect(f.view().state.notice).toBeUndefined();
  expect(f.view().state.status?.evidence.slim).toEqual({ status: "bound", presetName: "fast" });
  // A readback that still shows no binding proves nothing, receipt or not.
  f.view().act("apply");
  await f.reply({ decision: applied });
  await f.reply({ evidence: unbound, recent: [applied] });
  expect(f.view().state.outcome).toBeUndefined();
  expect(f.view().state.uncertain).toBe(true);
  expect(f.view().state.notice).toBe("unconfirmed");
  expect(f.view().state.blocked).toEqual(all("unconfirmed"));
});

test("a write is confirmed only by a readback that proves the decided preset and records its receipt", async () => {
  const child = { ...observing(), session: "child" as const };
  const cases: Array<[string, object, object]> = [
    ["policy moved to default", { decision: applied }, { evidence: observing("default") }],
    ["reply names default", { decision: { ...applied, preset: "default", reason: "fallback" } }, {}],
    ["reply reaches GPT by fallback", { decision: { ...applied, reason: "fallback" } }, {}],
    ["bound to another mapped name", { decision: applied }, { evidence: { ...observing(), slim: { status: "bound", presetName: "base" } } }],
    ["binding name withheld", { decision: applied }, { evidence: { ...observing(), slim: { status: "bound", presetName: null } } }],
    ["a critical role differs", { decision: applied },
      { evidence: { ...observing(), roles: differs(policy, "gpt-led"), apply: { eligible: false, reason: "evidence mismatch" } } }],
    ["apply withheld", { decision: applied },
      { evidence: { ...child, slim: { status: "unbound" }, roles: null, apply: { eligible: false, reason: "unbound child" } } }],
    ["observation stale", { decision: applied }, { evidence: { ...observing(), apply: { eligible: false, reason: "stale" } } }],
    ["binding unreadable", { decision: applied },
      { evidence: { ...observing(), slim: { status: "unavailable" }, roles: null, apply: { eligible: false, reason: "unavailable" } } }],
    ["no receipt", { decision: applied }, { recent: [] }],
    ["receipt of another write", { decision: applied }, { recent: [{ ...applied, at: 1 }] }],
    ["setting pending", { decision: applied }, { decision: { ...mode(false), reason: "setting pending" }, evidence: withheld("stale") }],
    ["configuration gone", { decision: applied },
      { policy: null, decision: { ...mode(false), reason: "invalid configuration" }, evidence: withheld("invalid", null, "invalid configuration") }],
  ];
  for (const [name, reply, readback] of cases) {
    const f = fixture();
    f.focus();
    await f.reply();
    f.view().act("apply");
    await f.reply(reply);
    expect([name, f.calls.map(c => c.method)]).toEqual([name, ["status", "applyOnce", "status"]]);
    await f.reply({ recent: [applied], ...readback });
    const state = f.view().state;
    expect([name, state.outcome]).toEqual([name, undefined]);
    expect([name, state.uncertain]).toEqual([name, true]);
    expect([name, state.notice]).toEqual([name, "unconfirmed"]);
    expect([name, state.blocked]).toEqual([name, all("unconfirmed")]);
    expect(f.calls).toHaveLength(3);
  }
  // Proven and recorded, `unchanged` is as confirmed as `applied`.
  const f = fixture();
  f.focus();
  await f.reply();
  f.view().act("apply");
  await f.reply({ decision: { ...applied, result: "unchanged" }, recent: [{ ...applied, result: "unchanged" }] });
  await f.reply({ recent: [{ ...applied, result: "unchanged" }] });
  expect(f.view().state.outcome).toEqual({ ...applied, result: "unchanged" });
  expect(f.view().state.uncertain).toBeUndefined();
  expect(f.view().state.blocked).toEqual({});
});

test("Apply is withheld alone, by the reason the evidence shows; auto still dispatches", async () => {
  const cases: Array<[Block, StatusEvidence]> = [
    ["child bound", { ...observing(), session: "child", slim: { status: "bound", presetName: "other" },
      roles: absent(policy, "gpt-led"), apply: { eligible: false, reason: "child bound" } }],
    ["evidence mismatch", { ...observing(), roles: differs(policy, "gpt-led"), apply: { eligible: false, reason: "evidence mismatch" } }],
    ["evidence mismatch", { ...observing(), roles: [{ ...roles(policy, "gpt-led")[0], status: "mismatch", observed: { model: null, variant: null } },
      ...roles(policy, "gpt-led").slice(1)], apply: { eligible: false, reason: "evidence mismatch" } }],
    ["no target", { ...observing(), target: null, hold: "invalid time", roles: null, apply: { eligible: false, reason: "no target" } }],
    ["stale", { ...observing(), apply: { eligible: false, reason: "stale" } }],
    ["unavailable", { ...observing(), slim: { status: "unavailable" }, roles: null, apply: { eligible: false, reason: "unavailable" } }],
    ["unavailable", { ...observing(), session: "child", slim: { status: "unavailable" }, roles: null, apply: { eligible: false, reason: "unavailable" } }],
  ];
  for (const [reason, evidence] of cases) {
    const f = fixture();
    f.focus();
    await f.reply({ evidence });
    expect(f.view().state.status?.evidence).toEqual(evidence);
    expect(f.view().state.blocked).toEqual({ apply: reason });
    f.view().act("apply");
    expect(f.calls).toHaveLength(1);
    f.view().act("on");
    await f.reply({ enabled: true, decision: mode(true, "unchanged") });
    await f.reply({ enabled: true, decision: mode(true), evidence });
    expect(f.view().state.status?.enabled).toBe(true);
    if (reason === "stale") {
      // A stale readback raced a concurrent write; it confirms no auto setting.
      expect(f.view().state.outcome).toBeUndefined();
      expect(f.view().state.uncertain).toBe(true);
      expect(f.view().state.notice).toBe("unconfirmed");
      expect(f.view().state.blocked).toEqual(all("unconfirmed"));
    } else {
      expect(f.view().state.blocked).toEqual({ apply: reason });
      expect(f.view().state.uncertain).toBeUndefined();
    }
    expect(f.calls.map(c => c.method)).toEqual(["status", "auto", "status"]);
  }
});

test("an invalid session withholds every gesture but refresh", async () => {
  const f = fixture();
  const invalid = withheld("invalid", "invalid");
  f.focus();
  await f.reply({ evidence: invalid });
  expect(f.view().state.status?.evidence).toEqual(invalid);
  expect(f.view().state.blocked).toEqual(all("invalid session"));
  for (const action of ["preview", "on", "off", "apply"] as const) f.view().act(action);
  expect(f.calls).toHaveLength(1);
  f.focus();
  expect(f.calls).toHaveLength(2);
  await f.reply({ evidence: invalid });
  expect(f.calls.map(c => c.method)).toEqual(["status", "status"]);
  expect(f.view().state.blocked).toEqual(all("invalid session"));
});

test("withheld and limited statuses are accepted with their explicit reasons", async () => {
  const f = fixture();
  f.focus();
  await f.reply({ decision: { ...mode(false), reason: "setting pending" }, evidence: withheld("stale") });
  expect(f.view().state.status?.decision.reason).toBe("setting pending");
  expect(f.view().state.blocked).toEqual(all("setting pending"));
  for (const action of ["preview", "on", "off", "apply"] as const) f.view().act(action);
  expect(f.calls).toHaveLength(1);
  f.focus();
  await f.reply({ decision: { ...mode(false), reason: "setting pending" }, evidence: withheld("stale", "child") });
  expect(f.view().state.blocked).toEqual(all("setting pending"));
  f.focus();
  await f.reply({ policy: null, decision: { ...mode(false), reason: "invalid configuration" },
    evidence: withheld("invalid", null, "invalid configuration") });
  expect(f.view().state.status?.policy).toBeNull();
  expect(f.view().state.blocked).toEqual(all("invalid configuration"));
  f.view().act("on");
  expect(f.calls).toHaveLength(3);
  for (const fields of [
    { policy: null, evidence: observing() },
    { policy: null, evidence: withheld("invalid", null, "invalid configuration"), recent: [mode(false)] },
    { evidence: withheld("invalid", null, "invalid configuration") },
    // Auto cannot be enabled while its setting is pending.
    { enabled: true, decision: { ...mode(true), reason: "setting pending" }, evidence: withheld("stale") },
    { decision: { ...mode(false), reason: "setting pending" }, evidence: observing() },
    { decision: { ...mode(false), reason: "setting pending" }, evidence: withheld("stale", null) },
  ]) await refused(f, fields);
  // A binding whose name is withheld is shown bound, and proves nothing by itself.
  f.focus();
  await f.reply({ evidence: { ...observing(), slim: { status: "bound", presetName: null } } });
  expect(f.view().state.status?.evidence.slim).toEqual({ status: "bound", presetName: null });
  expect(f.view().state.blocked).toEqual({});
  // A child on another mapped preset applies for its own children, once the readback shows it.
  const elsewhere: StatusEvidence = { ...observing(), session: "child", slim: { status: "bound", presetName: "base" },
    roles: roles(policy, "gpt-led").map(item => item.role === "deep"
      ? { ...item, status: "mismatch" as const, observed: { model: deep.model, variant: deep.variant } }
      : { ...item, status: "missing" as const, observed: { model: null, variant: null } }) };
  f.focus();
  await f.reply({ evidence: elsewhere });
  expect(f.view().state.blocked).toEqual({});
  f.view().act("apply");
  await f.reply({ decision: applied });
  await f.reply({ evidence: elsewhere, recent: [applied] });
  expect(f.view().state.outcome).toBeUndefined();
  expect(f.view().state.notice).toBe("unconfirmed");
  f.focus();
  await f.reply({ evidence: elsewhere });
  f.view().act("apply");
  await f.reply({ decision: applied });
  await f.reply({ evidence: { ...elsewhere, slim: { status: "bound", presetName: "fast" }, roles: roles(policy, "gpt-led") },
    recent: [applied] });
  expect(f.view().state.outcome).toEqual(applied);
  expect(f.view().state.uncertain).toBeUndefined();
  // Boundaries are inside the contract.
  const wide = withLed(full);
  f.focus();
  await f.reply({ policy: { ...wide, rules: Array(64).fill(policy.rules[0]) }, evidence: observing("gpt-led", wide) });
  expect(f.view().state.status?.policy?.rules).toHaveLength(64);
  expect(f.view().state.status?.evidence.roles).toHaveLength(16);
  expect(f.view().state.blocked).toEqual({});
  f.focus();
  await f.reply({ policy: { ...policy, rules: [] }, evidence: observing("default") });
  expect(f.view().state.status?.evidence.target?.preset).toBe("default");
  expect(f.view().state.blocked).toEqual({});
});

test("a stale or pending readback confirms no auto write, on or off", async () => {
  const staleEvidence: StatusEvidence = { ...observing(), apply: { eligible: false, reason: "stale" } };
  const cases: Array<[boolean, "on" | "off", object]> = [
    [false, "on", { enabled: true, decision: mode(true), evidence: staleEvidence }],
    [true, "off", { enabled: false, decision: mode(false), evidence: staleEvidence }],
    // Pending forces the displayed setting; matching it confirms nothing.
    [true, "off", { enabled: false, decision: { ...mode(false), reason: "setting pending" }, evidence: withheld("stale") }],
  ];
  for (const [start, action, readback] of cases) {
    const f = fixture();
    f.focus();
    await f.reply(start ? { enabled: true, decision: mode(true) } : {});
    expect(f.view().state.blocked).toEqual({});
    f.view().act(action);
    await f.reply({ enabled: !start, decision: mode(!start, "unchanged") });
    await f.reply(readback);
    const state = f.view().state;
    expect(state.outcome).toBeUndefined();
    expect(state.uncertain).toBe(true);
    expect(state.notice).toBe("unconfirmed");
    expect(state.blocked).toEqual(all("unconfirmed"));
    expect(state.status?.enabled).toBe(!start);
    expect(f.calls.map(c => c.method)).toEqual(["status", "auto", "status"]);
    // A later verified refresh, and only it, re-offers gestures.
    f.focus();
    await f.reply({ enabled: !start, decision: mode(!start) });
    expect(f.view().state.blocked).toEqual({});
    expect(f.view().state.uncertain).toBeUndefined();
    expect(f.view().state.notice).toBeUndefined();
  }
});

test("a preview contradicting verified status drops that status and keeps its outcome", async () => {
  const childDefault: StatusEvidence = { ...observing("default"), session: "child" };
  const unboundChild: StatusEvidence = { ...childDefault, slim: { status: "unbound" }, roles: null,
    apply: { eligible: false, reason: "unbound child" } };
  const f = fixture();
  f.focus();
  await f.reply({ evidence: childDefault });
  expect(f.view().state.blocked).toEqual({});
  const holdUnbound = { at: 2, result: "hold", reason: "child unbound" } as const;
  f.view().act("preview");
  await f.reply({ decision: holdUnbound });
  const dropped = f.view().state;
  expect(dropped.status).toBeUndefined();
  expect(dropped.outcome).toEqual(holdUnbound);
  expect(dropped.notice).toBe("unverified");
  expect(dropped.blocked).toEqual(all("unverified"));
  expect(dropped.uncertain).toBeUndefined();
  expect(f.calls.map(c => c.method)).toEqual(["status", "preview"]);
  for (const action of ["preview", "on", "off", "apply"] as const) f.view().act(action);
  expect(f.calls).toHaveLength(2);
  f.focus();
  await f.reply({ evidence: unboundChild });
  expect(f.view().state.status?.evidence).toEqual(unboundChild);
  expect(f.view().state.blocked).toEqual({ apply: "unbound child" });

  const rootUnbound: StatusEvidence = { ...observing(), slim: { status: "unbound" }, roles: null };
  const cases: Array<[string, StatusEvidence, Decision, object?]> = [
    ["target moved", rootUnbound, { at: 2, result: "selected", reason: "fallback", preset: "default" }],
    ["selected after verified unchanged", observing(), { ...applied, result: "selected" }],
    ["unchanged without proof", rootUnbound, { ...applied, result: "unchanged" }],
    ["evidence mismatch after verified", observing(), { at: 2, result: "failed", reason: "evidence mismatch" }],
    ["policy hold after verified target", observing(), { at: 2, result: "hold", reason: "quota unavailable" }],
    ["setting changed", rootUnbound, { ...applied, result: "selected" }, { enabled: true }],
  ];
  for (const [name, evidence, decision, extra = {}] of cases) {
    const g = fixture();
    g.focus();
    await g.reply({ evidence });
    expect([name, g.view().state.blocked]).toEqual([name, {}]);
    g.view().act("preview");
    await g.reply({ ...extra, decision });
    const state = g.view().state;
    expect([name, state.status]).toEqual([name, undefined]);
    expect([name, state.outcome]).toEqual([name, decision]);
    expect([name, state.notice]).toEqual([name, "unverified"]);
    expect([name, state.blocked]).toEqual([name, all("unverified")]);
    expect([name, g.calls.map(c => c.method)]).toEqual([name, ["status", "preview"]]);
  }
});

test("a preview that agrees with verified status preserves that status, with no extra RPC", async () => {
  const rootUnbound: StatusEvidence = { ...observing(), slim: { status: "unbound" }, roles: null };
  const elsewhere: StatusEvidence = { ...observing(), session: "child", slim: { status: "bound", presetName: "base" },
    roles: roles(policy, "gpt-led").map(item => item.role === "deep"
      ? { ...item, status: "mismatch" as const, observed: { model: deep.model, variant: deep.variant } }
      : { ...item, status: "missing" as const, observed: { model: null, variant: null } }) };
  const mismatched: StatusEvidence = { ...observing(), roles: differs(policy, "gpt-led"),
    apply: { eligible: false, reason: "evidence mismatch" } };
  const cases: Array<[string, StatusEvidence, Decision, object]> = [
    ["unbound root selected", rootUnbound, { ...applied, result: "selected" }, {}],
    ["proven unchanged", observing(), { ...applied, result: "unchanged" }, {}],
    ["child on another mapped preset selected", elsewhere, { ...applied, result: "selected" }, {}],
    ["evidence mismatch stays failed", mismatched, { at: 2, result: "failed", reason: "evidence mismatch" },
      { apply: "evidence mismatch" }],
  ];
  for (const [name, evidence, decision, blocked] of cases) {
    const f = fixture();
    f.focus();
    await f.reply({ evidence });
    const verified = f.view().state.status;
    f.view().act("preview");
    await f.reply({ decision });
    const state = f.view().state;
    expect([name, state.status]).toEqual([name, verified]);
    expect(state.status).toBe(verified);
    expect([name, state.outcome]).toEqual([name, decision]);
    expect([name, state.blocked]).toEqual([name, blocked]);
    expect([name, f.calls.map(c => c.method)]).toEqual([name, ["status", "preview"]]);
  }
});

test("an eligible child on another mapped preset must match that preset on every overlapping role", async () => {
  const onBase = (evidence: StatusEvidence): StatusEvidence => ({ ...evidence, session: "child",
    slim: { status: "bound", presetName: "base" } });
  const targetRoles = roles(policy, "gpt-led");
  const deepSeen = (seen: { model: string | null; variant: string | null } | null): RoleEvidence[] =>
    targetRoles.map(item => item.role !== "deep" && seen !== null ? item
      : { ...item, status: seen === null ? "missing" as const
          : seen.model === item.expected.model && seen.variant === item.expected.variant ? "match" as const : "mismatch" as const,
        observed: seen ?? { model: null, variant: null } });
  const accepted: Array<[string, object, object]> = [
    ["bound correct deep, target-only coordinator unshown",
      { evidence: { ...onBase(observing()), roles: deepSeen(deep) } }, {}],
    ["bound correct deep, target-only coordinator unreported",
      { evidence: { ...onBase(observing()), roles: targetRoles.map(item => item.role === "deep"
        ? { ...item, status: "mismatch" as const, observed: deep }
        : { ...item, status: "missing" as const, observed: { model: null, variant: null } }) } }, {}],
    ["ineligible evidence mismatch is stated, not eligibility",
      { evidence: { ...onBase(observing()), roles: deepSeen({ model: deep.model, variant: "high" }),
        apply: { eligible: false, reason: "evidence mismatch" } } }, { apply: "evidence mismatch" }],
    ["a root is not judged on the bound preset",
      { evidence: { ...observing(), slim: { status: "bound", presetName: "base" },
        roles: deepSeen({ model: deep.model, variant: "high" }) } }, {}],
  ];
  for (const [name, fields, blocked] of accepted) {
    const f = fixture();
    f.focus();
    await f.reply(fields);
    expect([name, f.view().state.status?.evidence]).toEqual([name, (fields as { evidence: StatusEvidence }).evidence]);
    expect([name, f.view().state.blocked]).toEqual([name, blocked]);
  }
  // The symmetric direction: bound to the GPT-led name, targeted at default.
  const ledDeep = led.roles.deep;
  const fastOnDefault: StatusEvidence = { ...observing("default"), session: "child",
    slim: { status: "bound", presetName: "fast" },
    roles: [{ ...roles(policy, "default")[0], status: "mismatch", observed: { model: ledDeep.model, variant: ledDeep.variant } }] };
  const f = fixture();
  f.focus();
  await f.reply({ evidence: fastOnDefault });
  expect(f.view().state.blocked).toEqual({});
  // Both teams naming coordinator: it overlaps too, and deep is mandatory in both directions.
  const bothOwn: Policy = { ...policy, presets: { default: { slim: "base",
    roles: { deep, coordinator: requirement("anthropic/claude-opus-4-6", "thinking") } }, "gpt-led": led } };
  const bothSeen = (seenDeep: { model: string; variant: string } | null,
    seenCoordinator: { model: string; variant: string } | null): RoleEvidence[] =>
    roles(bothOwn, "gpt-led").map(item => {
      const seen = item.role === "deep" ? seenDeep : seenCoordinator;
      return { ...item, status: seen === null ? "missing" as const
        : seen.model === item.expected.model && seen.variant === item.expected.variant ? "match" as const : "mismatch" as const,
        observed: seen ?? { model: null, variant: null } };
    });
  const bothEvidence = (seenDeep: { model: string; variant: string } | null,
    seenCoordinator: { model: string; variant: string } | null): StatusEvidence =>
    ({ ...observing("gpt-led", bothOwn), session: "child", slim: { status: "bound", presetName: "base" },
      roles: bothSeen(seenDeep, seenCoordinator) });
  const coordinatorRight = requirement("anthropic/claude-opus-4-6", "thinking");
  f.focus();
  await f.reply({ policy: bothOwn, evidence: bothEvidence(deep, coordinatorRight) });
  expect(f.view().state.blocked).toEqual({});
  for (const fields of [
    { evidence: onBase({ ...observing(), roles: deepSeen(null) }) },
    { evidence: onBase({ ...observing(), roles: deepSeen({ model: deep.model, variant: "high" }) }) },
    { evidence: onBase({ ...observing(), roles: deepSeen(ledDeep) }) },
    { evidence: { ...fastOnDefault, roles: roles(policy, "default") } },
    { policy: bothOwn, evidence: bothEvidence(null, coordinatorRight) },
    { policy: bothOwn, evidence: bothEvidence(deep, null) },
    { policy: bothOwn, evidence: bothEvidence(deep, { model: coordinatorRight.model, variant: "low" }) },
    { policy: bothOwn, evidence: bothEvidence(ledDeep, coordinatorRight) },
  ]) await refused(fixture(), fields);
});

test("time zones are proven by an Intl that refuses unknown zones; otherwise time rules fail closed", async () => {
  for (const zone of ["UTC", "Asia/Shanghai", "Etc/GMT+9"]) {
    const f = fixture();
    f.focus();
    await f.reply({ policy: zoned(zone) });
    const config = f.view().state.status?.policy;
    expect(config?.version === 2 && config.rules[0].time?.timeZone).toBe(zone);
    expect(f.view().state.blocked).toEqual({});
  }
  for (const zone of ["Trophilot/None", "Mars/Olympus"]) await refused(fixture(), { policy: zoned(zone) });
  // A quota rule needs no zone.
  const formatter = spyOn(Intl, "DateTimeFormat");
  try {
    // An Intl that accepts anything proves nothing about a zone.
    formatter.mockImplementation((() => ({})) as unknown as typeof Intl.DateTimeFormat);
    await refused(fixture(), { policy });
    await refused(fixture(), { policy: zoned("Trophilot/None") });
    for (const config of [unzoned, noRule]) {
      const f = fixture();
      f.focus();
      await f.reply({ policy: config, evidence: observing("default", config) });
      expect(f.view().state.status?.policy).toEqual(config);
      expect(f.view().state.blocked).toEqual({});
    }
    // An Intl that refuses everything refuses every time rule.
    formatter.mockImplementation((() => { throw new RangeError("private"); }) as unknown as typeof Intl.DateTimeFormat);
    await refused(fixture(), { policy });
    for (const config of [unzoned, noRule]) {
      const f = fixture();
      f.focus();
      await f.reply({ policy: config, evidence: observing("default", config) });
      expect(f.view().state.status?.policy).toEqual(config);
      expect(f.view().state.blocked).toEqual({});
    }
  } finally {
    formatter.mockRestore();
  }
});
