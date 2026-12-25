import { expect, test } from "bun:test";
import { WindowController } from "../gui/controller";
import { home } from "../gui/home";
import { windowPanel } from "../gui/view";
import { indicatorLabel } from "../gui/indicator";
import { polling } from "../gui/polling";
import { model, revisions, snapshot, operation } from "./gui-contracts.test";

export function fixture(handler: (method: string, input: any) => unknown) {
  const route = { kind: "session", directory: "/synthetic", sessionId: "child", server: "sidecar" };
  const calls: string[] = [];
  const ctx = {
    contract: "1.22",
    services: {
      App: { Route: () => route },
      Sessions: { Routed: () => ({ id: route.sessionId, directory: route.directory, serverId: "local" }) },
      System: { RandomId: () => crypto.randomUUID() },
      Dialog: { Open() {}, IsOpen: () => false },
      Server: {
        async RpcAsync(id: string, method: string, input: any, options: unknown) {
          calls.push(method);
          expect(id).toBe("trophilot.v1");
          expect(options).toEqual({ server: "local", directory: route.directory, timeout: 30 });
          const output = {
            requestID: input.requestID,
            ...(input.sessionID ? { sessionID: input.sessionID } : {}),
            revisions,
            ok: true,
            ...((await handler(method, input)) as object),
          };
          return { ok: true, status: 200, json: { output } };
        },
      },
    },
  } as unknown as WindowContext;
  const ui = new Proxy(
    {},
    { get: (_, node) => (props: object, children?: unknown) => ({ node, props, children }) },
  ) as UiLibrary;
  const c = new WindowController(ctx, ui);
  return {
    c,
    route,
    calls,
    render: () => windowPanel(c, { ...route, width: 320, height: 600, active: true, placement: "side" }),
  };
}
test("overview interval is bounded and survives route changes", () => {
  const { c } = fixture(() => ({}));
  expect(c.state.uiPrefs.refreshIntervalMs).toBe(15_000);
  for (const [ms, expected] of [
    [1, 5_000],
    [35_000, 35_000],
    [500_000, 300_000],
    [NaN, 15_000],
  ]) {
    c.patch({ uiPrefs: { ...c.state.uiPrefs, refreshIntervalMs: ms } });
    c.route();
    expect(c.state.uiPrefs.refreshIntervalMs).toBe(expected);
  }
});
test("new panel authority wins over delayed indicator and mismatch triggers a full read", async () => {
  let finish!: (data: unknown) => void;
  const foreign = snapshot().summary;
  foreign.current.nodeKey = "foreign";
  foreign.auto = true;
  const { c, calls } = fixture((m) => {
    if (m === "panelSnapshot") return { data: snapshot() };
    if (calls.length === 2)
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { data: foreign };
  });
  await c.refresh();
  const older = c.read("indicator", {});
  await c.refresh();
  finish({ data: { ...snapshot().summary, auto: true } });
  await older;
  expect(c.state.summary?.auto).toBe(false);
  await c.read("indicator", {});
  expect(calls.at(-1)).toBe("panelSnapshot");
  expect(c.state.summary?.current.nodeKey).toBe("c");
});
test("automatic and session policy updates require fresh evidence, not a complete result alone", async () => {
  for (const action of ["rootAuto", "sessionPolicySet"]) {
    const { c, calls } = fixture((m, i) =>
      m === "panelSnapshot"
        ? { data: snapshot() }
        : {
            data: {
              operationID: i.operationID,
              reconciliation: "complete",
              persistence: "not-requested",
              outcomes: [],
            },
          },
    );
    await c.refresh();
    if (action === "rootAuto") await c.write("rootAuto", { enabled: true });
    else await c.write("sessionPolicySet", { policy: "locked" });
    expect(c.state.uncertain).toBeDefined();
    expect(c.state.mutation).toBeUndefined();
    expect(calls).toEqual(["panelSnapshot", action, "panelSnapshot"]);
  }
});
test("handoff and lifecycle readbacks correlate operation, node and exact model variant", async () => {
  for (const method of ["quickHandoff", "handoffStart", "operationStatus", "operationReconcile"] as const) {
    for (const change of [
      { nodeKey: "r" },
      { target: { ...model, variant: "wrong" } },
      { operationID: crypto.randomUUID() },
    ]) {
      const data = snapshot(),
        id = crypto.randomUUID();
      if (method.startsWith("operation")) data.activeOperations = [operation(id, "waiting_tool")];
      const { c } = fixture((m, i) =>
        m === "panelSnapshot" ? { data } : { data: { ...operation(i.operationID, "confirmed"), ...change } },
      );
      await c.refresh();
      if (method === "quickHandoff") await c.write(method, { model });
      else if (method === "handoffStart") await c.write(method, { target: { kind: "current" }, model });
      else await c.read(method, { operationID: id });
      expect(c.state.uncertain).toBeDefined();
      expect(c.state.operations.some((o) => o.phase === "confirmed")).toBe(false);
    }
  }
});
test("even cancel, settings and restore need complete ownership, active mode needs both handoff gates", async () => {
  const data = snapshot(),
    id = crypto.randomUUID();
  data.activeOperations = [{ ...operation(id, "waiting_tool"), canCancel: true }];
  const { c, calls } = fixture(() => ({ data }));
  await c.refresh();
  expect(c.canCancel(id)).toBe(true);
  data.tree.complete = false;
  await c.cancel(id);
  expect(c.allowed("settingsSave")).toBe(false);
  expect(c.allowed("backupRestore")).toBe(false);
  data.tree.complete = true;
  for (const key of ["stepHandoff", "orchestratorHandoff"] as const) {
    data.summary.capabilities[key] = { available: false, reason: "BOUNDARY_UNSUPPORTED" };
    await c.write("settingsSave", { value: data.editor!.settings });
    await c.write("orchestratorSave", {
      value: { version: 3, enabled: true, mode: "active-handoff", rules: [], fallback: null },
    });
    data.summary.capabilities[key] = { available: true };
  }
  expect(calls).toEqual(["panelSnapshot"]);
});
test("dirty owner drafts survive repeated notifications and block restore across global and routed surfaces", async () => {
  const data = snapshot();
  const { c, route } = fixture((m) => ({
    data:
      m === "panelSnapshot"
        ? data
        : m === "capabilities"
          ? data.summary.capabilities
          : m === "editorRead"
            ? data.editor
            : { presets: [], canCreate: false, reason: null },
  }));
  await c.refresh();
  const draft = { kind: "preset", preset: data.editor!.presets[0], previousName: "base" } as const;
  c.draft(draft);
  c.route();
  expect(c.state.drafts.preset).toBe(draft);
  await c.refresh();
  await c.global().refresh();
  expect(c.global().allowed("backupRestore")).toBe(false);
  route.kind = "settings";
  Reflect.deleteProperty(route, "sessionId");
  c.route();
  await c.refresh();
  expect(c.state.drafts.preset).toBeUndefined();
  expect(c.hasDirtyDraftsForWorkspace()).toBe(true);
  expect(c.allowed("backupRestore")).toBe(false);
  route.kind = "session";
  route.sessionId = "child";
  c.route();
  await c.refresh();
  expect(c.state.drafts.preset).toBe(draft);
  expect(c.state.presetBase).toEqual(data.editor!.presets[0]);
  c.discard("preset");
  expect(c.hasDirtyDraftsForWorkspace()).toBe(false);
});
test("sessionless discovery failure revokes both capability and launch authority", async () => {
  for (const fail of ["editorRead", "launchOptions", "capabilities"] as const) {
    let failing = false;
    const { c } = fixture((m) => {
      if (failing && m === fail) throw Error("unavailable");
      return {
        data:
          m === "editorRead"
            ? snapshot().editor
            : m === "capabilities"
              ? snapshot().summary.capabilities
              : { presets: [], canCreate: true, reason: null },
      };
    });
    const g = c.global();
    await g.refresh();
    expect(g.state.capabilities).toBeDefined();
    failing = true;
    await g.refresh();
    expect(g.state.launchOptions).toBeUndefined();
    expect(g.state.capabilities).toBeUndefined();
  }
});
test("an unresolved session write follows only its owning root; operation keys and rule deep links stay specific", async () => {
  const owned = snapshot(),
    other = snapshot("other");
  other.summary.rootSessionID = other.tree.rootSessionID = "other-root";
  owned.activeOperations = [
    operation(crypto.randomUUID(), "waiting_tool"),
    operation(crypto.randomUUID(), "waiting_tool"),
  ];
  owned.evaluation = {
    at: 1,
    authorized: true,
    winner: "first",
    trigger: "manual",
    reason: null,
    targetPreset: null,
    targetModel: model,
    wouldChange: false,
    affectedRunningChildren: 0,
    plan: [],
    trace: [],
  };
  const { c, route } = fixture((m, input) => {
    if (m === "panelSnapshot") return { data: input.sessionID === "child" ? owned : other };
    throw Error("lost");
  });
  Object.assign(c.ctx.services, { Popover: { IsOpen: () => false }, Layout: { OpenPanel() {} } });
  await c.refresh();
  const view = home(c) as unknown as { children: { props?: UiButtonProps }[] };
  for (const op of owned.activeOperations) expect(JSON.stringify(view)).toContain(`tp-handoff-op-${op.operationID}`);
  view.children.find((n) => n?.props?.key === "tp-routing")?.props?.onPress?.({ kind: "press" });
  expect(c.state).toMatchObject({ page: "rules", rulesTab: "orchestrator", focusedRuleID: "first" });
  await c.write("rootAuto", { enabled: true });
  const id = c.state.uncertain;
  expect(id).toBeDefined();
  route.sessionId = "other";
  c.route();
  await c.refresh();
  expect(c.allowed("rootAuto")).toBe(true);
  route.sessionId = "child";
  c.route();
  await c.refresh();
  expect(c.state.uncertain).toBe(id);
  expect(c.allowed("rootAuto")).toBe(false);
});
test("global uncertainty persists independently across navigation; reconciliation only reads and requires evidence", async () => {
  for (const method of ["settingsSave", "backupRestore", "launchPreset"] as const) {
    const data = snapshot(),
      inputs: any[] = [];
    const value = { ...data.editor!.settings, autoDefault: true };
    let rev = revisions;
    const { c, calls, route } = fixture((m, i) => {
      if (m === "panelSnapshot") return { data };
      inputs.push(i);
      if (m === method) throw Error("lost");
      return {
        revisions: rev,
        data:
          m === "capabilities"
            ? data.summary.capabilities
            : m === "editorRead"
              ? data.editor
              : m === "backupSnapshot"
                ? { entries: [{ id: "b", target: "trophilot", createdAt: 1, revision: "t2" }] }
                : { presets: [{ name: "base", slim: "base" }], canCreate: true, reason: null },
      };
    });
    await c.refresh();
    await c.globalCapabilities();
    await c.globalEditorRead();
    await c.globalBackupSnapshot();
    await c.global().read("launchOptions", {});
    if (method === "settingsSave") await c.globalSettingsSave(value);
    else if (method === "backupRestore") await c.globalBackupRestore("b");
    else await c.global().write("launchPreset", { presetName: "base" });
    const id = c.global().state.uncertain;
    expect(id).toBeDefined();
    expect(c.allowed("rootAuto")).toBe(true);
    route.kind = "settings";
    Reflect.deleteProperty(route, "sessionId");
    c.route();
    expect(c.state.uncertain).toBe(id);
    expect(await c.reconcileGlobal()).toBe(false);
    rev = { ...revisions, trophilot: "t2" };
    data.editor!.settings = value;
    expect(await c.reconcileGlobal()).toBe(method !== "launchPreset");
    expect(c.state.uncertain).toBe(method === "launchPreset" ? id : undefined);
    expect(calls.filter((m) => m === method)).toHaveLength(1);
    for (const i of inputs) expect(i).not.toHaveProperty("sessionID");
  }
});

test("rules polling debounces tab changes, previews only the active draft and resets on route", async () => {
  const previews: unknown[] = [];
  const saved = snapshot();
  const orchestrator = (saved.editor!.orchestrator = {
    version: 3,
    enabled: true,
    mode: "active-handoff",
    rules: [],
    fallback: null,
  });
  const team = (saved.editor!.team = { rules: [], fallback: { type: "select", preset: "saved" } });
  const { c } = fixture((method, i) => {
    if (method === "panelSnapshot") return { data: saved };
    if (method === "indicator") return { data: snapshot().summary };
    previews.push(i.draft);
    return {
      data: {
        ...(i.draftID ? { draftID: i.draftID } : {}),
        trigger: "manual",
        at: 0,
        winner: null,
        authorized: true,
        reason: null,
        targetPreset: null,
        targetModel: null,
        wouldChange: false,
        affectedRunningChildren: 0,
        trace: [],
        plan: [],
      },
    };
  });
  const signal = { Connect: () => ({ Connected: true, Disconnect() {} }) };
  const changed = { Changed: signal };
  Object.assign(c.ctx.services.App, { RouteChanged: signal, VisibilityChanged: signal });
  Object.assign(c.ctx.services.Sessions, changed, { RoutedChanged: signal });
  Object.assign(c.ctx.services.Server, { Connected: signal, OnEvent: () => signal });
  Object.assign(c.ctx.services, { Models: changed, Theme: changed, I18n: changed });
  try {
    await c.refresh();
    polling(c);
    c.draft({ kind: "preset", preset: snapshot().editor!.presets[0] });
    c.patch({ page: "rules" });
    c.draft({ kind: "rules", value: { rules: [], fallback: { type: "select", preset: "base" } } });
    c.patch({ rulesTab: "orchestrator" });
    await Bun.sleep(450);
    expect(previews).toEqual([{ kind: "orchestrator", value: orchestrator }]);
    expect(c.state.evaluationKind).toBe("orchestrator");
    c.patch({ rulesTab: "team" });
    await Bun.sleep(450);
    expect(previews[1]).toEqual(c.state.drafts.rules);
    expect(c.state.evaluationKind).toBe("team");
    c.discard("rules");
    await Bun.sleep(450);
    expect(previews[2]).toEqual({ kind: "rules", value: team });
    c.patch({ rulesTab: "orchestrator" });
    c.draft({ kind: "orchestrator", value: { ...orchestrator, enabled: false } });
    await Bun.sleep(450);
    expect(previews[3]).toEqual(c.state.drafts.orchestrator);
    expect(previews).toHaveLength(4);
    c.route();
    expect(c.state.evaluationKind).toBeUndefined();
  } finally {
    c.dispose();
  }
});
test("root and child share the full panel and home; disabled capability withholds handoff", async () => {
  const child = snapshot();
  const { c, render, route, calls } = fixture((_, i) => ({ data: i.sessionID === "root" ? snapshot("root") : child }));
  for (const id of ["root", "child"]) {
    route.sessionId = id;
    c.route();
    await c.refresh();
    const view = JSON.stringify(render());
    for (const key of [
      "tp-tab-presets",
      "tp-tab-rules",
      "tp-tab-settings",
      "tp-role-desktop",
      "tp-role-orchestrator",
      "tp-refresh",
    ])
      expect(view).toContain(key);
    const menu = JSON.stringify(home(c));
    expect(menu).toContain(`${id === "root" ? "Root" : "Child deep"} · Tree base`);
    expect(menu.includes("tp-handoff-current")).toBe(id === "child");
  }
  expect(c.allowed("quickHandoff")).toBe(true);
  child.summary.capabilities.stepHandoff = { available: false, reason: "BOUNDARY_UNSUPPORTED" };
  await c.refresh();
  expect(JSON.stringify(home(c))).toContain("Boundary unsupported");
  await c.write("quickHandoff", { model });
  expect(calls).not.toContain("quickHandoff");
});
test("A → B → A discards old results and revokes captured handlers", async () => {
  let finish!: (data: unknown) => void;
  const { c, route, calls } = fixture(() =>
    calls.length === 1 ? new Promise((resolve) => (finish = resolve)) : { data: snapshot() },
  );
  const stale = c.guard(() => void c.write("rootAuto", { enabled: true }));
  const first = c.refresh();
  route.sessionId = "root";
  c.route();
  route.sessionId = "child";
  c.route();
  await c.refresh();
  const old = snapshot();
  old.summary.auto = true;
  finish({ data: old });
  await first;
  stale();
  expect(c.state.summary?.auto).toBe(false);
  expect(calls).toEqual(["panelSnapshot", "panelSnapshot"]);
  route.server = "https://name@server";
  c.route();
  expect(c.state.scope).toBeUndefined();
});
test("lost write reply reconciles only the same operation, never resends or claims execution early", async () => {
  let id = "";
  const { c, calls } = fixture((m, i) => {
    if (m === "panelSnapshot") {
      const data = snapshot();
      if (id) data.summary.current.model = model;
      return { data };
    }
    if (m === "quickHandoff") {
      id = i.operationID;
      throw Error("private");
    }
    expect(i.operationID).toBe(id);
    return { data: operation(id, calls.length === 3 ? "waiting_tool" : "confirmed") };
  });
  await c.refresh();
  await Promise.all([c.write("quickHandoff", { model }), c.write("quickHandoff", { model })]);
  expect(c.state.uncertain).toBe(id);
  expect(indicatorLabel(c)).toContain("Check routing");
  expect(JSON.stringify(home(c))).toContain("tp-handoff-waiting_tool");
  await c.reconcile(id);
  expect(c.state.uncertain).toBeUndefined();
  expect(JSON.stringify(home(c))).toContain("tp-handoff-confirmed");
  expect(calls).toEqual(["panelSnapshot", "quickHandoff", "operationReconcile", "operationReconcile", "panelSnapshot"]);
});

const committed = (operationID: string) => ({
  operationID,
  persistence: "committed",
  reconciliation: "complete",
  outcomes: [],
});
test("policy and Auto receipts omit catalog; a lost receipt reconciles only on independent matching state", async () => {
  for (const method of ["rootAuto", "sessionPolicySet"] as const)
    for (const lost of [false, true]) {
      let changed = false;
      const { c, calls } = fixture((m, i) => {
        if (m === "panelSnapshot") {
          const data = snapshot();
          if (changed && method === "rootAuto") data.summary.auto = true;
          if (changed && method === "sessionPolicySet") data.summary.sessionPolicy = "locked";
          return { data, revisions: { ...revisions, generation: 2 } };
        }
        if (lost) throw Error();
        changed = true;
        return { data: committed(i.operationID), revisions: { ...revisions, catalog: null } };
      });
      await c.refresh();
      if (method === "rootAuto") await c.write(method, { enabled: true });
      else await c.write(method, { policy: "locked" });
      if (lost) {
        const id = c.state.uncertain!;
        expect(id).toBeDefined();
        await c.reconcile(id);
        expect(c.state.uncertain).toBe(id);
        changed = true;
        await c.reconcile(id);
      }
      expect(c.state.uncertain).toBeUndefined();
      expect(calls.filter((m) => m === method)).toHaveLength(1);
    }
});

test("idle handoffs, locked manual picker and idle rule overrides cannot bypass authority", async () => {
  const data = snapshot();
  data.summary.current.activity = "idle";
  data.summary.capabilities.idleSwitch = { available: false, reason: "HOST_UNSUPPORTED" };
  const { c, calls } = fixture(() => ({ data }));
  await c.refresh();
  expect(c.allowed("quickHandoff")).toBe(false);
  await c.write("quickHandoff", { model });
  await c.write("handoffStart", { target: { kind: "current" }, model });
  for (const override of [true, false])
    await c.write("orchestratorSave", {
      value: {
        version: 3,
        enabled: true,
        mode: override ? "new-only" : "idle-and-new",
        fallback: null,
        rules: override
          ? [
              {
                id: "r",
                enabled: true,
                when: { id: "w", type: "reset-by", source: { provider: "openai", period: "five_hour" }, time: "10:00" },
                then: { type: "select", model, mode: "idle-and-new" },
              },
            ]
          : [],
      },
    });
  data.summary.current.activity = "busy";
  data.summary.sessionPolicy = "locked";
  data.summary.quickHandoff = { eligible: false, target: null, reason: "NO_TARGET" };
  await c.write("handoffStart", { target: { kind: "current" }, model });
  expect(calls).toEqual(["panelSnapshot"]);
});

test("same-key indicator cannot upgrade snapshot authority", async () => {
  for (const field of ["role", "gate", "policy", "binding", "caps"]) {
    const data = snapshot();
    if (field === "role") data.summary.current.roleProven = false;
    if (field === "gate") data.summary.current.handoff = { available: false, reason: "HOST_UNSUPPORTED" };
    if (field === "policy") data.summary.sessionPolicy = "locked";
    if (field === "binding") data.summary.current.binding = { status: "unbound", presetName: null };
    if (field === "caps") data.summary.capabilities.stepHandoff = { available: false, reason: "HOST_UNSUPPORTED" };
    const { c, calls } = fixture((m) => ({ data: m === "indicator" ? snapshot().summary : data }));
    await c.refresh();
    await c.read("indicator", {});
    expect(calls).toEqual(["panelSnapshot", "indicator", "panelSnapshot"]);
    expect(c.state.summary).toEqual(data.summary);
  }
});

test("idle adoption and lifecycle receipts tolerate re-keyed trees only with fresh destination evidence", async () => {
  for (const method of ["quickHandoff", "operationCancel", "operationStatus", "operationReconcile"] as const)
    for (const correct of [true, false]) {
      const id = crypto.randomUUID();
      let switched = false;
      const { c } = fixture((m, i) => {
        if (m !== "panelSnapshot") {
          switched = true;
          return {
            data: { ...operation(i.operationID, "adopted"), switchVerified: true },
            revisions: { ...revisions, catalog: null, slim: null, trophilot: null },
          };
        }
        const data = snapshot();
        data.summary.current.activity = "idle";
        if (switched) {
          data.tree.currentKey = data.summary.current.nodeKey = "new-key";
          data.summary.current.model = correct ? model : { ...model, variant: "wrong" };
        } else if (method !== "quickHandoff") data.activeOperations = [{ ...operation(id, "armed"), canCancel: true }];
        return { data, revisions: { ...revisions, tree: switched ? "a2" : "a1" } };
      });
      await c.refresh();
      if (method === "quickHandoff") await c.write(method, { model });
      else if (method === "operationCancel") await c.cancel(id);
      else await c.read(method, { operationID: id });
      expect(c.state.operations.some((o) => o.phase === "adopted")).toBe(correct);
      expect(!!c.state.uncertain).toBe(!correct);
    }
});

test("dual backup needs receipt file hashes; launch and restore ignore editor catalog", async () => {
  for (const mode of ["launch", "restore", "lost"]) {
    const data = snapshot();
    let post = false;
    const { c } = fixture((m, i) => {
      const rev = {
        ...revisions,
        catalog: null,
        tree: null,
        ...(post && mode !== "launch" ? { slim: "new-s", trophilot: "new-t" } : {}),
      };
      if (m === "capabilities") return { data: data.summary.capabilities, revisions: rev };
      if (m === "editorRead") return { data: data.editor, revisions: rev };
      if (m === "launchOptions")
        return { data: { canCreate: true, reason: null, presets: [{ name: "base", slim: "base" }] }, revisions: rev };
      if (m === "backupSnapshot")
        return { data: { entries: [{ id: "b", target: "dual", revision: "record", createdAt: 0 }] }, revisions: rev };
      post = true;
      if (mode === "lost") throw Error();
      return {
        data:
          mode === "launch"
            ? { operationID: i.operationID, state: "verified", sessionID: "new", reason: null }
            : committed(i.operationID),
        revisions: mode === "launch" ? revisions : { ...revisions, slim: "new-s", trophilot: "new-t" },
      };
    });
    const g = c.global();
    await g.refresh();
    await g.globalBackupSnapshot();
    if (mode === "launch") expect((await g.write("launchPreset", { presetName: "base" }))?.sessionID).toBe("new");
    else await g.globalBackupRestore("b");
    if (mode === "lost") expect(await g.reconcileGlobal()).toBe(false);
    expect(!!g.state.uncertain).toBe(mode === "lost");
    expect(g.manualRecovery).toBe(mode === "lost");
  }
});

test("terminal handoffs cannot substitute a sibling, lose role proof or infer a re-keyed descendant", async () => {
  for (const attack of ["sibling", "withdrawn", "descendant", "root-sibling"]) {
    let sent = false;
    const { c } = fixture((m, i) => {
      if (m !== "panelSnapshot") {
        sent = true;
        const key = attack === "descendant" ? "d" : attack === "root-sibling" ? "r" : "c";
        return { data: { ...operation(i.operationID, "confirmed"), nodeKey: key } };
      }
      const data = snapshot();
      const n = data.summary.current;
      if (attack === "descendant" || (sent && attack === "sibling"))
        data.tree.nodes.push({ ...n, nodeKey: sent ? "d2" : "d", current: false, model: sent ? model : null });
      if (sent && attack === "withdrawn") {
        n.roleProven = false;
        n.model = model;
      }
      if (sent && attack === "sibling") n.nodeKey = data.tree.currentKey = "new-key";
      if (sent && attack === "root-sibling") {
        data.tree.rootKey = data.summary.rootKey = data.summary.root.nodeKey = n.parentKey = "root2";
        n.role = "orchestrator";
        n.model = model;
      }
      return { data, revisions: { ...revisions, tree: sent && attack !== "withdrawn" ? "new" : revisions.tree } };
    });
    await c.refresh();
    if (attack === "descendant") await c.write("handoffStart", { target: { kind: "node", nodeKey: "d" }, model });
    else if (attack === "root-sibling") await c.write("handoffStart", { target: { kind: "root" }, model });
    else await c.write("quickHandoff", { model });
    expect(sent).toBe(true);
    expect(c.state.uncertain).toBeDefined();
    expect(c.state.operations.some((o) => o.phase === "confirmed")).toBe(false);
  }
});

test("active handoffs use the incoming routed identity during re-keying, not a matching sibling", async () => {
  for (const phase of ["armed", "awaiting_execution"] as const)
    for (const sibling of [true, false]) {
      const id = crypto.randomUUID();
      let moved = false;
      const { c } = fixture(() => {
        const data = snapshot();
        if (moved) {
          data.summary.current.nodeKey = data.tree.currentKey = "new-current";
          if (sibling) data.tree.nodes.push({ ...data.summary.current, current: false, nodeKey: "sibling" });
        }
        data.activeOperations = [
          {
            ...operation(id, phase),
            nodeKey: !moved ? "c" : sibling ? "sibling" : "new-current",
            updatedAt: moved ? 2 : 1,
          },
        ];
        return { data, revisions: { ...revisions, tree: moved ? "next" : "initial" } };
      });
      await c.refresh();
      moved = true;
      await c.read("panelSnapshot", {});
      expect(!!c.state.uncertain).toBe(sibling);
      if (!sibling) expect(c.state.operations[0]).toMatchObject({ operationID: id, phase, nodeKey: "new-current" });
    }
});

test("settings modes and inherited or direct locks are enforced before the dispatcher", async () => {
  for (const inherited of [false, true]) {
    const data = snapshot();
    data.summary.sessionPolicy = inherited ? "inherit" : "locked";
    data.summary.quickHandoff = { target: null, eligible: false, reason: inherited ? "SESSION_LOCKED" : "NO_TARGET" };
    data.summary.capabilities.idleSwitch = { available: false, reason: "HOST_UNSUPPORTED" };
    const { c, calls } = fixture(() => ({ data }));
    await c.refresh();
    await c.write("settingsSave", { value: { ...data.editor!.settings, orchestratorMode: "idle-and-new" } });
    expect(c.allowed("handoffStart")).toBe(false);
    const text = JSON.stringify(home(c));
    expect(text).toMatch(/"tp-handoff-current"[^}]*"disabled":true/);
    await c.write("handoffStart", { target: { kind: "current" }, model });
    expect(calls).toEqual(["panelSnapshot"]);
  }
});

test("content hash generation may increase or decrease independently of the policy tree receipt", async () => {
  for (const [before, after] of [
    [1, 9999],
    [9999, 1],
  ]) {
    let changed = false;
    const { c } = fixture((m, i) => {
      if (m !== "panelSnapshot") {
        changed = true;
        return { data: committed(i.operationID), revisions: { ...revisions, generation: before, catalog: null } };
      }
      const data = snapshot();
      data.summary.auto = changed;
      return { data, revisions: { ...revisions, generation: changed ? after : before } };
    });
    await c.refresh();
    expect(await c.write("rootAuto", { enabled: true })).toBeDefined();
    expect(c.state.uncertain).toBeUndefined();
  }
});

test("origin-key lifecycle replies stay correlated to the projected child through confirmation", async () => {
  for (const method of ["operationStatus", "operationReconcile"] as const) {
    const id = crypto.randomUUID();
    let moved = false,
      confirmed = false;
    const { c } = fixture((m, i) => {
      if (m === method) {
        expect(i.operationID).toBe(id);
        return {
          data: { ...operation(id, confirmed ? "confirmed" : "awaiting_execution"), updatedAt: confirmed ? 4 : 3 },
        };
      }
      const data = snapshot();
      if (moved) data.tree.currentKey = data.summary.current.nodeKey = "projected";
      if (confirmed) data.summary.current.model = model;
      else
        data.activeOperations = [
          { ...operation(id, "armed"), nodeKey: data.tree.currentKey, updatedAt: moved ? 2 : 1 },
        ];
      return { data, revisions: { ...revisions, tree: moved ? "next" : "initial" } };
    });
    await c.refresh();
    moved = true;
    await c.refresh();
    expect(c.state.operations[0]).toMatchObject({ nodeKey: "projected", phase: "armed" });
    for (const phase of ["awaiting_execution", "confirmed"]) {
      confirmed = phase === "confirmed";
      const reply = await c.read(method, { operationID: id });
      expect(reply?.nodeKey).toBe("c");
      expect(c.state.operations[0]).toMatchObject({ nodeKey: "projected", phase, operationID: id });
      expect(c.state.uncertain).toBeUndefined();
      expect(c.state.error).toBeUndefined();
      if (!confirmed) expect(c.allowed("quickHandoff")).toBe(false);
    }
  }
});

test("an active child handoff stays on its captured session through child → owning root → child", async () => {
  const id = crypto.randomUUID();
  let moved = false;
  const { c, route } = fixture((m, i) => {
    if (m === "operationStatus") return { data: operation(id, "armed") };
    const data = snapshot(i.sessionID);
    const key = moved ? "projected" : "c";
    if (i.sessionID === "root") data.tree.nodes.push({ ...snapshot().summary.current, nodeKey: key, current: false });
    else data.tree.currentKey = data.summary.current.nodeKey = key;
    data.activeOperations = [{ ...operation(id, "armed"), nodeKey: key }];
    return { data, revisions: { ...revisions, tree: moved ? "next" : "initial" } };
  });
  await c.refresh();
  moved = true;
  await c.refresh();
  for (const session of ["root", "child"]) {
    route.sessionId = session;
    c.route();
    await c.refresh();
    expect(c.state.summary?.currentSessionID).toBe(session);
    expect(c.state.operations[0]).toMatchObject({ nodeKey: "projected", operationID: id });
    await c.read("operationStatus", { operationID: id });
    expect(c.state.operations[0]).toMatchObject({ nodeKey: "projected", operationID: id });
    expect(c.state.error).toBeUndefined();
    expect(c.state.uncertain).toBeUndefined();
  }
});
