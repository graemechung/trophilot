import type { WindowController } from "./controller.ts";
import type { TurnEvent } from "./model.ts";
import { modelLabel } from "./derive.ts";
import { reason, tr } from "./copy.ts";
import { button, header } from "./kit.ts";
import { note } from "./theme.ts";
import { validID } from "./contracts.ts";

export function footer(c: WindowController, add: (item: Contribution) => void): void {
  const { ui, ctx } = c;
  const pending = new Set<string>();
  const cache = new Map<string, { events: TurnEvent[]; at: number }>();
  let generation = c.state.generation;
  let selected: TurnEvent | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  function reset() {
    clearTimeout(timer);
    timer = undefined;
    reading = false;
    generation = c.state.generation;
    pending.clear();
    cache.clear();
    selected = undefined;
  }
  c.cleanup.add(reset);
  c.cleanup.add(c.store.subscribe(() => { if (c.state.generation !== generation) reset(); }));
  // Controller tickets supersede earlier reads of the same method. Keep only one batch in flight.
  function schedule() {
    if (reading || timer !== undefined || !pending.size || !c.state.visible) return;
    const token = generation;
    timer = setTimeout(async () => {
      timer = undefined;
      if (!c.current(token) || !c.state.visible) return;
      reading = true;
      const messageIDs = [...pending].slice(0, 32);
      const data = await c.read("turnEvents", { messageIDs });
      if (generation !== token) return;
      reading = false;
      if (!c.current(token)) return;
      for (const id of messageIDs) {
        pending.delete(id);
        const events = data?.events.filter((v) => v.confirmed === true && v.messageID === id) ?? [];
        cache.set(id, { events, at: Date.now() });
      }
      if (data?.events.length) c.patch({});
      schedule();
    }, 30);
  }
  add(ctx.AddSlot({
    at: "session.message.footer", id: "routing-footer",
    render: (_, props) => {
      const id = props.messageId;
      if (props.completed !== true || !props.sessionId || props.sessionId !== c.state.scope?.sessionID ||
        !c.current(generation) || !c.state.visible || !validID(id)) return null;
      const saved = cache.get(id);
      if (!saved?.events.length) {
        if ((!saved || Date.now() - saved.at >= 60_000) && pending.size + cache.size < 4096) {
          pending.add(id);
          schedule();
        }
        return null;
      }
      return ui.col({ gap: 3 }, saved.events.map((event, i) =>
        button(c, i ? `tp-turn-event-${i}` : "tp-turn-event", `${event.kind} · ${event.preset ?? modelLabel(event.to)}`, () => {
          selected = event;
          c.dialog("routing-event");
        })));
    },
  }));
  add(ctx.AddDialog({
    id: "routing-event", title: tr(c, "Routing event", "路由事件"),
    render: () => {
      const e = selected;
      if (!e || c.state.activeDialog !== "routing-event" || !c.current(generation)) return null;
      const time = new Date(e.at);
      return ui.col({ gap: 6 }, [
        header(c, `${e.kind} · ${e.role ?? "—"}`),
        ui.text(`${tr(c, "From", "原模型")} · ${modelLabel(e.from)}`, note),
        ui.text(`${tr(c, "To", "新模型")} · ${modelLabel(e.to)}`, note),
        ui.text(`${tr(c, "Preset", "预设")} · ${e.preset ?? "—"}`, note),
        ui.text(`${tr(c, "Reason", "原因")} · ${reason(c, e.reason) || "—"}`, note),
        ui.text(Number.isFinite(time.getTime()) ? time.toISOString() : "—", note),
      ]);
    },
    onDismiss: () => {
      selected = undefined;
      if (c.state.activeDialog === "routing-event") c.patch({ activeDialog: undefined });
    },
  }));
}
