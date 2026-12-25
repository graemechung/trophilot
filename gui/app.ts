import { WindowController } from "./controller.ts";
import { polling } from "./polling.ts";
import { indicator } from "./indicator.ts";
import { applyDialog, conflictDialog } from "./apply.ts";
import { picker } from "./picker.ts";
import { footer } from "./footer.ts";
import { launcher } from "./launcher.ts";
import { settings } from "./settings.ts";
import { windowPanel } from "./view.ts";
import { matches } from "./scope.ts";
import { quick } from "./home.ts";
import { tr } from "./copy.ts";
import type { Prefs } from "./store.ts";

export function app(ctx: WindowContext, ui: UiLibrary, spec: PanelSpec) {
  const c = new WindowController(ctx, ui);
  const add = (item: Contribution) => {
    c.cleanup.add(() => item.Withdraw());
  };
  try {
    const signal = ctx.CreateSignal();
    const disposal = ctx.Disposing.Connect(() => c.dispose());
    if (!disposal.Connected || typeof signal.Fire !== "function") throw Error();
    c.cleanup.add(() => disposal.Disconnect());
    const pref = ctx.services.Store.Value<Prefs>("interface", c.state.uiPrefs);
    function load(value: Prefs) {
      if (
        value &&
        ["header", "composer", "titlebar", "hidden"].includes(value.placement) &&
        ["auto", "en", "zh-Hans"].includes(value.language)
      )
        c.patch({
          uiPrefs: { placement: value.placement, language: value.language, refreshIntervalMs: value.refreshIntervalMs },
        });
    }
    load(pref.Get());
    const changes = pref.Changed.Connect(load);
    c.cleanup.add(() => changes.Disconnect());
    c.cleanup.add(
      c.store.subscribe(() => {
        try {
          const saved = pref.Get(),
            current = c.state.uiPrefs;
          if (
            saved?.placement !== current.placement ||
            saved?.language !== current.language ||
            saved?.refreshIntervalMs !== current.refreshIntervalMs
          )
            pref.Set(current);
          signal.Fire();
        } catch {
          c.dispose();
        }
      }),
    );
    polling(c);
    add(
      ctx.AddPanel({
        ...spec,
        description: "Trophilot",
        render: (_, props) => windowPanel(c, props),
        onClose: () => c.revoke(),
        onFocus: (props) => {
          if (matches(c.state.scope, props)) void c.refresh();
        },
      }),
    );
    indicator(c, add);
    for (const [id, render] of [
      ["model-picker", picker],
      ["apply-review", applyDialog],
      ["revision-conflict", conflictDialog],
    ] as const) {
      add(
        ctx.AddDialog({
          id,
          title: "Trophilot",
          render: () => (c.state.activeDialog === id && c.current(c.state.generation) ? render(c) : null),
          onDismiss: () => {
            if (c.state.activeDialog === id) c.patch({ activeDialog: undefined, picker: undefined, review: undefined });
          },
        }),
      );
    }
    let settingsGeneration = -1;
    add(
      ctx.AddSettingsPage({
        id: "preferences",
        title: "Trophilot",
        icon: "sliders",
        render: () => {
          const g = c.global();
          if (g !== c && g.state.scope?.server === "local" && settingsGeneration !== c.state.generation) {
            settingsGeneration = c.state.generation;
            const { generation } = g.state;
            void Promise.resolve().then(() => {
              if (g.current(generation)) void g.refresh();
            });
          }
          const page = settings(g, true);
          if (!g.manualRecovery) return page;
          return ui.col({ gap: 6 }, [
            ui.text(
              tr(
                g,
                "Manual recovery required. The restore receipt is missing. Check both files independently; do not retry.",
                "需手动恢复。缺少恢复回执，请分别检查两个文件，切勿重试。",
              ),
              { role: "alert", wrap: true },
            ),
            page,
          ]);
        },
      }),
    );
    add(ctx.AddCommand({ id: "open", title: "Open Trophilot", run: () => c.open("presets") }));
    add(ctx.AddCommand({ id: "rules", title: tr(c, "Open Rules", "打开规则"), run: () => c.open("rules") }));
    add(
      ctx.AddCommand({
        id: "handoff",
        title: tr(c, "Handoff this subagent", "交接此子代理"),
        enabled: () => c.allowed("quickHandoff"),
        run: () => quick(c),
      }),
    );
    footer(c, add);
    launcher(c, add);
  } catch {
    c.dispose();
    throw Error();
  }
}
