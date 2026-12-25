import type { WindowController } from "./controller.ts";
import { presetName, status, active } from "./derive.ts";
import { tr } from "./copy.ts";
import { home } from "./home.ts";
import { matches } from "./scope.ts";
import { button } from "./kit.ts";

export function indicatorLabel(c: WindowController, compact = false) {
  const s = c.state;
  const labels = {
    error: tr(c, "Check routing", "检查路由"),
    pending: `${tr(c, "Handoff", "交接")} ${Math.max(s.summary?.pending ?? 0, s.operations.filter(active).length)}`,
    warning: tr(c, "Check rules", "检查规则"),
    quota: tr(c, "Check quota", "检查额度"),
    auto: tr(c, "Auto ✓", "自动 ✓"),
    off: tr(c, "Auto off", "自动关闭"),
  };
  return `${compact ? "" : "Trophilot · "}${presetName(s.summary)} · ${labels[status(s)]}`;
}
export function indicator(c: WindowController, add: (item: Contribution) => void) {
  const { ctx } = c,
    { Popover } = ctx.services;
  const show = (placement: string) =>
    c.state.uiPrefs.placement === placement &&
    c.state.editor?.settings.indicatorEnabled !== false &&
    !!c.state.scope?.sessionID &&
    c.current(c.state.generation);
  const toggle = (anchorKey?: string) => {
    Popover.Toggle({ id: "home", anchorKey, triggerKey: anchorKey });
    if (Popover.IsOpen("home")) void c.refresh();
  };
  add(
    ctx.AddSlot({
      id: "indicator",
      at: "session.header",
      render: (_, p) =>
        show("header") && matches(c.state.scope, p)
          ? button(c, "tp-indicator", indicatorLabel(c, p.compact), () => toggle("tp-indicator"))
          : null,
    }),
  );
  add(
    ctx.AddComposerPill({
      id: "indicator-composer",
      show: (p) => (show("composer") && matches(c.state.scope, p) ? { label: indicatorLabel(c, true) } : null),
      renderMenu: (_, p) => (show("composer") && matches(c.state.scope, p) ? home(c) : null),
    }),
  );
  add(
    ctx.AddTitlebarItem({
      id: "indicator-titlebar",
      alwaysInTitlebar: true,
      show: () => (show("titlebar") ? { label: indicatorLabel(c, true), icon: "sliders" } : null),
      run: () => {
        if (show("titlebar")) toggle();
      },
    }),
  );
  add(
    ctx.AddPopover({
      id: "home",
      width: 380,
      title: "Trophilot",
      render: () => (c.current(c.state.generation) ? home(c) : null),
    }),
  );
}
