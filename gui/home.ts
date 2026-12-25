import type { WindowController } from "./controller.ts";
import type { Page } from "./store.ts";
import { button, header, progress, scopeStrip } from "./kit.ts";
import { reason, tr } from "./copy.ts";
import { modelLabel } from "./derive.ts";
import { review } from "./apply.ts";
import { openPicker } from "./picker.ts";
import { note } from "./theme.ts";

export const pages: Page[] = ["presets", "rules", "settings"];
export const pageTitle = (c: WindowController, p: Page) =>
  p === "presets" ? tr(c, "Presets", "预设") : p === "rules" ? tr(c, "Rules", "规则") : tr(c, "Settings", "设置");
export function quick(c: WindowController) {
  const model = c.state.summary?.quickHandoff.target;
  if (model && c.allowed("quickHandoff")) void c.write("quickHandoff", { model });
}
export function childAction(c: WindowController) {
  const s = c.state.summary;
  if (!s || s.current.root) return null;
  const { current, quickHandoff: hint, capabilities: g } = s;
  const gate = [
    g.stepHandoff,
    g.childHandoff,
    current.handoff,
    ...(current.activity === "idle" ? [g.idleSwitch] : []),
  ].find((x) => !x.available);
  return c.ui.col({ gap: 6 }, [
    hint.target && c.ui.text(`→ ${modelLabel(hint.target)}`, { wrap: true }),
    hint.target
      ? button(
          c,
          "tp-handoff-current",
          tr(c, "Handoff this subagent", "交接此子代理"),
          () => hint.target && c.write("quickHandoff", { model: hint.target }),
          !c.allowed("quickHandoff"),
        )
      : button(
          c,
          "tp-handoff-current",
          tr(c, "Choose handoff model…", "选择交接模型…"),
          () =>
            openPicker(c, undefined, (model) => void c.write("handoffStart", { target: { kind: "current" }, model })),
          !!gate ||
            s.sessionPolicy === "locked" ||
            hint.reason === "SESSION_LOCKED" ||
            !current.roleProven ||
            !c.allowed("handoffStart"),
        ),
    (gate || hint.reason) && c.ui.text(reason(c, gate && !gate.available ? gate.reason : hint.reason), note),
  ]);
}
export function home(c: WindowController): UiNode {
  const { ui } = c,
    { summary: s, editor, snapshot, operations } = c.state;
  const presets = editor?.presets ?? [];
  const e = snapshot?.evaluation;
  return ui.col({ key: "tp-home", pad: 12, gap: 10, maxH: 600, scrollY: true }, [
    scopeStrip(c),
    childAction(c),
    ...operations.map((op) => progress(c, op)),
    s &&
      ui.row({ gap: 8 }, [
        header(c, tr(c, "Tree Auto", "会话树自动模式")),
        ui.switch({
          key: "tp-auto",
          label: "Auto",
          checked: s.auto,
          disabled: !c.allowed("rootAuto"),
          onChange: c.guard(() => void c.write("rootAuto", { enabled: !s.auto })),
        }),
      ]),
    s &&
      ui.select({
        key: "tp-policy",
        label: tr(c, "Session policy", "会话策略"),
        value: s.sessionPolicy,
        disabled: !c.allowed("sessionPolicySet"),
        options: [
          { value: "inherit", label: tr(c, "Inherit", "继承") },
          { value: "locked", label: tr(c, "Locked", "锁定") },
        ],
        onChange: c.guard(({ value }: UiEvent) => {
          if (value === "inherit" || value === "locked") void c.write("sessionPolicySet", { policy: value });
        }),
      }),
    ui.select({
      key: "tp-switch-preset",
      placeholder: tr(c, "Switch preset…", "切换预设…"),
      disabled: !c.allowed("presetApply"),
      options: presets.map((p) => ({ value: p.name, label: p.name })),
      onChange: c.guard(({ value }: UiEvent) => {
        const preset = presets.find((p) => p.name === value);
        if (preset) void review(c, { kind: "preset", preset, previousName: preset.name }, "apply");
      }),
    }),
    e && ui.text(`${tr(c, "Running subagents affected", "受影响的运行中子代理")} · ${e.affectedRunningChildren}`, note),
    s &&
      button(
        c,
        "tp-routing",
        `${e?.winner ?? tr(c, "Routing", "路由")} · ${reason(c, s.hold ?? e?.reason) || s.targetPreset || modelLabel(s.targetModel)}`,
        () => {
          const winner = e?.winner ?? null;
          const orchestrator =
            !!e?.targetModel ||
            (!!winner &&
              editor?.orchestrator?.rules.some((r) => r.id === winner) &&
              !editor?.team?.rules.some((r) => r.id === winner));
          c.patch({ rulesTab: orchestrator ? "orchestrator" : "team", focusedRuleID: winner });
          c.open("rules");
        },
      ),
    ...(snapshot?.recent ?? [])
      .slice(0, 3)
      .map((item) =>
        ui.text(
          `${item.kind} · ${item.result} · ${reason(c, item.reason) || item.preset || modelLabel(item.to)}`,
          note,
        ),
      ),
    ui.row(
      { gap: 6 },
      pages.map((page) => button(c, `tp-open-${page}`, pageTitle(c, page), () => c.open(page))),
    ),
  ]);
}
