import { expect, test } from "bun:test";
import { fixture } from "./gui-home.test";
import { snapshot, operation } from "./gui-contracts.test";
import { control } from "./gui-rules.test";
import { settings } from "../gui/settings";
import { activity } from "../gui/activity";

function workspace() {
  const child = snapshot();
  child.activeOperations = [{ ...operation(crypto.randomUUID(), "waiting_tool"), canCancel: true }];
  child.summary.health.quota = "stale";
  const server = snapshot();
  const requests: { method: string; input: any }[] = [];
  const host = fixture((method, input) => {
    if (method === "panelSnapshot") return { data: child };
    requests.push({ method, input });
    switch (method) {
      case "capabilities": return { data: server.summary.capabilities };
      case "editorRead": return { data: server.editor };
      case "launchOptions": return { data: { canCreate: false, presets: [], reason: "HOST_UNSUPPORTED" } };
      case "backupSnapshot": return { data: { entries: [{ id: "backup", target: "dual", revision: "r1", createdAt: 1 }] } };
      case "settingsSave": server.editor!.settings = input.value; break;
      case "backupRestore": break;
      default: throw Error();
    }
    return { data: { operationID: input.operationID, persistence: "committed", reconciliation: "complete", outcomes: [] } };
  });
  Object.assign(host.c.ctx.services.Dialog, { ConfirmAsync: async () => true });
  return { ...host, requests, child, server };
}

test("App Settings projects a sessionless workspace even with an active child and sends only global requests", async () => {
  const { c, requests, calls, child } = workspace();
  await c.refresh();
  expect(c.state.operations).toHaveLength(1);
  const g = c.global();
  await Promise.all([g.globalCapabilities(), g.globalEditorRead()]);
  const get = (key: string) => control(settings(g, true), key);
  for (const controller of [g, c]) {
    const view = JSON.stringify(settings(controller, true));
    for (const text of ["tp-activity", "tp-history", "tp-cancel", "stale", child.activeOperations[0].operationID])
      expect(view).not.toContain(text);
  }
  get("tp-global-auto").onChange({ checked: true });
  get("tp-settings-save").onPress();
  await Bun.sleep(0);
  get("tp-backup-load").onPress();
  await Bun.sleep(0);
  get("tp-backup-restore").onPress();
  await Bun.sleep(0);
  expect(calls).toContain("settingsSave");
  expect(calls).toContain("backupRestore");
  expect(calls).not.toContain("history");
  expect(calls).not.toContain("operationCancel");
  for (const { input } of requests) expect(input).not.toHaveProperty("sessionID");
  expect(c.state.summary?.auto).toBe(false);
  c.dispose();
});

test("dirty child draft follows workspace through App Settings and blocks restore across surfaces", async () => {
  const { c, route, calls } = workspace();
  await c.refresh();
  control(settings(c, false), "tp-global-auto").onChange({ checked: true });
  const draft = c.state.drafts.settings;
  expect(draft).toBeDefined();
  route.kind = "settings";
  Reflect.deleteProperty(route, "sessionId");
  c.route();
  const g = c.global();
  await Promise.all([g.globalCapabilities(), g.globalEditorRead(), g.globalBackupSnapshot()]);
  expect(g.state.drafts.settings).toBeUndefined();
  expect(control(settings(g, true), "tp-backup-restore").onPress).toBeUndefined();
  expect(calls).not.toContain("backupRestore");
  route.kind = "session";
  route.sessionId = "child";
  c.route();
  await c.refresh();
  expect(c.state.drafts.settings).toBe(draft);
  expect(control(settings(c, false), "tp-global-auto").checked).toBe(true);
  c.dispose();
});

test("incomplete ownership blocks panel mutations; unsupported saved handoff must be replaced before saving", async () => {
  const { c, child, server, calls } = workspace();
  await c.refresh();
  child.tree.complete = false;
  expect(control(settings(c, false), "tp-global-auto").disabled).toBe(true);
  child.tree.complete = true;
  await Promise.all([c.globalCapabilities(), c.globalEditorRead()]);
  for (const global of [false, true]) {
    const data = global ? server : child;
    const get = (key: string) => control(settings(c, global), key);
    const caps = data.summary.capabilities;
    for (const name of ["stepHandoff", "orchestratorHandoff", "idleSwitch"] as const) {
      const mode = name === "idleSwitch" ? "idle-and-new" : "active-handoff";
      data.editor!.settings.orchestratorMode = mode;
      caps[name] = { available: false, reason: "BOUNDARY_UNSUPPORTED" };
      expect(get(`tp-default-mode-${mode}`).disabled).toBe(true);
      get("tp-global-auto").onChange({ checked: true });
      expect(get("tp-settings-save").onPress).toBeUndefined();
      get("tp-default-mode-new-only").onPress();
      expect(get("tp-settings-save").disabled).toBe(false);
      get("tp-settings-discard").onPress();
      caps[name] = { available: true };
    }
  }
  expect(calls).not.toContain("settingsSave");
  c.dispose();
});

test("lost dual restore and launch notices explain manual verification", async () => {
  const { c } = workspace();
  const g = c.global();
  await Promise.all([g.globalCapabilities(), g.globalEditorRead()]);
  g.patch({ uncertain: crypto.randomUUID(), uncertainMethod: "backupRestore" });
  const restore = JSON.stringify(settings(g, true));
  expect(restore).toContain("metadata alone cannot prove both files");
  expect(restore).toContain("manually verify the Trophilot and Slim files");
  g.patch({ uncertainMethod: "launchPreset" });
  expect(JSON.stringify(settings(g, true))).toContain("Manually check existing sessions");
  c.dispose();
});

test("global uncertainty offers only read-only reconciliation until verification", async () => {
  const { c, calls } = workspace();
  const g = c.global();
  await Promise.all([g.globalCapabilities(), g.globalEditorRead()]);
  const rpc = c.ctx.services.Server.RpcAsync;
  Object.assign(c.ctx.services.Server, { RpcAsync: async (...args: Parameters<typeof rpc>) => {
    const response = await rpc(...args);
    if (args[1] === "settingsSave") throw Error();
    return response;
  } });
  const get = (key: string) => control(settings(g, true), key);
  get("tp-global-auto").onChange({ checked: true });
  get("tp-settings-save").onPress();
  await Bun.sleep(0);
  expect(g.state.uncertainMethod).toBe("settingsSave");
  expect(get("tp-settings-save").disabled).toBe(true);
  get("tp-global-reconcile").onPress();
  await Bun.sleep(0);
  expect(calls.slice(-3)).toEqual(["editorRead", "backupSnapshot", "launchOptions"]);
  expect(calls.filter((m) => m === "settingsSave")).toHaveLength(1);
  expect(g.state.uncertain).toBeDefined();
  c.dispose();
});

test("shared server settings keep Global Auto separate, bound timeout and expose recovery", async () => {
  const data = snapshot();
  const { c, calls, route } = fixture((method, input) => {
    if (method === "panelSnapshot") return { data };
    data.editor!.settings = input.value;
    return { data: { operationID: input.operationID, persistence: "committed", reconciliation: "complete", outcomes: [] } };
  });
  await c.refresh();
  const get = (key: string) => control(settings(c, false), key);
  for (const key of ["tp-global-auto", "tp-default-mode", "tp-handoff-timeout", "tp-activity", "tp-config-sync"])
    expect(get(key)).toBeDefined();
  get("tp-global-auto").onChange({ checked: true });
  expect(c.state.drafts.settings?.value.autoDefault).toBe(true);
  expect(c.state.summary?.auto).toBe(false);
  const timeout = get("tp-handoff-timeout");
  for (const numberValue of [timeout.min - 1, timeout.max + 1, NaN, Infinity]) timeout.onChange({ numberValue });
  expect(c.state.drafts.settings?.value.handoffTimeoutMs).toBe(30_000);
  timeout.onChange({ numberValue: 60 });
  get("tp-settings-save").onPress();
  await Bun.sleep(0);
  expect(data.editor?.settings.handoffTimeoutMs).toBe(60_000);
  expect(calls).toEqual(["panelSnapshot", "settingsSave", "panelSnapshot"]);
  data.summary.health.syncState = "recovery-required";
  expect(JSON.stringify(settings(c, false))).toContain("recovery-required");
  expect(get("tp-global-auto").disabled).toBe(true);
  route.kind = "settings";
  c.route();
  const global = settings(c, true);
  expect(JSON.stringify(global)).not.toContain("tp-global-auto");
  expect(JSON.stringify(global)).toContain("Rune · 1.22");
  control(global, "tp-language").onChange({ value: "zh-Hans" });
  control(global, "tp-placement").onChange({ value: "hidden" });
  control(global, "tp-refresh-interval").onChange({ numberValue: 45 });
  expect(c.state.uiPrefs).toEqual({ language: "zh-Hans", placement: "hidden", refreshIntervalMs: 45_000 });
  expect(calls).not.toContain("rootAuto");
});

test("restore requires clean drafts and permission both before and after confirmation", async () => {
  const data = snapshot();
  const { c, calls } = fixture((method, input) => {
    if (method === "panelSnapshot") return { data };
    if (method === "backupSnapshot") return { data: { entries: ["dual", "slim", "trophilot"].map((target) =>
      ({ id: target, target, revision: "r1", createdAt: 0 })) } };
    return { data: { operationID: input.operationID, persistence: "committed", reconciliation: "complete", outcomes: [] } };
  });
  await c.refresh();
  const get = (key: string) => control(settings(c, false), key);
  get("tp-backup-load").onPress();
  await Bun.sleep(0);
  let resolve!: (ok: boolean) => void;
  let confirmation = "";
  Object.assign(c.ctx.services.Dialog, { ConfirmAsync: ({ body }: DialogConfirmSpec) => {
    confirmation = body ?? "";
    return new Promise<boolean>((done) => { resolve = done; });
  } });
  get("tp-backup-restore").onPress();
  expect(confirmation).toContain("No inline file diff");
  get("tp-global-auto").onChange({ checked: true });
  resolve(true);
  await Bun.sleep(0);
  expect(get("tp-backup-restore").disabled).toBe(true);
  c.discard("settings");
  data.summary.capabilities.backups = { available: false, reason: "BACKUP_UNAVAILABLE" };
  expect(get("tp-backup-restore").onPress).toBeUndefined();
  data.summary.capabilities.backups = { available: true };
  get("tp-backup-restore").onPress();
  resolve(false);
  await Bun.sleep(0);
  expect(calls).not.toContain("backupRestore");
  get("tp-backup-restore").onPress();
  resolve(true);
  await Bun.sleep(0);
  expect(calls.filter((m) => m === "backupRestore")).toHaveLength(1);
});

test("activity offers lifecycle controls, retains the filter across pages and respects cursor resets", async () => {
  const data = snapshot();
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  data.activeOperations = ids.map((id, i) => ({ ...operation(id, "waiting_tool"), nodeKey: i ? "r" : "c", canCancel: true }));
  const requests: any[] = [];
  const { c } = fixture((m, i) => {
    if (m === "panelSnapshot") return { data };
    requests.push(i);
    return { data: { events: [{ kind: i.kind, seq: requests.length, nodeKey: "c", trigger: "manual", role: "deep",
      operationID: null, ruleID: null, at: 1, from: null, to: null, preset: null, result: "held", reason: "EARLIER_UNKNOWN" }],
      nextCursor: `next-${requests.length}`, reset: requests.length === 3 } };
  });
  await c.refresh();
  const get = (key: string) => control(activity(c), key);
  for (const id of ids) {
    expect(get(`tp-handoff-op-${id}`)).toBeDefined();
    expect(get(`tp-cancel-${id}`)).toBeDefined();
    expect(get(`tp-reconcile-${id}`)).toBeDefined();
  }
  expect(JSON.stringify(activity(c)).match(/tp-handoff-waiting_tool/g)).toHaveLength(2);
  get("tp-history-kind").onChange({ value: "routing" });
  await Bun.sleep(0);
  get("tp-history-more").onPress();
  await Bun.sleep(0);
  expect(requests[1]).toMatchObject({ cursor: "next-1", kind: "routing", sessionID: "child" });
  expect(c.state.history?.events.map((e) => e.seq)).toEqual([1, 2]);
  get("tp-history-more").onPress();
  await Bun.sleep(0);
  expect(c.state.history?.events.map((e) => e.seq)).toEqual([3]);
});
