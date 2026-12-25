import { app } from "./app.ts";
import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import { createController } from "./controller.ts";
import { panel } from "./view.ts";

export default plugin.defineWindow((ctx) => {
  if (ctx.half !== "window" || typeof ctx.AddPanel !== "function") return;
  const unavailable = () => ui.text("Trophilot needs a compatible Rune window and session.");
  const spec: PanelSpec = {
    id: "presets",
    title: "Trophilot",
    description: "Preset policy for future children",
    icon: "sliders",
    launcher: true,
    mobile: { kind: "menu", title: "Trophilot", order: 100, icon: "sliders" },
    render: unavailable,
  };
  try {
    if (ctx.contract !== "1.22" && ctx.contract !== "1.23") throw Error();
    if (typeof ctx.AddSlot === "function") return app(ctx,ui,spec);
    const changed = ctx.CreateSignal();
    if (typeof changed.Fire !== "function") throw Error();
    let disposed = false;
    const stop = () => {
      disposed = true;
      controller.reset();
    };
    const redraw = () => {
      if (disposed) return;
      try {
        changed.Fire();
      } catch {
        // A dead redraw channel must not leave previously rendered buttons live.
        stop();
      }
    };
    const controller = createController(ctx, redraw);
    if (!ctx.Disposing.Connect(stop).Connected) throw Error();
    const route = ctx.services.App.RouteChanged.Connect(() => {
      controller.reset();
      redraw();
    });
    if (!route.Connected) throw Error();
    spec.onClose = () => controller.reset();
    spec.onFocus = props => {
      if (!disposed) controller.focus(props);
    };
    spec.render = (_, props) => {
      if (disposed) return unavailable();
      const { state, act } = controller.snapshot(props);
      return panel(ui, props, state, act);
    };
  } catch {
    // No lifecycle fence, no interactive surface. Do not render host errors.
  }
  ctx.AddPanel(spec);
});
