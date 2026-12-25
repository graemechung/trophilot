import type { WindowController } from "./controller.ts";
import { active } from "./derive.ts";
import { identify, sameScope } from "./scope.ts";
import { refreshInterval } from "./store.ts";
import type { Draft } from "./model.ts";

export function polling(c: WindowController) {
  const { App, Server, Sessions, Models, Theme, I18n } = c.ctx.services;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  function clear() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }
  c.cleanup.add(clear);
  function after(key: string, ms: number, fn: () => void) {
    clearTimeout(timers.get(key));
    const { generation, visible } = c.state;
    if (!visible) return;
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        if (c.current(generation) && c.state.visible) fn();
      }, ms),
    );
  }
  let interval = refreshInterval(c.state.uiPrefs.refreshIntervalMs);
  function overview() {
    const { scope } = c.state;
    if (!c.state.pendingWrite) {
      if (scope?.sessionID) void c.read("indicator", {});
      void c.refresh();
    }
    after("overview", interval, overview);
  }
  let backoff = 1500,
    last = "",
    previewKey = "",
    previewDraft: Draft | undefined,
    pollingGeneration: number | undefined;
  function watch() {
    const s = c.state;
    const nextInterval = refreshInterval(s.uiPrefs.refreshIntervalMs);
    if (interval !== nextInterval) {
      interval = nextInterval;
      after("overview", interval, overview);
    }
    const ops = s.operations.filter(active);
    const uncertain = s.uncertain;
    const signature = JSON.stringify([s.generation, s.visible, s.uncertain, ops.map((o) => [o.operationID, o.phase])]);
    if (signature !== last) {
      backoff = 1500;
      last = signature;
      clearTimeout(timers.get("operation"));
      timers.delete("operation");
    }
    if (
      !timers.has("operation") &&
      pollingGeneration !== s.generation &&
      s.scope?.sessionID &&
      (ops.length || uncertain)
    ) {
      after("operation", backoff, async () => {
        pollingGeneration = s.generation;
        backoff = Math.min(5000, backoff * 1.5);
        const requests: Promise<unknown>[] = ops
          .filter((op) => op.operationID !== uncertain && !c.tracks(op.operationID))
          .map((op) => c.read("operationStatus", { operationID: op.operationID }));
        if (uncertain) requests.push(c.reconcile(uncertain));
        await Promise.allSettled(requests);
        if (pollingGeneration === s.generation) pollingGeneration = undefined;
        if (c.current(s.generation)) watch();
      });
    }
    const draft =
      s.page === "rules"
        ? s.drafts[s.rulesTab === "team" ? "rules" : "orchestrator"]
        : s.page === "presets"
          ? (s.drafts.preset ?? s.drafts.presets)
          : undefined;
    const key = JSON.stringify([
      s.generation,
      s.visible,
      s.page,
      s.rulesTab,
      !!s.review,
      !!s.pendingWrite,
      s.revisions,
    ]);
    if (key !== previewKey || draft !== previewDraft) {
      previewKey = key;
      previewDraft = draft;
      clearTimeout(timers.get("draft"));
      timers.delete("draft");
      if (
        s.scope?.sessionID &&
        s.revisions &&
        !s.review &&
        !s.pendingWrite &&
        (draft || s.page === "rules") &&
        !(draft?.kind === "preset" && !Object.keys(draft.preset.roles).length)
      )
        after("draft", 400, () => {
          // Stored drafts already include their kind. Wrap saved values only at
          // dispatch so a fresh wrapper cannot restart the debounce on every render.
          if (draft) return void c.preview(draft);
          const editor = c.state.snapshot?.editor;
          if (s.rulesTab === "orchestrator") {
            if (editor?.orchestrator) void c.preview({ kind: "orchestrator", value: editor.orchestrator });
          } else if (editor?.team) {
            void c.preview({ kind: "rules", value: editor.team });
          }
        });
    }
  }
  c.cleanup.add(c.store.subscribe(watch));
  watch();
  function connect<T extends unknown[]>(signal: Signal<T>, fn: (...args: NoInfer<T>) => void) {
    const connection = signal.Connect(fn);
    if (!connection.Connected) throw Error();
    c.cleanup.add(() => connection.Disconnect());
  }
  function route() {
    clear();
    c.route();
    after("overview", 0, overview);
  }
  function invalidate() {
    if (!sameScope(c.state.scope, identify(c.ctx))) route();
    else after("overview", 250, overview);
  }
  connect(App.RouteChanged, route);
  connect(Sessions.RoutedChanged, route);
  connect(Sessions.Changed, invalidate);
  connect(Server.Connected, invalidate);
  connect(Server.OnEvent("session.updated"), invalidate);
  connect(Models.Changed, () => {
    c.patch({ catalog: undefined });
    invalidate();
    if (c.state.picker) after("models", 250, () => void c.read("modelCatalog", {}));
  });
  connect(Theme.Changed, () => c.patch({}));
  connect(I18n.Changed, () => c.patch({}));
  connect(App.VisibilityChanged, (visible) => {
    clear();
    c.patch({ visible });
    if (visible) invalidate();
  });
  after("overview", 0, overview);
}
