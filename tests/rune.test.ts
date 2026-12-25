// Synthetic, offline and end to end: the shipped window and controller, their
// real validator, and the registered backend handlers talk over a JSON wire
// that is copied, bounded and, where a case says so, altered in transit.
// Nothing here contacts a host, reads a user configuration or is live evidence.
import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { join } from "node:path";
import pkg from "../package.json";
import { setupControls, trophilotRpc } from "../src/controls";
import { DEFAULT_QUOTA_MAX_AGE_MS, QUOTA_RPC_ID } from "../src/quota";
import { parsePolicy, parsePresetConfig } from "../src/presets";
import { slimSessionPresetRpcID } from "../src/slim";

const folder = join(import.meta.dir, "..", "gui");
const sdk = join(import.meta.dir, "..", "node_modules/@opencode/plugin/gui-experimental");

async function readManifest() {
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
  expect(pkg.files).toContain("gui");
  const file = join(import.meta.dir, "..", pkg.exports["./gui-experimental"]);
  const manifest = Bun.TOML.parse(await Bun.file(file).text()) as Record<string, unknown>;
  expect(manifest).toEqual({
    id: "trophilot", name: "Trophilot", version: pkg.version, contract: "1.22",
    entry: "init.ts", capabilities: ["server-rpc"],
  });
  return manifest;
}

test("the package exposes one folder-confined window entry and requests only server-rpc", async () => {
  const manifest = await readManifest();
  const schema = await Bun.file(join(sdk, "plugin.schema.json")).json();
  expect(schema.title).toContain(`contract ${manifest.contract}`);
  expect(schema.properties.capabilities.items.enum).toContain("server-rpc");
  for (const [key, value] of Object.entries(manifest)) {
    const field = schema.properties[key];
    expect(field).toBeDefined();
    if (field.pattern) expect(String(value)).toMatch(new RegExp(field.pattern));
  }
  const parser = new Bun.Transpiler({ loader: "ts" });
  for (const file of new Bun.Glob("**/*.ts").scanSync(folder)) {
    const source = Bun.file(join(folder, file));
    expect(source.size).toBeLessThan(2 * 1024 * 1024);
    for (const { path } of parser.scanImports(await source.text())) {
      if (["@opencode/plugin", "@opencode/ui"].includes(path)) continue;
      expect(path).toMatch(/^\.\/[a-z]+\.ts$/);
      expect(await Bun.file(join(folder, path)).exists()).toBe(true);
    }
  }
});

// Synthetic loader: inject only the two host modules, without replacing the
// backend SDK in Bun's global module cache. This is not the Rune transpiler.
// The ui stub returns plain data so a rendered tree can be searched; a member
// the view adds later renders as a tagged node instead of throwing.
const uiStub = `export default new Proxy({
  col: (_, children) => children, row: (_, children) => children,
  text: text => text, divider: () => null, button: props => props,
}, { get(target, name) {
  return typeof name !== "string" ? undefined
    : name in target ? target[name] : (...args) => ({ node: name, args });
} })`;

async function loadGui(entry: string): Promise<any> {
  const build = await Bun.build({
    entrypoints: [join(folder, entry)],
    plugins: [{
      name: "synthetic-rune",
      setup(builder) {
        builder.onResolve({ filter: /^@opencode\/(plugin|ui)$/ }, ({ path }) => ({ path, namespace: "host" }));
        builder.onLoad({ filter: /.*/, namespace: "host" }, ({ path }) => ({
          loader: "js",
          contents: path.endsWith("plugin")
            ? "export default { defineWindow: setup => setup }"
            : uiStub,
        }));
      },
    }],
  });
  expect(build.success).toBe(true);
  const encoded = Buffer.from(await build.outputs[0].arrayBuffer()).toString("base64");
  return (await import(`data:text/javascript;base64,${encoded}`));
}

type Method = keyof typeof trophilotRpc.methods;
type Rpc = (id: string, method: Method, input: unknown, options: unknown) => Promise<unknown>;
/** What a host returns for one RPC: only `json.output` may reach panel state. */
type Envelope = { ok: boolean; status: number; text: string; error?: string; json: { output: any } };

// Only a button carries a key together with `disabled` and `loading`.
const isButton = (node: any) => typeof node?.key === "string"
  && typeof node.disabled === "boolean" && typeof node.loading === "boolean";

async function windowFixture(rpc: Rpc) {
  const setup = (await loadGui(String((await readManifest()).entry))).default;
  const route = { kind: "session", sessionId: "ses_panel", directory: "/synthetic", server: "sidecar" };
  const props = { ...route, width: 280, active: true, placement: "mobile" };
  let redraws = 0;
  let panel: any, reset!: () => void, dispose!: () => void;
  const ctx = {
    contract: "1.22", half: "window", id: "trophilot",
    CreateSignal: () => ({ Fire() { redraws++; } }),
    Disposing: { Connect(fn: () => void) { dispose = fn; return { Connected: true }; } },
    AddPanel(spec: unknown) { panel = spec; },
    services: {
      App: { Route: () => route, RouteChanged: { Connect(fn: () => void) { reset = fn; return { Connected: true }; } } },
      Sessions: { Routed: () => ({ id: route.sessionId, serverId: "local", directory: route.directory }) },
      Server: { RpcAsync: rpc },
    },
  };
  setup(ctx);
  expect(panel).toMatchObject({ launcher: true, mobile: { kind: "menu" }, id: "presets" });
  const nodes = () => [panel.render({}, props)].flat(Infinity).filter((node: any) => node !== null && node !== false);
  const buttons = () => nodes().filter(isButton);
  const button = (key: string) => buttons().find((node: any) => node.key === key)?.onPress as (() => void) | undefined;
  const offered = () => buttons().filter((node: any) => !node.disabled && typeof node.onPress === "function")
    .map((node: any) => node.key);
  // A gesture redraws when it starts and once more when its reply has settled.
  async function press(key: string) {
    const before = redraws;
    button(key)!();
    expect(redraws).toBe(before + 1);
    for (let i = 0; i < 500 && redraws < before + 2; i++) await Bun.sleep(0);
    expect(redraws).toBe(before + 2);
  }
  return { panel, props, nodes, buttons, button, offered, press, reset, dispose, redraws: () => redraws,
    reload(overrides: object) { setup({ ...ctx, ...overrides }); return panel; } };
}

test("window panel navigation, route change, close and disposal fence captured handlers", async () => {
  const calls: string[] = [];
  const { panel, props, nodes, button, reset, dispose, redraws, reload } = await windowFixture(async (_, method) => {
    calls.push(method);
    throw Error("private host error");
  });
  // A handler captured before the panel is fenced still exists; it must be inert.
  const refresh = () => button("refresh") as () => void;
  const old = refresh();
  reset();
  expect(redraws()).toBe(1);
  old();
  const closed = refresh();
  panel.onClose(props);
  closed();
  expect(calls).toEqual([]);
  panel.onFocus(props);
  await Bun.sleep(0);
  expect(calls).toEqual(["status"]);
  expect(JSON.stringify(nodes())).not.toContain("private");
  const stale = refresh();
  dispose();
  stale();
  panel.onFocus(props);
  expect(calls).toEqual(["status"]);
  const before = redraws();
  reset();
  expect(redraws()).toBe(before);
  for (const overrides of [{ services: {} }, { contract: "1.24" }, { CreateSignal: () => ({}) },
    { Disposing: { Connect: () => ({ Connected: false }) } }]) {
    const fallback = reload(overrides);
    expect(fallback.render({}, props)).toContain("compatible");
    expect(fallback.onFocus).toBeUndefined();
  }
  expect(reload({ contract: "1.23" }).onFocus).toBeFunction();
  const broken = reload({ CreateSignal: () => ({ Fire() { throw Error("private"); } }) });
  broken.onFocus(props);
  await Bun.sleep(0);
  expect(broken.render({}, props)).toContain("compatible");
  broken.onFocus(props);
  expect(calls).toEqual(["status", "status"]);
});

type Team = Record<string, { model: string; variant: string }>;
const glm: Team = { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } };
const gpt: Team = {
  deep: { model: "openai/gpt-5.2", variant: "high" },
  coordinator: { model: "openai/gpt-5.2", variant: "high" },
};
/** The team the synthetic Slim peer binds for each mapped name. */
const catalog: Record<string, Team> = {
  base: glm, fast: gpt, "custom-default": glm,
  default: { deep: gpt.deep, designer: gpt.deep, fixer: glm.deep },
  "opencode-go": { deep: { model: "opencode-go/muse", variant: "max" }, designer: glm.deep, fixer: gpt.deep },
  zhipu: { deep: glm.deep, designer: glm.deep, fixer: glm.deep },
};
/** The session's own model. No control here may change it. */
const native = { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" };
const SESSION = "ses_panel";
const KEY = `trophilot.v1.auto.${SESSION}`;
const gestures = ["preview", "on", "off", "apply"] as const;
const utcWindow = { timeZone: "UTC", start: 540, end: 1020 };
const legacy = {
  version: 1, auto: false, allowedPresets: ["base", "fast"],
  rules: [{ preset: "fast", time: utcWindow }],
};

function v2(change: Record<string, unknown> = {}) {
  return {
    version: 2, auto: false,
    presets: { default: { slim: "base", roles: glm }, "gpt-led": { slim: "fast", roles: gpt } },
    rules: [{ preset: "gpt-led", time: utcWindow }],
    ...change,
  };
}

/** A policy as the backend publishes it after parsing. */
const published = (change: Record<string, unknown> = {}) =>
  ({ ...v2(change), maxAgeMs: DEFAULT_QUOTA_MAX_AGE_MS, fallback: "default" });

interface Scenario {
  /** A policy document, object or JSONC text. The shipped parser decides. */
  config?: unknown;
  session?: { parentID?: string };
  /** A binding Slim already reports for the session. */
  binding?: { preset: string; team?: Team };
  /** An explicit session override already stored. */
  auto?: boolean;
  /** A host that alters a reply in transit. */
  tamper?: (method: Method, envelope: Envelope) => void;
  /** Runs inside the peer's apply, after the binding lands: a clock race. */
  onApply?: (clock: { now: number }) => void;
}

let controllerModule: Promise<any> | undefined;

async function harness(scenario: Scenario = {}) {
  const clock = { now: Date.UTC(2026, 11, 23, 12) };
  const storage = new Map<string, boolean>(scenario.auto ? [[KEY, true]] : []);
  const applied: { sessionID: string; presetName: string }[] = [];
  const peers: ("read" | "apply")[] = [];
  const peerIds: string[] = [];
  const switched: unknown[][] = [];
  const hooks = new Map<string, (event: any) => unknown>();
  const sessions = new Map<string, { model: typeof native; parentID?: string }>(
    [[SESSION, { model: native, ...scenario.session }]]);
  const bindings = new Map<string, { preset: string; team?: Team }>();
  if (scenario.binding) bindings.set(SESSION, scenario.binding);
  const register = async () => ({ async dispose() {} });
  type Handler = (input: any, context: { signal: AbortSignal }) => Promise<unknown>;
  let handlers!: Record<Method, Handler>;
  // The Slim peer reports, and never decides: a session's binding and its team.
  const slimState = (sessionID: string) => {
    const binding = bindings.get(sessionID);
    if (!binding) return { sessionID, status: "unbound", presetName: null, affects: "future-children-only" };
    return {
      sessionID, status: "bound", presetName: binding.preset, selection: "explicit",
      affects: "future-children-only",
      ...(binding.team ? { team: {
        agentModels: Object.fromEntries(Object.entries(binding.team).map(([role, need]) => [role, need.model])),
        agentVariants: Object.fromEntries(Object.entries(binding.team).map(([role, need]) => [role, need.variant])),
        inheritance: {},
      } } : {}),
    };
  };
  const ctx = {
    session: {
      hook: async (name: string, callback: (event: any) => unknown) => {
        hooks.set(name, callback);
        return register();
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions.get(sessionID);
        if (!info) throw Error("private session error");
        return { id: sessionID, ...info };
      },
      switchModel: async (...args: unknown[]) => { switched.push(args); throw Error("private switch"); },
    },
    command: { transform: register },
    tool: {
      transform: register,
      hook: async (name: string, callback: (event: any) => unknown) => {
        hooks.set(name, callback);
        return register();
      },
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: boolean) => { storage.set(key, value); },
    },
    // Like the host client, `rpc(definition)` returns its methods at once.
    rpc: Object.assign((definition: { id: string }) => {
      peerIds.push(definition.id);
      return {
        async read({ sessionID }: { sessionID: string }) {
          peers.push("read");
          return slimState(sessionID);
        },
        async apply(input: { sessionID: string; presetName: string }) {
          peers.push("apply");
          applied.push({ ...input });
          bindings.set(input.sessionID, { preset: input.presetName, team: catalog[input.presetName] });
          scenario.onApply?.(clock);
          return slimState(input.sessionID);
        },
      };
    }, {
      async register(definition: unknown, callbacks: typeof handlers) {
        expect(definition).toBe(trophilotRpc);
        handlers = callbacks;
        return register();
      },
    }),
  } as unknown as Plugin.Context;
  const text = typeof scenario.config === "string" ? scenario.config : JSON.stringify(scenario.config ?? v2());
  const dispose = await setupControls(ctx, () => parsePolicy(text), {
    now: () => clock.now, schedule: () => () => {},
  });

  // The wire: the panel's JSON reaches the registered handler only as a
  // correlated request of the shipped definition, and the handler's result
  // reaches the panel only as JSON inside a host envelope.
  const calls: Method[] = [];
  const inputs: Record<string, unknown>[] = [];
  const options: unknown[] = [];
  const ids: string[] = [];
  const faults: string[] = [];
  const wire: Rpc = async (id, method, input, requestOptions) => {
    calls.push(method);
    inputs.push(input as Record<string, unknown>);
    options.push(requestOptions);
    const schema = trophilotRpc.methods[method];
    const request = schema.input.safeParse(JSON.parse(JSON.stringify(input)));
    if (id !== trophilotRpc.id || !request.success || !request.data.requestID) {
      faults.push(method);
      throw Error("private wire fault");
    }
    ids.push(request.data.requestID);
    const result = await handlers[method](request.data, { signal: new AbortController().signal });
    const envelope: Envelope = {
      ok: true, status: 200, text: "private host text",
      json: JSON.parse(JSON.stringify({ output: schema.output.parse(result) })),
    };
    scenario.tamper?.(method, envelope);
    return envelope;
  };

  const route = { kind: "session", sessionId: SESSION, directory: "/synthetic", server: "sidecar" };
  const props = { ...route, width: 280, active: true, placement: "mobile" };
  // The shipped controller and validator, without the view.
  controllerModule ??= loadGui("controller.ts");
  const controller = (await controllerModule).createController({
    contract: "1.22",
    services: {
      App: { Route: () => route },
      Sessions: { Routed: () => ({ id: SESSION, serverId: "local", directory: route.directory }) },
      Server: { RpcAsync: wire },
    },
  }, () => {});
  const state = () => controller.snapshot(props).state;
  async function act(action: string) {
    controller.snapshot(props).act(action);
    for (let i = 0; i < 500 && state().pending; i++) await Bun.sleep(0);
    expect(state().pending).toBeUndefined();
    return state() as any;
  }
  // A trusted caller reaching the registered handler directly.
  let directs = 0;
  const direct = (method: Method, extra: Record<string, unknown> = {}) =>
    handlers[method]({ sessionID: SESSION, requestID: `direct-${++directs}`, ...extra },
      { signal: new AbortController().signal });

  function invariants() {
    expect(faults).toEqual([]);
    expect(ids.length === calls.length && ids.every(id => /^[A-Za-z0-9-]{1,64}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    // Slim's session-preset RPC is the backend's only peer, and never the panel's.
    expect(new Set(peerIds)).toEqual(new Set(peers.length ? [slimSessionPresetRpcID] : []));
  }

  return { clock, storage, applied, peers, peerIds, switched, hooks, calls, inputs, options, state, act, direct,
    window: () => windowFixture(wire), invariants, dispose };
}

async function withHarness(scenario: Scenario | undefined, run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const h = await harness(scenario);
  try {
    await run(h);
  } finally {
    await h.dispose();
  }
}

const unverified = Object.fromEntries(gestures.map(action => [action, "unverified"]));
const unconfirmed = Object.fromEntries(gestures.map(action => [action, "unconfirmed"]));
const invalid = Object.fromEntries(gestures.map(action => [action, "invalid configuration"]));

const evening = {
  id: "evening", enabled: true, when: { id: "time", type: "time-range", start: "18:00", end: "24:00" },
  then: { type: "select", preset: "opencode-go" },
};
function v3(rules: unknown[] = [evening]) {
  return {
    version: 3, timeZone: "Asia/Shanghai", rules, fallback: { type: "select", preset: "zhipu" },
    presets: Object.fromEntries(["default", "opencode-go", "zhipu"].map(slim => [slim, { slim, roles: catalog[slim] }])),
  };
}

test("team wire: prove the child's own binding, preview, re-evaluate on Apply and read back v3 Auto", async () => {
  await withHarness({ config: v3(), session: { parentID: "parent" },
    binding: { preset: "default", team: catalog.default } }, async h => {
    const first = await h.act("refresh");
    expect(first.status.evidence.team).toEqual({
      rule: { id: "evening", action: "select", preset: "opencode-go" }, unknown: [], authorized: true, task: "none",
    });
    expect(first.blocked).toEqual({});
    expect((await h.act("preview")).outcome).toMatchObject({ result: "selected", preset: "opencode-go" });
    expect(h.applied).toEqual([]);
    h.clock.now += 5 * 3600_000; // 01:00 Shanghai: not the preview's target
    const result = await h.act("apply");
    expect(result.outcome).toMatchObject({ result: "applied", reason: "fallback", preset: "zhipu" });
    expect(result.status.evidence.team).toEqual({ rule: null, unknown: [], authorized: true, task: "none" });
    expect(result.status.evidence.roles.map((r: any) => [r.role, r.status]))
      .toEqual([["deep", "match"], ["designer", "match"], ["fixer", "match"]]);
    expect((await h.act("apply")).outcome.result).toBe("unchanged");
    for (const enabled of [true, false]) {
      const state = await h.act(enabled ? "on" : "off");
      expect(state.notice).toBeUndefined();
      expect(state.status.enabled).toBe(enabled);
      expect([...h.storage]).toEqual([[`trophilot.v3.auto.${SESSION}`, enabled]]);
    }
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "zhipu" }]);
    expect(h.switched).toEqual([]);
    expect(h.inputs.map(i => Object.keys(i).sort().join())).toEqual(h.calls.map(m =>
      m === "auto" ? "enabled,requestID,sessionID" : "requestID,sessionID"));
    h.invariants();
  });
});

test("team wire: a missing quota peer leaves a bounded gap, never a writable recommendation", async () => {
  const gap = { id: "low", enabled: true, when: { id: "quota", type: "remaining", op: "lt", value: 20,
    source: { provider: "zhipu", period: "five_hour" } }, then: { type: "select", preset: "default" } };
  for (const [hold, rules] of [
    ["condition unknown", [gap]], ["earlier unknown", [gap, evening]],
    ["observed", [gap, { ...evening, then: { type: "observe" } }]],
  ] as const) {
    await withHarness({ config: v3([...rules]) }, async h => {
      const first = await h.act("refresh");
      expect(first.status.evidence).toMatchObject({ target: null, hold, team: {
        authorized: false, unknown: [{ ruleId: "low", nodeIds: ["quota"] }],
      } });
      expect(first.blocked).toEqual({ apply: "no target" });
      await h.act("apply");
      const preview = await h.act("preview");
      expect(preview.outcome).toMatchObject({ result: "hold", reason: hold });
      expect(preview.notice).toBeUndefined();
      expect(h.calls).toEqual(["status", "preview"]);
      expect(new Set(h.peerIds)).toEqual(new Set([QUOTA_RPC_ID, slimSessionPresetRpcID]));
      expect(h.applied).toEqual([]);
    });
  }
});

test("team wire: stale status withholds all writes; pending settings withhold every action but Refresh", async () => {
  for (const pending of [false, true]) {
    await withHarness({ config: v3(), tamper(method, envelope) {
      if (method !== "status") return;
      const { evidence, decision } = envelope.json.output;
      evidence.apply = { eligible: false, reason: "stale" };
      if (pending) {
        decision.reason = "setting pending";
        Object.assign(evidence, { target: null, team: null, slim: { status: "unavailable" } });
      }
    } }, async h => {
      const state = await h.act("refresh");
      expect(state.blocked).toEqual(pending ? Object.fromEntries(gestures.map(a => [a, "setting pending"]))
        : { apply: "stale", on: "stale", off: "stale" });
      for (const action of ["apply", "on", "off"]) await h.act(action);
      expect(h.calls).toEqual(["status"]);
      expect(h.storage.size).toBe(0);
      expect(h.applied).toEqual([]);
    });
  }
});

test("team wire: mixed action history or a changed readback never confirms a write", async () => {
  for (const fault of ["history", "session", "request", "policy", "proof", "stale", "receipt", "reason"]) {
    let writing = false;
    await withHarness({ config: v3(), tamper(method, envelope) {
      const out = envelope.json.output;
      if (method === "applyOnce" || method === "auto") {
        writing = true;
        if (fault === "history") out.recent.push({ at: 1, result: "applied", preset: "gpt-led", reason: "rule matched" });
        if (fault === "reason") out.decision.reason = out.recent[0].reason = "fallback";
      } else if (writing && method === "status") {
        if (fault === "session") out.sessionID = "other";
        if (fault === "request") out.requestID = "other";
        if (fault === "policy") out.policy.maxAgeMs++;
        if (fault === "proof") out.evidence.team.authorized = false;
        if (fault === "stale") out.evidence.apply = { eligible: false, reason: "stale" };
        if (fault === "receipt") out.recent = [];
      }
    } }, async h => {
      await h.act("refresh");
      const state = await h.act(["stale", "receipt", "session"].includes(fault) ? "on" : "apply");
      expect([fault, state.notice, state.outcome]).toEqual([fault, "unconfirmed", undefined]);
      expect(state.blocked).toEqual(unconfirmed);
      const count = h.calls.length;
      for (const action of gestures) await h.act(action);
      expect(h.calls.length).toBe(count);
    });
  }
});

test("real wire: one verified status unlocks preview, apply once and auto for the routed session", async () => {
  await withHarness(undefined, async h => {
    expect(h.state()).toMatchObject({ available: true, blocked: unverified });
    expect(h.state().status).toBeUndefined();
    for (const action of gestures) await h.act(action);
    expect(h.calls).toEqual([]);

    const first = await h.act("refresh");
    expect(h.calls).toEqual(["status"]);
    expect(h.options).toEqual([{ server: "local", directory: "/synthetic", timeout: 30 }]);
    const status = first.status;
    expect(status).toMatchObject({
      enabled: false, decision: { at: h.clock.now, result: "hold", reason: "auto disabled" }, recent: [],
    });
    expect(status.policy).toEqual(published());
    // Three separate facts: the session's own model, the policy target and
    // the binding future children would inherit. None implies another.
    expect(status.evidence).toEqual({
      session: "root", model: native, slim: { status: "unbound" }, roles: null,
      target: { preset: "gpt-led", reason: "rule matched", slim: "fast" }, hold: null, apply: { eligible: true },
    });
    expect(first.blocked).toEqual({});

    const preview = await h.act("preview");
    expect(preview.outcome).toEqual({ at: h.clock.now, result: "selected", reason: "rule matched", preset: "gpt-led" });
    expect(preview.status).toBe(status);
    expect(h.calls).toEqual(["status", "preview"]);
    expect(h.applied).toEqual([]);
    expect(h.storage.size).toBe(0);

    const applied = await h.act("apply");
    expect(h.calls).toEqual(["status", "preview", "applyOnce", "status"]);
    expect(applied.outcome).toEqual({ at: h.clock.now, result: "applied", reason: "rule matched", preset: "gpt-led" });
    expect(applied).toMatchObject({ blocked: {}, status: { enabled: false, recent: [applied.outcome] } });
    expect(applied.notice).toBeUndefined();
    expect(applied.uncertain).toBeUndefined();
    // Proof is the mapped name and every critical role's exact model and variant.
    expect(applied.status.evidence).toEqual({
      session: "root", model: native, slim: { status: "bound", presetName: "fast" },
      roles: [
        { role: "deep", status: "match", expected: gpt.deep, observed: gpt.deep },
        { role: "coordinator", status: "match", expected: gpt.coordinator, observed: gpt.coordinator },
      ],
      target: { preset: "gpt-led", reason: "rule matched", slim: "fast" }, hold: null, apply: { eligible: true },
    });
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "fast" }]);
    // status, preview, the pre-read, the write, the independent readback, fresh status.
    expect(h.peers).toEqual(["read", "read", "read", "apply", "read", "read"]);

    // The proof holds, so a second gesture re-reads and writes nothing.
    const again = await h.act("apply");
    expect(again.outcome).toEqual({ at: h.clock.now, result: "unchanged", reason: "rule matched", preset: "gpt-led" });
    expect(h.applied.length).toBe(1);

    const on = await h.act("on");
    expect(on.outcome).toEqual({ at: h.clock.now, result: "unchanged", reason: "auto enabled" });
    expect(on.status).toMatchObject({ enabled: true, decision: { result: "hold", reason: "auto enabled" } });
    expect(h.storage.get(KEY)).toBe(true);
    const off = await h.act("off");
    expect(off.outcome).toEqual({ at: h.clock.now, result: "unchanged", reason: "auto disabled" });
    expect(h.storage.get(KEY)).toBe(false);
    expect([...h.storage.keys()]).toEqual([KEY]);

    expect(h.calls).toEqual(["status", "preview", "applyOnce", "status", "applyOnce", "status", "auto", "status", "auto", "status"]);
    // The only inputs the methods accept: scope, correlation and the setting.
    expect(h.inputs.map(input => Object.keys(input).sort().join())).toEqual(h.calls.map(method =>
      method === "auto" ? "enabled,requestID,sessionID" : "requestID,sessionID"));
    // The session's own model is not switched by any gesture.
    expect(h.switched).toEqual([]);
    expect(JSON.stringify(h.state())).not.toContain("private");
    h.invariants();
  });
});

test("an unbound child is never written: not by the panel, a direct call or a prompt wake", async () => {
  await withHarness({ session: { parentID: "ses_parent" }, auto: true }, async h => {
    const at = h.clock.now;
    const { status, blocked } = await h.act("refresh");
    expect(status).toMatchObject({ enabled: true, decision: { result: "hold", reason: "auto enabled" } });
    expect(status.evidence).toMatchObject({
      session: "child", model: native, slim: { status: "unbound" }, roles: null,
      target: { preset: "gpt-led", reason: "rule matched", slim: "fast" },
      apply: { eligible: false, reason: "unbound child" },
    });
    expect(blocked).toEqual({ apply: "unbound child" });
    await h.act("apply");
    expect(h.calls).toEqual(["status"]);
    expect((await h.act("preview")).outcome).toEqual({ at, result: "hold", reason: "child unbound" });
    expect(await h.direct("applyOnce")).toMatchObject({ decision: { at, result: "hold", reason: "child unbound" } });
    // Auto is on, so a prompt or a subagent task wakes the session. Each wake
    // re-reads the child's own binding, and still nothing is written. An
    // unrelated tool wakes nothing.
    const reads = h.peers.length;
    await h.hooks.get("prompt")!({ sessionID: SESSION });
    await h.hooks.get("execute.before")!({ tool: "task", sessionID: SESSION });
    await h.hooks.get("execute.before")!({ tool: "subagent", sessionID: SESSION });
    await h.hooks.get("execute.before")!({ tool: "bash", sessionID: SESSION });
    expect(h.peers.slice(reads)).toEqual(["read", "read", "read"]);
    expect(h.applied).toEqual([]);
    expect(h.storage.get(KEY)).toBe(true);
    expect([...new Set(h.peers)]).toEqual(["read"]);
    h.invariants();
  });
});

test("a session whose parent ID names itself is invalid and is never written", async () => {
  await withHarness({ session: { parentID: SESSION } }, async h => {
    const at = h.clock.now;
    const { status, blocked } = await h.act("refresh");
    expect(status.evidence).toEqual({
      session: "invalid", model: null, slim: { status: "unavailable" }, roles: null,
      target: null, hold: null, apply: { eligible: false, reason: "invalid" },
    });
    expect(blocked).toEqual(Object.fromEntries(gestures.map(action => [action, "invalid session"])));
    await h.act("apply");
    expect(h.calls).toEqual(["status"]);
    expect((await h.act("preview")).outcome).toBeUndefined();
    expect(await h.direct("applyOnce")).toMatchObject({ decision: { at, result: "hold", reason: "invalid session" } });
    expect(await h.direct("preview")).toMatchObject({ decision: { at, result: "hold", reason: "invalid session" } });
    expect(h.applied).toEqual([]);
    expect(h.peers).toEqual([]);
    h.invariants();
  });
});

test("a child bound to a preset the policy does not map is not this session's to change", async () => {
  await withHarness({ session: { parentID: "ses_parent" }, binding: { preset: "other" } }, async h => {
    const at = h.clock.now;
    const { status, blocked } = await h.act("refresh");
    expect(status.evidence).toMatchObject({
      session: "child", slim: { status: "bound", presetName: "other" },
      roles: [
        { role: "deep", status: "missing", observed: { model: null, variant: null } },
        { role: "coordinator", status: "missing", observed: { model: null, variant: null } },
      ],
      target: { preset: "gpt-led", reason: "rule matched", slim: "fast" },
      apply: { eligible: false, reason: "child bound" },
    });
    expect(blocked).toEqual({ apply: "child bound" });
    await h.act("apply");
    expect(h.calls).toEqual(["status"]);
    expect((await h.act("preview")).outcome).toEqual({ at, result: "hold", reason: "child bound" });
    expect(await h.direct("applyOnce")).toMatchObject({ decision: { at, result: "hold", reason: "child bound" } });
    expect(h.applied).toEqual([]);
    expect([...new Set(h.peers)]).toEqual(["read"]);
    h.invariants();
  });
});

test("a child bound to the mapped name with its exact team is proven, so a gesture writes nothing", async () => {
  await withHarness({ session: { parentID: "ses_parent" }, binding: { preset: "fast", team: gpt } }, async h => {
    const { status, blocked } = await h.act("refresh");
    expect(status.evidence).toMatchObject({
      session: "child", slim: { status: "bound", presetName: "fast" }, apply: { eligible: true },
    });
    expect(status.evidence.roles.map((role: any) => role.status)).toEqual(["match", "match"]);
    expect(blocked).toEqual({});
    const applied = await h.act("apply");
    expect(applied.outcome).toMatchObject({ result: "unchanged", reason: "rule matched", preset: "gpt-led" });
    expect(h.calls).toEqual(["status", "applyOnce", "status"]);
    expect(h.applied).toEqual([]);
    h.invariants();
  });
});

test("a child bound to a mapped name without that preset's exact team is never written", async () => {
  const cases = [
    ["the target's name with a wrong variant", { preset: "fast", team: { deep: { model: "openai/gpt-5.2", variant: "low" }, coordinator: gpt.coordinator } }],
    ["the other mapped name with a wrong variant", { preset: "base", team: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "high" } } }],
  ] as const;
  for (const [label, binding] of cases) {
    await withHarness({ session: { parentID: "ses_parent" }, binding }, async h => {
      const at = h.clock.now;
      const { status, blocked } = await h.act("refresh");
      expect({ label, blocked }).toEqual({ label, blocked: { apply: "evidence mismatch" } });
      expect({ label, apply: status.evidence.apply }).toEqual({ label, apply: { eligible: false, reason: "evidence mismatch" } });
      await h.act("apply");
      expect(h.calls).toEqual(["status"]);
      expect((await h.act("preview")).outcome).toEqual({ at, result: "failed", reason: "evidence mismatch" });
      expect(await h.direct("applyOnce")).toMatchObject({ decision: { at, result: "failed", reason: "evidence mismatch" } });
      expect(h.applied).toEqual([]);
      expect([...new Set(h.peers)]).toEqual(["read"]);
      h.invariants();
    });
  }
});

test("a child bound to the other mapped preset with its exact team is proved, so it may switch to the target", async () => {
  await withHarness({ session: { parentID: "ses_parent" }, binding: { preset: "base", team: glm } }, async h => {
    const { status, blocked } = await h.act("refresh");
    expect(status.evidence).toMatchObject({
      session: "child", slim: { status: "bound", presetName: "base" },
      target: { preset: "gpt-led", reason: "rule matched", slim: "fast" }, apply: { eligible: true },
    });
    expect(blocked).toEqual({});
    const applied = await h.act("apply");
    expect(applied.outcome).toMatchObject({ result: "applied", reason: "rule matched", preset: "gpt-led" });
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "fast" }]);
    expect(applied.status.evidence).toMatchObject({
      session: "child", model: native, slim: { status: "bound", presetName: "fast" },
      target: { preset: "gpt-led", reason: "rule matched", slim: "fast" }, apply: { eligible: true },
    });
    expect(h.switched).toEqual([]);
    h.invariants();
  });
});

test("a binding to the target's mapped name proves nothing without every exact critical role", async () => {
  const cases = [
    ["a wrong variant", { preset: "fast", team: { deep: { model: "openai/gpt-5.2", variant: "low" }, coordinator: gpt.coordinator } },
      { status: "mismatch", observed: { model: "openai/gpt-5.2", variant: "low" } }],
    ["no team reported", { preset: "fast" }, { status: "missing", observed: { model: null, variant: null } }],
  ] as const;
  for (const [label, binding, deep] of cases) {
    await withHarness({ binding }, async h => {
      const at = h.clock.now;
      const { status, blocked } = await h.act("refresh");
      expect({ label, evidence: status.evidence }).toMatchObject({ label, evidence: {
        session: "root", model: native, slim: { status: "bound", presetName: "fast" },
        target: { preset: "gpt-led", reason: "rule matched", slim: "fast" },
        apply: { eligible: false, reason: "evidence mismatch" },
      } });
      expect({ label, deep: status.evidence.roles.find((role: any) => role.role === "deep") })
        .toMatchObject({ label, deep: { expected: gpt.deep, ...deep } });
      expect({ label, blocked }).toEqual({ label, blocked: { apply: "evidence mismatch" } });
      await h.act("apply");
      expect(h.calls).toEqual(["status"]);
      expect((await h.act("preview")).outcome).toEqual({ at, result: "failed", reason: "evidence mismatch" });
      expect(await h.direct("applyOnce")).toMatchObject({ decision: { at, result: "failed", reason: "evidence mismatch" } });
      expect(h.applied).toEqual([]);
      expect([...new Set(h.peers)]).toEqual(["read"]);
      h.invariants();
    });
  }
});

test("gpt-led is reached only by a rule that matches; without one only default is ever decided", async () => {
  await withHarness({ config: v2({ rules: [] }) }, async h => {
    const first = await h.act("refresh");
    expect(first.status.evidence.target).toEqual({ preset: "default", reason: "fallback", slim: "base" });
    expect(first.blocked).toEqual({});
    expect((await h.act("preview")).outcome)
      .toEqual({ at: h.clock.now, result: "selected", reason: "fallback", preset: "default" });
    const applied = await h.act("apply");
    expect(applied.outcome).toEqual({ at: h.clock.now, result: "applied", reason: "fallback", preset: "default" });
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "base" }]);
    for (const now of [Date.UTC(2026, 11, 23, 9), Date.UTC(2026, 11, 23, 12), Date.UTC(2026, 11, 23, 23, 30),
      Date.UTC(2026, 11, 27, 3, 15)]) {
      h.clock.now = now;
      expect(await h.direct("preview"))
        .toMatchObject({ decision: { result: "unchanged", reason: "fallback", preset: "default" } });
    }
    expect(h.applied.length).toBe(1);
    h.invariants();
  });
});

test("the logical default's pinned GLM deep role maps to an arbitrary Slim preset name", async () => {
  const config = v2({
    rules: [],
    presets: { default: { slim: "custom-default", roles: glm }, "gpt-led": { slim: "fast", roles: gpt } },
  });
  await withHarness({ config }, async h => {
    const first = await h.act("refresh");
    expect(first.status.evidence.target).toEqual({ preset: "default", reason: "fallback", slim: "custom-default" });
    const applied = await h.act("apply");
    expect(applied.outcome).toEqual({ at: h.clock.now, result: "applied", reason: "fallback", preset: "default" });
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "custom-default" }]);
    expect(applied.status.evidence).toMatchObject({
      model: native, slim: { status: "bound", presetName: "custom-default" },
      target: { preset: "default", reason: "fallback", slim: "custom-default" }, apply: { eligible: true },
    });
    expect(applied.status.evidence.roles).toEqual([
      { role: "deep", status: "match", expected: glm.deep, observed: glm.deep },
    ]);
    expect(h.switched).toEqual([]);
    h.invariants();
  });
});

test("a decision that moves between a verified status and Apply once is re-evaluated, never applied stale", async () => {
  await withHarness(undefined, async h => {
    const first = await h.act("refresh");
    expect(first.status.evidence.target).toEqual({ preset: "gpt-led", reason: "rule matched", slim: "fast" });
    // The window closes after the panel's reading but before the gesture.
    h.clock.now = Date.UTC(2026, 11, 23, 18);
    const applied = await h.act("apply");
    expect(h.calls).toEqual(["status", "applyOnce", "status"]);
    expect(applied.outcome).toEqual({ at: h.clock.now, result: "applied", reason: "fallback", preset: "default" });
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "base" }]);
    expect(applied.status.evidence).toMatchObject({
      model: native, slim: { status: "bound", presetName: "base" },
      target: { preset: "default", reason: "fallback", slim: "base" }, apply: { eligible: true },
    });
    expect(h.switched).toEqual([]);
    h.invariants();
  });
});

test("a decision that moves while a write is in flight fails expired, may have landed, and stays unconfirmed until a fresh status", async () => {
  await withHarness({ onApply: clock => { clock.now = Date.UTC(2026, 11, 23, 18); } }, async h => {
    await h.act("refresh");
    const state = await h.act("apply");
    expect(h.calls).toEqual(["status", "applyOnce", "status"]);
    // The write landed before the window closed; expiry does not recall it.
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "fast" }]);
    expect(state).toMatchObject({
      notice: "unconfirmed", uncertain: true, blocked: unconfirmed,
      outcome: { at: Date.UTC(2026, 11, 23, 18), result: "failed", reason: "decision expired" },
    });
    expect(state.status.evidence).toMatchObject({
      model: native, slim: { status: "bound", presetName: "fast" },
      target: { preset: "default", reason: "fallback", slim: "base" },
    });
    for (const action of gestures) await h.act(action);
    expect(h.calls).toEqual(["status", "applyOnce", "status"]);
    const fresh = await h.act("refresh");
    expect(fresh.blocked).toEqual({});
    expect(fresh.notice).toBeUndefined();
    expect(fresh.uncertain).toBeUndefined();
    expect(h.applied.length).toBe(1);
    h.invariants();
  });
});

test("version 1 and invalid version 2 documents are no policy: every gesture withheld, no Slim call", async () => {
  const base = v2().presets.default;
  const led = v2().presets["gpt-led"];
  const rejected: [string, unknown][] = [
    ["version 1", legacy],
    ["a rule targeting an undefined preset", v2({ presets: { default: base } })],
    ["two logical presets on one Slim preset", v2({ presets: { default: { slim: "fast", roles: glm }, "gpt-led": led } })],
    ["default deep at another variant", v2({ presets: { default: { slim: "base", roles: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "high" } } }, "gpt-led": led } })],
    ["default deep at another model", v2({ presets: { default: { slim: "base", roles: { deep: { model: "openai/gpt-5.2", variant: "max" } } }, "gpt-led": led } })],
    ["a team without deep", v2({ presets: { default: { slim: "base", roles: { coordinator: glm.deep } }, "gpt-led": led } })],
    ["a GPT preset not led by a GPT model", v2({ presets: { default: base, "gpt-led": { slim: "fast", roles: { deep: { model: "openai/o3", variant: "high" } } } } })],
    ["an unknown zone", v2({ rules: [{ preset: "gpt-led", time: { timeZone: "Mars/Olympus", start: 540, end: 1020 } }] })],
    ["a window without a condition", v2({ rules: [{ preset: "gpt-led" }] })],
    ["gpt-led as the fallback", v2({ fallback: "gpt-led" })],
    ["a version 1 field", v2({ allowedPresets: ["base", "fast"] })],
  ];
  for (const [label, config] of rejected) {
    expect({ label, parsed: parsePresetConfig(JSON.stringify(config)) }).toEqual({ label, parsed: undefined });
  }
  // Comments are accepted, and a policy without rules is valid.
  expect(parsePresetConfig(JSON.stringify(v2({ rules: [] })).replace('"rules"', "/* trusted */ \"rules\"\n")))
    .toEqual<unknown>(published({ rules: [] }));

  for (const [label, config] of [["version 1", legacy], rejected[1]] as const) {
    await withHarness({ config }, async h => {
      const first = await h.act("refresh");
      expect({ label, status: first.status }).toMatchObject({ label, status: {
        enabled: false, policy: null, decision: { result: "hold", reason: "invalid configuration" }, recent: [],
        evidence: {
          session: null, model: null, slim: { status: "unavailable" }, roles: null, target: null,
          hold: "invalid configuration", apply: { eligible: false, reason: "invalid" },
        },
      } });
      expect({ label, blocked: first.blocked }).toEqual({ label, blocked: invalid });
      for (const action of gestures) await h.act(action);
      expect(h.calls).toEqual(["status"]);
      expect(await h.direct("applyOnce")).toMatchObject({ decision: { result: "hold", reason: "invalid configuration" } });
      expect(await h.direct("auto", { enabled: true })).toMatchObject({ decision: { result: "hold", reason: "invalid configuration" } });
      expect(h.peers).toEqual([]);
      expect(h.applied).toEqual([]);
      expect(h.storage.size).toBe(0);
      h.invariants();
    });
  }
});

const off = { model: "openai/gpt-5.2", variant: "low" };
const tampered: [string, (envelope: Envelope) => void, Scenario?][] = [
  // Envelope fields other than `json.output` never reach panel state; these do.
  ["a host error status", envelope => { envelope.status = 500; }],
  ["a host error field", envelope => { envelope.error = "private"; }],
  ["another session's ID", envelope => { envelope.json.output.sessionID = "ses_other"; }],
  ["a setting that disagrees with its decision", envelope => { envelope.json.output.enabled = true; }],
  ["an extra evidence field", envelope => { envelope.json.output.evidence.extra = "private"; }],
  ["a hold together with a target", envelope => { envelope.json.output.evidence.hold = "no matching rule"; }],
  ["an unmapped target name", envelope => { envelope.json.output.evidence.target.slim = "other"; }],
  ["a role flipped to match", envelope => { envelope.json.output.evidence.roles[0].status = "match"; },
    { binding: { preset: "fast", team: { deep: off, coordinator: gpt.coordinator } } }],
  ["policy version 1", envelope => { envelope.json.output.policy.version = 1; }],
  ["a default deep that is not pinned", envelope => { envelope.json.output.policy.presets.default.roles.deep.variant = "high"; }],
  ["an unknown rule zone", envelope => { envelope.json.output.policy.rules[0].time.timeZone = "Mars/Olympus"; }],
  ["rules removed under a matched target", envelope => { envelope.json.output.policy.rules = []; }],
  ["history claiming gpt-led as the fallback", envelope => {
    envelope.json.output.recent = [{ at: 1, result: "applied", reason: "fallback", preset: "gpt-led" }];
  }],
];
for (const [label, tamper, scenario] of tampered) {
  test(`a status altered in transit (${label}) is unverified, and every gesture stays inert`, async () => {
    await withHarness({ ...scenario, tamper: (method, envelope) => {
      if (method === "status") tamper(envelope);
    } }, async h => {
      const state = await h.act("refresh");
      expect(state.status).toBeUndefined();
      expect(state.outcome).toBeUndefined();
      expect(state).toMatchObject({ available: true, notice: "unverified", blocked: unverified });
      for (const action of gestures) await h.act(action);
      expect(h.calls).toEqual(["status"]);
      expect(h.applied).toEqual([]);
      expect(h.storage.size).toBe(0);
      expect(JSON.stringify(state)).not.toContain("private");
      h.invariants();
    });
  });
}

test("a preview reply naming a preset its reason cannot reach is unverified, not shown", async () => {
  await withHarness({ tamper: (method, envelope) => {
    if (method === "preview") envelope.json.output.decision.preset = "default";
  } }, async h => {
    await h.act("refresh");
    const state = await h.act("preview");
    expect(h.calls).toEqual(["status", "preview"]);
    expect(state).toMatchObject({ notice: "unverified", blocked: unverified });
    expect(state.status).toBeUndefined();
    expect(h.applied).toEqual([]);
    h.invariants();
  });
});

test("an apply reply the fresh status cannot confirm is unconfirmed: the write may have landed", async () => {
  await withHarness({ tamper: (method, envelope) => {
    if (method === "applyOnce") envelope.json.output.decision.preset = "default";
  } }, async h => {
    await h.act("refresh");
    const state = await h.act("apply");
    expect(h.calls).toEqual(["status", "applyOnce", "status"]);
    expect(state).toMatchObject({ notice: "unconfirmed", uncertain: true, blocked: unconfirmed });
    expect(state.outcome).toBeUndefined();
    // Honest uncertainty: the binding did change, and only a new verified status clears it.
    expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "fast" }]);
    expect(state.status.evidence).toMatchObject({ slim: { status: "bound", presetName: "fast" }, apply: { eligible: true } });
    for (const action of gestures) await h.act(action);
    expect(h.calls).toEqual(["status", "applyOnce", "status"]);
    const fresh = await h.act("refresh");
    expect(fresh.blocked).toEqual({});
    expect(fresh.notice).toBeUndefined();
    expect(fresh.uncertain).toBeUndefined();
    expect(h.applied.length).toBe(1);
    h.invariants();
  });
});

const shanghai = { timeZone: "Asia/Shanghai", days: [1, 2, 3, 4, 5], start: 540, end: 1020 };
const newYork = { timeZone: "America/New_York", days: [7], start: 90, end: 150 };
const overnight = { timeZone: "UTC", start: 1380, end: 60 };
// [instant, rule, what a clock in the rule's zone reads, decided preset]
const instants: [string, Record<string, unknown>, string, "gpt-led" | "default"][] = [
  ["2026-12-23T02:00:00Z", shanghai, "Wednesday 10:00", "gpt-led"],
  ["2026-12-23T10:00:00Z", shanghai, "Wednesday 18:00 (10:00 on a UTC clock)", "default"],
  ["2026-12-23T01:00:00Z", shanghai, "Wednesday 09:00, the closed start", "gpt-led"],
  ["2026-12-23T08:59:00Z", shanghai, "Wednesday 16:59", "gpt-led"],
  ["2026-12-23T09:00:00Z", shanghai, "Wednesday 17:00, the open end", "default"],
  ["2026-12-26T02:00:00Z", shanghai, "Saturday 10:00", "default"],
  ["2026-03-08T06:30:00Z", newYork, "Sunday 01:30 EST", "gpt-led"],
  ["2026-03-08T07:00:00Z", newYork, "Sunday 03:00 EDT, the skipped hour", "default"],
  ["2026-11-01T05:30:00Z", newYork, "Sunday 01:30 EDT", "gpt-led"],
  ["2026-11-01T06:30:00Z", newYork, "Sunday 01:30 EST, the repeated minute", "gpt-led"],
  ["2026-03-07T06:30:00Z", newYork, "Saturday 01:30", "default"],
  ["2026-12-23T09:00:00Z", utcWindow, "09:00, the closed start", "gpt-led"],
  ["2026-12-23T16:59:00Z", utcWindow, "16:59", "gpt-led"],
  ["2026-12-23T17:00:00Z", utcWindow, "17:00, the open end", "default"],
  ["2026-12-23T23:30:00Z", overnight, "23:30", "gpt-led"],
  ["2026-12-24T00:30:00Z", overnight, "next day 00:30", "gpt-led"],
  ["2026-12-24T01:00:00Z", overnight, "next day 01:00", "default"],
  ["2026-12-23T22:59:00Z", overnight, "22:59", "default"],
];
for (const [label, time] of [
  ["Asia/Shanghai weekdays 09:00–17:00", shanghai],
  ["America/New_York Sundays 01:30–02:30", newYork],
  ["UTC 09:00–17:00", utcWindow],
  ["UTC 23:00–01:00 across midnight", overnight],
] as const) {
  test(`time rule ${label} is read in its own zone, end to end`, async () => {
    const rows = instants.filter(row => row[1] === time);
    await withHarness({ config: v2({ rules: [{ preset: "gpt-led", time }] }) }, async h => {
      for (const [at, , reads, preset] of rows) {
        h.clock.now = Date.parse(at);
        const state = await h.act("refresh");
        expect({ at, reads, decided: state.status?.evidence?.target }).toEqual({ at, reads, decided: {
          preset, reason: preset === "gpt-led" ? "rule matched" : "fallback",
          slim: preset === "gpt-led" ? "fast" : "base",
        } });
        expect({ at, blocked: state.blocked }).toEqual({ at, blocked: {} });
        expect({ at, checked: state.status.decision.at }).toEqual({ at, checked: h.clock.now });
      }
      expect(h.calls).toEqual(rows.map(() => "status"));
      expect(h.applied).toEqual([]);
      h.invariants();
    });
  });
}

test("the shipped view offers exactly what a verified status permits and shows nothing private", async () => {
  const every = ["apply", "off", "on", "preview", "refresh"];
  const settle = async (window: Awaited<ReturnType<typeof windowFixture>>, count: number) => {
    for (let i = 0; i < 500 && window.offered().length < count; i++) await Bun.sleep(0);
  };
  await withHarness(undefined, async h => {
    const window = await h.window();
    try {
      expect(window.offered()).toEqual(["refresh"]);
      window.panel.onFocus(window.props);
      await settle(window, every.length);
      expect([...window.offered()].sort()).toEqual(every);
      await window.press("preview");
      expect(h.calls).toEqual(["status", "preview"]);
      expect(h.applied).toEqual([]);
      await window.press("apply");
      expect(h.calls).toEqual(["status", "preview", "applyOnce", "status"]);
      expect(h.applied).toEqual([{ sessionID: SESSION, presetName: "fast" }]);
      expect([...window.offered()].sort()).toEqual(every);
      await window.press("on");
      expect(h.storage.get(KEY)).toBe(true);
      await window.press("off");
      expect(h.storage.get(KEY)).toBe(false);
      expect(h.calls).toEqual(["status", "preview", "applyOnce", "status", "auto", "status", "auto", "status"]);
      expect(JSON.stringify(window.nodes())).not.toContain("private");
      expect(h.switched).toEqual([]);
      h.invariants();
    } finally {
      window.dispose();
    }
  });
  await withHarness({ config: legacy }, async h => {
    const window = await h.window();
    try {
      window.panel.onFocus(window.props);
      await settle(window, every.length);
      expect(window.offered()).toEqual(["refresh"]);
      expect(h.calls).toEqual(["status"]);
      expect(JSON.stringify(window.nodes())).not.toContain("private");
      h.invariants();
    } finally {
      window.dispose();
    }
  });
});

test("Rune 1.22 contributions share scope, visibility and disposal without extra capabilities", async () => {
  const setup = (await loadGui(String((await readManifest()).entry))).default;
  const listeners = new Set<Function>();
  function signal() {
    const members = new Set<Function>();
    return {
      Connect(fn: Function) {
        members.add(fn);
        listeners.add(fn);
        return {
          Connected: true,
          Disconnect() {
            members.delete(fn);
            listeners.delete(fn);
          },
        };
      },
      Fire(...args: unknown[]) {
        for (const fn of members) fn(...args);
      },
    };
  }
  const registrations = new Map<string, any>();
  function add(spec: any) {
    registrations.set(spec.id, spec);
    return {
      Withdraw() {
        registrations.delete(spec.id);
      },
    };
  }
  const route = { kind: "session", server: "sidecar", directory: "/synthetic", sessionId: "ses_panel" };
  let popover = "",
    dialog = "",
    panel = "";
  const calls: string[] = [];
  const prefs = { placement: "header", language: "en" };
  const ctx = {
    contract: "1.22",
    half: "window",
    id: "trophilot",
    Disposing: signal(),
    CreateSignal: signal,
    AddSlot: add,
    AddPanel: add,
    AddPopover: add,
    AddComposerPill: add,
    AddTitlebarItem: add,
    AddSettingsPage: add,
    AddDialog: add,
    AddCommand: add,
    CreateEditor: () => ({ Text: () => "", Changed: signal() }),
    services: {
      App: { Route: () => route, RouteChanged: signal(), VisibilityChanged: signal(), Locale: () => "en" },
      Sessions: {
        Routed: () => ({ id: route.sessionId, serverId: "local", directory: route.directory }),
        Changed: signal(),
        RoutedChanged: signal(),
      },
      System: { RandomId: () => crypto.randomUUID() },
      Server: {
        Connected: signal(),
        OnEvent: (name: string) => {
          expect(name).toBe("session.updated");
          return signal();
        },
        async RpcAsync(_: string, method: string, input: object) {
          expect((input as { requestID: string }).requestID).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
          if (["editorRead", "capabilities", "launchOptions"].includes(method)) globalInputs.push(input);
          calls.push(method);
          throw Error("private");
        },
      },
      Popover: {
        Toggle: ({ id }: any) => {
          popover = id;
        },
        IsOpen: (id: string) => id === popover,
        Close: () => {
          popover = "";
        },
      },
      Layout: {
        OpenPanel: (id: string) => {
          panel = id;
        },
      },
      Dialog: {
        Open: (id: string) => {
          dialog = id;
        },
        Close: () => {
          dialog = "";
        },
        IsOpen: (id: string) => dialog === id,
      },
      Store: { Value: () => ({ Get: () => prefs, Set: (v: object) => Object.assign(prefs, v), Changed: signal() }) },
      Models: { Changed: signal() },
      Tabs: { Open() {} },
      Theme: { Changed: signal() },
      I18n: { Changed: signal() },
    },
  };
  const globalInputs: object[] = [];
  setup(ctx);
  try {
    ctx.services.App.VisibilityChanged.Fire(false);
    await Bun.sleep(0);
    expect(calls).toEqual([]);
    ctx.services.App.VisibilityChanged.Fire(true);
    const props = { ...route, active: true, width: 320, height: 600 };
    expect(registrations.get("indicator").at).toBe("session.header");
    expect(registrations.get("indicator-composer").renderMenu).toBeFunction();
    expect(registrations.get("indicator-titlebar").alwaysInTitlebar).toBe(true);
    expect(registrations.get("home").width).toBe(380);
    expect(registrations.get("preferences").render).toBeFunction();
    for (const id of ["model-picker", "apply-review", "revision-conflict"])
      expect(registrations.get(id).render).toBeFunction();
    const indicator = registrations.get("indicator").render({}, props);
    expect(indicator.key).toBe("tp-indicator");
    indicator.onPress();
    expect(popover).toBe("home");
    expect(calls).toEqual(["panelSnapshot"]);
    registrations.get("rules").run();
    expect(panel).toBe("presets");
    expect(popover).toBe("");
    const render = () => JSON.stringify(registrations.get("presets").render({}, props));
    expect(render()).toContain("tp-tab-rules");
    expect(render()).not.toContain("private");
    await Bun.sleep(0);
    registrations.get("preferences").render();
    await Bun.sleep(0);
    expect(globalInputs.length).toBeGreaterThanOrEqual(2);
    for (const input of globalInputs) expect(Object.keys(input)).toEqual(["requestID"]);
    const beforeRoute = calls.slice();
    const captured = registrations.get("indicator").render({}, props);
    registrations.get("presets").onClose();
    captured.onPress();
    expect(popover).toBe("");
    ctx.services.App.RouteChanged.Fire(route);
    indicator.onPress();
    expect(popover).toBe("");
    ctx.Disposing.Fire();
    indicator.onPress();
    expect(calls).toEqual(beforeRoute);
    expect(registrations.size).toBe(0);
    expect(listeners.size).toBe(0);
  } finally {
    ctx.Disposing.Fire();
  }
});
