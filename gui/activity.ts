import type { WindowController } from "./controller.ts";
import type { HistoryPage, RoutingEventKind } from "./model.ts";
import { active, modelLabel } from "./derive.ts";
import { button, header, progress } from "./kit.ts";
import { reason, tr } from "./copy.ts";
import { note } from "./theme.ts";

const kinds: RoutingEventKind[] = ["routing", "preset", "handoff", "settings"];
// Cursors are filter-specific. Associate the filter with the exact page, never a different route.
const filters = new WeakMap<HistoryPage, RoutingEventKind>();

export function activity(c: WindowController): UiNode {
  const { ui } = c;
  const { operations, history, snapshot, generation, scope } = c.state;
  const filter = history && filters.get(history);
  async function load(kind?: RoutingEventKind, cursor?: string) {
    if (c.state.history !== history) return;
    const page = await c.read("history", { ...(kind && { kind }), ...(cursor && { cursor }), limit: 25 });
    if (!page || !c.current(generation) || c.state.history !== page) return;
    const events = cursor && history && !page.reset ? [...history.events, ...page.events] : page.events;
    const merged = { ...page, events: [...new Map(events.map((e) => [e.seq, e])).values()] };
    if (kind) filters.set(merged, kind);
    c.patch({ history: merged });
  }
  return ui.col({ key: "tp-activity", gap: 6 }, [
    header(c, tr(c, "Activity · Owning tree", "活动 · 所属会话树")),
    ...operations.filter(active).flatMap((op) => [
      progress(c, op),
      button(c, `tp-reconcile-${op.operationID}`, tr(c, "Reconcile", "核对状态"),
        () => c.reconcile(op.operationID), !!c.state.pendingWrite),
    ]),
    !scope?.sessionID && ui.text(tr(c, "Open a session to inspect tree activity.", "请打开会话查看活动。"), note),
    scope?.sessionID && ui.row({ gap: 5, wrap: true }, [
      ui.select({ key: "tp-history-kind", value: filter ?? "",
        options: [{ value: "", label: tr(c, "All events", "所有事件") }, ...kinds.map((value) => ({ value, label: value }))],
        onChange: c.guard(({ value }: UiEvent) => {
          const kind = kinds.find((v) => v === value);
          if (kind || value === "") void load(kind);
        }) }),
      button(c, "tp-history-refresh", tr(c, "Load history", "加载历史"), () => load(filter)),
    ]),
    ...(history?.events ?? snapshot?.recent ?? []).map((event) => {
      const time = new Date(event.at);
      return ui.col({ key: `tp-event-${event.seq}`, gap: 2 }, [
        ui.text([event.kind, event.role, event.result, reason(c, event.reason)].filter(Boolean).join(" · "), { wrap: true }),
        ui.text([Number.isFinite(time.getTime()) && time.toISOString(), event.trigger, event.ruleID, event.preset,
          (event.from || event.to) && `${modelLabel(event.from)} → ${modelLabel(event.to)}`].filter(Boolean).join(" · "), note),
      ]);
    }),
    history?.nextCursor && button(c, "tp-history-more", tr(c, "Load more", "加载更多"), () => load(filter, history.nextCursor!)),
  ]);
}
