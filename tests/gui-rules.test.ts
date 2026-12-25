import { expect, test } from "bun:test";
import { fixture } from "./gui-home.test";
import { model, snapshot } from "./gui-contracts.test";
import { rules } from "../gui/rules";
import { conditions } from "../gui/conditions";
import { evaluator } from "../gui/evaluator";
import { polling } from "../gui/polling";
import type { TeamCondition, Evaluation } from "../gui/model";

export function control(tree: unknown, key: string): any {
  const visit = (node: any): any => {
    if (!node || typeof node !== "object") return;
    if (node.props?.key === key || node.children?.key === key) return node.props?.key === key ? node.props : node.children;
    for (const child of Array.isArray(node.children) ? node.children : [node.children]) {
      const result = visit(child);
      if (result) return result;
    }
  };
  const found = visit(tree);
  if (!found) throw Error(`Missing control ${key}`);
  return found;
}

test("root and child edit ordered rules and preserve drafts across save conflicts", async () => {
  for (const session of ["root", "child"]) {
    const data = snapshot(session);
    data.editor!.presets.push({ ...data.editor!.presets[0], name: "default", slim: "default" });
    const { c, route, calls } = fixture((m) => m === "panelSnapshot" ? { data }
      : { ok: false, error: { code: "REVISION_CONFLICT", retryable: false, effect: "none" } });
    route.sessionId = session;
    c.route();
    await c.refresh();
    Object.assign(c.ctx.services.Dialog, { ConfirmAsync: async () => true });
    const get = (key: string) => control(rules(c, 760), key);
    get("tp-rule-add").onPress();
    expect(get("tp-rule-preset").options.map((o: any) => o.value)).toEqual(["", "default"]);
    expect(get("tp-rule-fallback").options.map((o: any) => o.value)).toContain("base");
    get("tp-rule-preset").onChange({ value: "base" });
    expect(c.state.drafts.rules?.value.rules[0].then.type).toBe("observe");
    get("tp-rule-preset").onChange({ value: "default" });
    c.patch({ focusedRuleID: "rule-1" });
    expect(get("tp-rule-focused").role).toBe("status");
    get("tp-rule-enabled").onChange({ checked: true });
    get("tp-rule-duplicate").onPress();
    get("tp-rule-down").onPress();
    expect(c.state.drafts.rules?.value.rules.map((r) => r.enabled)).toEqual([false, true]);
    get("tp-rule-remove").onPress();
    const draft = c.state.drafts.rules;
    expect(draft?.value.rules[0].then).toEqual({ type: "select", preset: "default" });
    get("tp-rules-save").onPress();
    await Bun.sleep(0);
    expect(calls).toEqual(["panelSnapshot", "rulesSave", "panelSnapshot"]);
    expect(c.state.drafts.rules).toBe(draft);
    expect(get("tp-rules-save").disabled).toBe(true);
    get("tp-rules-discard").onPress();
    data.summary.capabilities.automaticRouting = { available: false, reason: "HOST_UNSUPPORTED" };
    get("tp-rule-add").onPress();
    expect(get("tp-rules-save").disabled).toBe(true);
    c.dispose();
  }
});

test("orchestrator modes, inheritance and unavailable active handoff", async () => {
  const data = snapshot();
  data.editor!.orchestrator = { version: 3, enabled: true, mode: "new-only", fallback: model,
    rules: [{ id: "first", enabled: true, when: { id: "n", type: "normal-task", value: true }, then: { type: "select", model } }] };
  const { c, calls } = fixture((m, input) => {
    if (m === "panelSnapshot") return { data };
    data.editor!.orchestrator = input.value;
    return { data: { operationID: input.operationID, persistence: "committed", reconciliation: "complete", outcomes: [] } };
  });
  await c.refresh();
  const get = (key: string) => control(rules(c, 320), key);
  get("tp-rule-tabs").onChange({ value: "tp-rule-orchestrator" });
  for (const mode of ["new-only", "idle-and-new", "active-handoff"] as const) {
    get(`tp-mode-${mode}`).onPress();
    expect(c.state.drafts.orchestrator?.value.mode).toBe(mode);
  }
  get("tp-rule-mode-idle-and-new").onPress();
  expect(c.state.drafts.orchestrator?.value.rules[0].then).toMatchObject({ mode: "idle-and-new" });
  const stale = get("tp-mode-idle-and-new").onPress;
  data.summary.capabilities.idleSwitch = { available: false, reason: "ACTIVITY_UNKNOWN" };
  expect(get("tp-mode-idle-and-new").onPress).toBeUndefined();
  expect(get("tp-rule-mode-idle-and-new").disabled).toBe(true);
  expect(JSON.stringify(rules(c, 320))).toContain("Activity unknown");
  stale();
  expect(c.state.drafts.orchestrator?.value.mode).toBe("active-handoff");
  expect(get("tp-rules-save").disabled).toBe(true);
  get("tp-rule-mode-inherit").onPress();
  expect(c.state.drafts.orchestrator?.value.rules[0].then).not.toHaveProperty("mode");
  expect(get("tp-rules-save").disabled).toBe(false);
  data.summary.capabilities.stepHandoff = { available: false, reason: "TOOL_UNTRACKED" };
  expect(get("tp-mode-active-handoff").onPress).toBeUndefined();
  expect(get("tp-rule-mode-active-handoff").disabled).toBe(true);
  expect(get("tp-rules-save").disabled).toBe(true);
  expect(JSON.stringify(rules(c, 320))).toContain("Tool untracked");
  data.summary.capabilities.stepHandoff = { available: true };
  data.summary.capabilities.orchestratorHandoff = { available: false, reason: "BOUNDARY_UNSUPPORTED" };
  expect(get("tp-mode-active-handoff").onPress).toBeUndefined();
  expect(get("tp-rule-mode-active-handoff").disabled).toBe(true);
  expect(JSON.stringify(rules(c, 320))).toContain("Boundary unsupported");
  expect(get("tp-rules-save").disabled).toBe(true);
  get("tp-mode-new-only").onPress();
  Object.assign(c.ctx.services.Dialog, { ConfirmAsync: async () => true });
  get("tp-rules-save").onPress();
  await Bun.sleep(0);
  expect(calls).toContain("orchestratorSave");
  expect(c.state.drafts.orchestrator).toBeUndefined();
});

test("quota labels are local even when ready and unavailable wire labels contain private text", () => {
  const { c } = fixture(() => ({}));
  const editor = snapshot().editor!;
  const labels = ["Error: synthetic failure", "/synthetic/private/path", "account@synthetic.invalid"];
  editor.quotaSources = [
    { provider: "openai", period: "five_hour", label: labels[0], state: "ready", supported: ["remaining"] },
    { provider: "zhipu", period: "week", label: labels[1], state: "ready", supported: ["remaining"] },
    { provider: "openai", period: "week", label: labels[2], state: "unavailable", supported: ["remaining"] },
  ];
  // Exercise the rendering boundary independently of wire rejection.
  c.patch({ editor });
  const view = conditions(c, { id: "n", type: "remaining", op: "gte", value: 25,
    source: { provider: "openai", period: "week" } }, () => {});
  expect(control(view, "tp-condition-n-source").options.map((v: any) => v.label)).toEqual(["OpenAI · 5h", "Zhipu · Weekly"]);
  expect(JSON.stringify(view)).toContain("Unavailable source · OpenAI · Weekly");
  for (const text of labels) expect(JSON.stringify(view)).not.toContain(text);
  c.dispose();
});

test("all condition types, multi-account choices, unavailable preservation and bounded groups", async () => {
  const data = snapshot();
  data.editor!.quotaSources = [["openai", "week"], ["zhipu", "five_hour"], ["opaque", "week"], ["openai", "month"]]
    .map(([provider, period]) => ({ provider, period,
      label: `${provider} · ${period}`, state: "ready", supported: ["remaining", "pacing-surplus", "window-state", "reset-by"] }));
  const { c } = fixture(() => ({ data }));
  await c.refresh();
  let value: TeamCondition = { id: "n", type: "remaining", op: "gte", value: 25, source: { provider: "zhipu", period: "week" } };
  const render = () => conditions(c, value, (v) => { value = v; });
  expect(JSON.stringify(render())).toContain("Unavailable source");
  control(render(), "tp-condition-n-op").onChange({ value: "lt" });
  expect(value.source).toEqual({ provider: "zhipu", period: "week" });
  const select = control(render(), "tp-condition-n-source");
  expect(select.options.map((v: any) => v.label)).toEqual(["OpenAI · Weekly", "Zhipu · 5h"]);
  select.onChange({ value: "0" });
  expect(value.source.provider).toBe("openai");
  for (const type of ["pacing-surplus", "window-state", "reset-by", "weekday", "time-range", "normal-task", "not"]) {
    control(render(), "tp-condition-n-type").onChange({ value: type });
    expect(value).toMatchObject({ type });
    if (type === "window-state" || type === "reset-by") {
      expect(value.source).toEqual({ provider: "zhipu", period: "five_hour" });
      expect(control(render(), "tp-condition-n-source").options).toHaveLength(1);
    }
    if (type === "time-range") expect(JSON.stringify(render())).toContain("Overnight");
  }
  control(render(), "tp-condition-add").onPress();
  expect(value).toMatchObject({ type: "all" });
  control(render(), `tp-condition-${value.id}-type`).onChange({ value: "any" });
  expect(value).toMatchObject({ type: "any" });
  for (let i = 0; i < 6; i++) control(render(), "tp-condition-add").onPress();
  expect(control(render(), "tp-condition-add").disabled).toBe(true);
  expect(control(render(), "tp-group-add").disabled).toBe(true);
});

test("400ms debounced read-only dry run rejects stale drafts and shows blocked later winner", async () => {
  const evaluation: Evaluation = { trigger: "manual", at: 1, winner: "later", authorized: false, reason: "EARLIER_UNKNOWN",
    targetPreset: "base", targetModel: null, wouldChange: false, affectedRunningChildren: 3, plan: [],
    trace: (["unknown", "false", "disabled", "true"] as const).map((outcome) => ({ ruleID: outcome, outcome, unknownNodeIDs: [] })) };
  let finish!: () => void;
  const { c, calls } = fixture((method, input) => {
    if (method === "panelSnapshot") return { data: snapshot() };
    if (method === "indicator") return { data: snapshot().summary };
    const reply = { data: { ...evaluation, draftID: input.draftID } };
    if (!finish) return new Promise((resolve) => { finish = () => resolve(reply); });
    return reply;
  });
  const signal = { Connect: () => ({ Connected: true, Disconnect() {} }) };
  const services = c.ctx.services;
  Object.assign(services.App, { RouteChanged: signal, VisibilityChanged: signal });
  Object.assign(services.Sessions, { Changed: signal, RoutedChanged: signal });
  Object.assign(services.Server, { Connected: signal, OnEvent: () => signal });
  Object.assign(services, { Models: { Changed: signal }, Theme: { Changed: signal }, I18n: { Changed: signal } });
  await c.refresh();
  c.patch({ page: "rules" });
  polling(c);
  try {
    const add = () => control(rules(c, 760), "tp-rule-add").onPress();
    add();
    add();
    expect(calls).not.toContain("dryRun");
    await Bun.sleep(450);
    expect(calls.filter((m) => m === "dryRun")).toHaveLength(1);
    add();
    finish();
    await Bun.sleep(0);
    expect(c.state.evaluation).toBeUndefined();
    await Bun.sleep(450);
    expect(control(evaluator(c), "tp-rule-winner")).toBeDefined();
    expect(control(evaluator(c), "tp-evaluation-block").role).toBe("alert");
    expect(JSON.stringify(evaluator(c))).toContain("Running subagents affected · 3");
    expect(calls.every((m) => ["dryRun", "indicator", "panelSnapshot"].includes(m))).toBe(true);
    add();
    expect(c.state.evaluation).toBeUndefined();
  } finally { c.dispose(); }
});
