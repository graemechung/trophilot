import type { WindowController } from "./controller.ts";
import { reason, tr } from "./copy.ts";
import { sameRevision } from "./drafts.ts";
import { globalRecovery } from "./settings.ts";

export function launcher(c: WindowController, add: (item: Contribution) => void): void {
  const { ctx, ui } = c;
  const { App, Composer, Dialog, Tabs } = ctx.services;
  let confirming = false;
  let attempted: { generation: number; verified: boolean } | undefined;
  function eligible(props: DraftSlotProps) {
    const { scope, generation, visible } = c.state;
    try {
      return visible && c.current(generation) && scope?.server === "local" && !scope.sessionID &&
        (props.server === "local" || props.server === "sidecar") && props.directory === scope.directory &&
        App.Route().kind === "draft" && Composer.Active() && Composer.Directory() === scope.directory && Composer.IsEmpty() === true;
    } catch {
      return false;
    }
  }
  add(ctx.AddSlot({
    at: "new-session.composer.after", id: "preset-launcher",
    render: (_, props) => {
      const { launchOptions, generation, revisions, scope, capabilities, uncertain, error } = c.state;
      if (!eligible(props) || !scope) return null;
      if (uncertain) return globalRecovery(c);
      if (!capabilities?.launcher.available || !launchOptions?.canCreate) return null;
      if (attempted?.generation === generation && attempted.verified)
        return ui.text(tr(c, "Session created. Check your tabs.", "会话已创建，请检查标签页。"), { role: "status" });
      if (attempted?.generation === generation)
        return ui.text(tr(c, "Creation not verified. Check sessions before starting another.", "创建未确认，请先检查会话。"), { role: "alert", wrap: true });
      const canLaunch = (name: string) => c.current(generation) && eligible(props) && c.allowed("launchPreset") &&
        sameRevision(revisions, c.state.revisions) && c.state.launchOptions?.canCreate &&
        c.state.launchOptions.presets.some((p) => p.name === name) && attempted?.generation !== generation;
      async function launch(name: string) {
        if (confirming || !name || !canLaunch(name)) return;
        confirming = true;
        try {
          const confirmed = await Dialog.ConfirmAsync({
            title: tr(c, "Start a new session?", "开始新会话？"),
            body: `${name} · ${tr(c, "Create an empty session. No draft will be sent.", "创建空会话，不会发送草稿。")}`,
            confirmLabel: tr(c, "Start", "开始"),
          });
          if (confirmed !== true || !canLaunch(name)) return;
          const result = await c.write("launchPreset", { presetName: name }, revisions);
          if (!result || !c.current(generation)) return;
          if (result.state === "blocked") {
            c.patch({ error: result.reason ?? "UNAUTHORIZED" });
            return;
          }
          attempted = { generation, verified: result.state === "verified" && !!result.sessionID };
          if (result.state === "verified" && result.sessionID && eligible(props)) {
            Tabs.Open({ server: "local", sessionId: result.sessionID, focus: true });
          }
          c.patch({});
        } catch {
          if (c.current(generation)) c.patch({ error: "HOST_UNSUPPORTED" });
        } finally {
          confirming = false;
        }
      }
      // ConfirmAsync has no element key in 1.22; key the confirmation trigger region.
      return ui.row({ key: "tp-launch-confirm", gap: 6, wrap: true }, [
        ui.text(tr(c, "Start with:", "启动预设：")),
        ui.select({ key: "tp-launcher", value: "", disabled: !c.allowed("launchPreset"),
          options: [{ value: "", label: tr(c, "Follow global", "跟随全局") },
            ...launchOptions.presets.map(({ name }) => ({ value: name, label: name }))],
          onChange: c.guard(({ value }: UiEvent) => { if (value) void launch(value); }) }),
        error && ui.text(reason(c, error), { role: "alert", wrap: true }),
      ]);
    },
  }));
}
