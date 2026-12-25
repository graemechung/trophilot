import type { WindowController } from "./controller.ts";
import type { Gate, OrchestratorConfig, OrchestratorRule, RoutingMode, RuleSet, TeamRule } from "./model.ts";
import { openPicker } from "./picker.ts";
import { reason, tr } from "./copy.ts";
import { modelLabel } from "./derive.ts";
import { button, header } from "./kit.ts";
import { card, note } from "./theme.ts";
import { conditions } from "./conditions.ts";
import { evaluator } from "./evaluator.ts";
import { sameRevision } from "./drafts.ts";

const modes: RoutingMode[] = ["new-only", "idle-and-new", "active-handoff"];
export function modeGate(c: WindowController, mode: RoutingMode): Gate | undefined {
  const caps = c.state.capabilities;
  if (mode === "new-only") return { available: true };
  if (mode === "idle-and-new") return caps?.idleSwitch;
  return caps?.stepHandoff.available ? caps.orchestratorHandoff : caps?.stepHandoff;
}

export function modeSelector(c: WindowController, key: string, value: RoutingMode | undefined,
  change: (mode: RoutingMode | undefined) => void, inherited?: RoutingMode, disabled = false) {
  const { ui } = c;
  const labels = {
    "new-only": tr(c, "New sessions only", "仅新会话"),
    "idle-and-new": tr(c, "Idle and new sessions", "空闲和新会话"),
    "active-handoff": tr(c, "Active handoff", "运行中交接"),
  };
  return ui.col({ key, gap: 4 }, [
    inherited && ui.text(value ? tr(c, "Rule override", "规则覆盖") : tr(c, "Inherited default", "继承默认值"), note),
    inherited && button(c, `${key}-inherit`, `${tr(c, "Inherit", "继承")} · ${labels[inherited]}`, () => change(undefined), disabled || !value),
    ...modes.flatMap((mode) => {
      const gate = modeGate(c, mode);
      return [
        button(c, `${key}-${mode}`, `${value === mode ? "✓ " : ""}${labels[mode]}`,
          () => { if (modeGate(c, mode)?.available) change(mode); }, disabled || !gate?.available),
        !gate?.available && ui.text(reason(c, gate?.reason ?? "HOST_UNSUPPORTED"), note),
      ];
    }),
    !inherited && ui.text(tr(c, "Active handoff waits for the current tool to finish, then switches and requests continuation at a step boundary.",
      "运行中交接等待工具完成，在步骤边界切换模型并请求继续。"), note),
  ]);
}

type Rule = TeamRule | OrchestratorRule;
function list<R extends Rule>(c: WindowController, rows: R[], update: (rows: R[]) => void,
  create: (id: string) => R, action: (row: R, edit: (next: R) => void) => UiNode) {
  const { ui } = c;
  const t = (en: string, zh: string) => tr(c, en, zh);
  function fresh() {
    let i = 1;
    while (rows.some((row) => row.id === `rule-${i}`)) i++;
    return `rule-${i}`;
  }
  return ui.col({ gap: 8 }, [
    ...rows.map((row, i) => {
      const edit = (next: R) => update(rows.map((r, j) => j === i ? next : r));
      function move(j: number) {
        const copy = rows.slice();
        copy.splice(i, 1);
        copy.splice(j, 0, row);
        update(copy);
      }
      const focused = c.state.focusedRuleID === row.id;
      return ui.col({ key: row.id, ...card, ...(focused && { border: "status-success" as const }) }, [
        focused && ui.text(t("From routing explanation", "来自路由说明"), { key: "tp-rule-focused", role: "status" }),
        header(c, `${i + 1}. ${row.id}`),
        ui.row({ gap: 4, wrap: true }, [
          ui.switch({ key: "tp-rule-enabled", label: t("Enabled", "启用"), checked: row.enabled,
            onChange: c.guard(({ checked }: UiEvent) => { if (typeof checked === "boolean") edit({ ...row, enabled: checked }); }) }),
          button(c, "tp-rule-up", t("Up", "上移"), () => move(i - 1), i === 0),
          button(c, "tp-rule-down", t("Down", "下移"), () => move(i + 1), i === rows.length - 1),
          button(c, "tp-rule-duplicate", t("Duplicate", "复制"), () =>
            update([...rows.slice(0, i + 1), { ...row, id: fresh(), enabled: false }, ...rows.slice(i + 1)]), rows.length >= 16),
          button(c, "tp-rule-remove", t("Remove", "移除"), () => update(rows.filter((_, j) => j !== i))),
        ]),
        conditions(c, row.when, (when) => edit({ ...row, when })),
        action(row, edit),
      ]);
    }),
    button(c, "tp-rule-add", t("Add rule", "添加规则"), () => update([...rows, create(fresh())]), rows.length >= 16),
  ]);
}

function blank(id: string): TeamRule & OrchestratorRule {
  return { id, enabled: false, when: { id: "c1", type: "normal-task", value: true }, then: { type: "observe" } };
}

export function rules(c: WindowController, width: number): UiNode {
  const { ui } = c;
  const { rulesTab, editor, drafts, bases, revisions, capabilities, conflictState } = c.state;
  const t = (en: string, zh: string) => tr(c, en, zh);
  const team = rulesTab === "team";
  const kind = team ? "rules" : "orchestrator";
  const draft = drafts[kind];
  const method = team ? "rulesSave" : "orchestratorSave";
  const gate = capabilities?.automaticRouting;
  const conflict = conflictState === kind || (!!bases[kind] && !!revisions && !sameRevision(bases[kind], revisions));
  function current() {
    return c.state.rulesTab === rulesTab && c.state.drafts[kind] === draft;
  }
  const teamValue: RuleSet = drafts.rules?.value ?? editor?.team ?? {
    rules: [], fallback: { type: "select", preset: editor?.presets[0]?.name ?? "" },
  };
  const orch: OrchestratorConfig = drafts.orchestrator?.value ?? editor?.orchestrator ?? {
    version: 3, enabled: false, mode: editor?.settings.orchestratorMode ?? "new-only", rules: [], fallback: null,
  };
  const changeTeam = (patch: Partial<RuleSet>) => {
    if (current()) c.draft({ kind: "rules", value: { ...teamValue, ...patch } });
  };
  const changeOrch = (patch: Partial<OrchestratorConfig>) => {
    if (current()) c.draft({ kind: "orchestrator", value: { ...orch, ...patch } });
  };
  const observe = t("Observe only", "仅观察");
  function preset(key: string, value: string, set: (preset: string) => void, optional = false) {
    const options = (editor?.presets ?? [])
      .filter(({ name }) => !optional || ["default", "opencode-go", "zhipu"].includes(name))
      .map(({ name }) => ({ label: name, value: name }));
    if (optional) options.unshift({ label: observe, value: "" });
    return ui.select({ key, value, placeholder: `${value} · ${t("Unavailable", "不可用")}`, options,
      onChange: c.guard((e: UiEvent) => { if (e.value !== undefined && options.some((o) => o.value === e.value)) set(e.value); }) });
  }
  const tabs = ui.segmented({ key: "tp-rule-tabs", showLabels: true, value: `tp-rule-${rulesTab}`,
    items: [{ id: "tp-rule-team", label: t("Team Rules", "团队规则") },
      { id: "tp-rule-orchestrator", label: t("Orchestrator Rules", "协调器规则") }],
    onChange: c.guard(({ value }: UiEvent) => {
      if (value === "tp-rule-team" || value === "tp-rule-orchestrator")
        c.patch({ rulesTab: value === "tp-rule-team" ? "team" : "orchestrator", focusedRuleID: undefined });
    }) });
  if (!editor) return ui.col({}, [tabs, ui.text(reason(c, "CONFIG_UNAVAILABLE"))]);
  const noCatalog = !capabilities?.catalogRead.available;
  const fallback = header(c, t("Fallback", "回退"));
  const body = team ? [
    list<TeamRule>(c, teamValue.rules, (rules) => changeTeam({ rules }), blank, (row, edit) =>
      preset("tp-rule-preset", row.then.type === "select" ? row.then.preset : "", (name) =>
        edit({ ...row, then: name ? { type: "select", preset: name } : { type: "observe" } }), true)),
    fallback,
    preset("tp-rule-fallback", teamValue.fallback.preset, (preset) => changeTeam({ fallback: { type: "select", preset } })),
  ] : [
    modeSelector(c, "tp-mode", orch.mode, (mode) => mode && changeOrch({ mode })),
    ui.row({ gap: 5 }, [ui.text(t("Enable orchestrator routing", "启用协调器路由")),
      ui.switch({ key: "tp-orchestrator-enabled", checked: orch.enabled, onChange: c.guard(({ checked }: UiEvent) => {
        if (typeof checked === "boolean") changeOrch({ enabled: checked });
      }) })]),
    list<OrchestratorRule>(c, orch.rules, (rules) => changeOrch({ rules }), blank, (row, edit) => {
      const then = row.then;
      const selected = then.type === "select" ? then : undefined;
      return ui.col({ gap: 4 }, [
        ui.text(selected ? modelLabel(selected.model) : observe, note),
        button(c, "tp-rule-model", t("Choose model & variant", "选择模型与变体"), () =>
          openPicker(c, selected?.model, (model) => edit({ ...row, then: { ...selected, type: "select", model } })), noCatalog),
        selected && button(c, "tp-rule-observe", observe, () => edit({ ...row, then: { type: "observe" } })),
        selected && modeSelector(c, "tp-rule-mode", selected.mode, (mode) =>
          edit({ ...row, then: { type: "select", model: selected.model, ...(mode && { mode }) } }), orch.mode),
      ]);
    }),
    fallback,
    button(c, "tp-rule-fallback", orch.fallback ? modelLabel(orch.fallback) : t("None · Choose model", "无 · 选择模型"),
      () => openPicker(c, orch.fallback ?? undefined, (fallback) => changeOrch({ fallback })), noCatalog),
    orch.fallback && button(c, "tp-fallback-clear", t("None", "无"), () => changeOrch({ fallback: null })),
  ];
  const modesAllowed = () => modeGate(c, orch.mode)?.available && orch.rules.every(({ then }) =>
    then.type !== "select" || !then.mode || modeGate(c, then.mode)?.available);
  const canSave = () => current() && !!draft && !conflict && c.allowed(method) && !!c.state.capabilities?.automaticRouting.available &&
    (team ? !!teamValue.fallback.preset : !!modesAllowed());
  async function save() {
    if (!draft || !canSave()) return;
    const commit = c.guard(() => {
      if (!canSave()) return;
      if (draft.kind === "rules") void c.write("rulesSave", { value: draft.value }, revisions);
      else void c.write("orchestratorSave", { value: draft.value }, revisions);
    });
    if ((await c.ctx.services.Dialog.ConfirmAsync({
      title: team ? t("Save team rules?", "保存团队规则？") : t("Save orchestrator rules?", "保存协调器规则？"),
      body: `${draft.value.rules.filter((row) => row.enabled).length} ${t("enabled rules · Fallback", "条启用规则 · 回退")} · ${team ? teamValue.fallback.preset : modelLabel(orch.fallback)}`,
    }).catch(() => false)) === true) commit();
  }
  const form = ui.col({ grow: 1, gap: 8 }, [
    !gate?.available && ui.text(reason(c, gate?.reason ?? "HOST_UNSUPPORTED"), note),
    capabilities && !capabilities.configurationWrite.available && ui.text(reason(c, capabilities.configurationWrite.reason), note),
    ...body,
    conflict && ui.text(t("Revision conflict. Draft kept. Discard to reload saved rules.", "版本冲突，已保留草稿。放弃草稿可重新加载。"), { role: "alert", wrap: true }),
    button(c, "tp-rules-save", t("Review & save", "检查并保存"), save, !canSave()),
    draft && button(c, "tp-rules-discard", t("Discard draft", "放弃草稿"), () => { if (current()) c.discard(kind); }, !!c.state.pendingWrite),
  ]);
  return ui.col({ gap: 8 }, [tabs, width >= 760
    ? ui.row({ gap: 10 }, [form, ui.col({ w: 300 }, [evaluator(c)])])
    : ui.col({ gap: 8 }, [evaluator(c), form])]);
}
