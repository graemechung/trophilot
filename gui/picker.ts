import type { WindowController } from "./controller.ts";
import type { ModelRef } from "./model.ts";
import { modelLabel } from "./derive.ts";
import { reason, tr } from "./copy.ts";
import { button, header } from "./kit.ts";
import { note } from "./theme.ts";

export function openPicker(c: WindowController, model: ModelRef | undefined, choose: (model: ModelRef) => void) {
  const search = c.ctx.CreateEditor("");
  const listener = search.Changed.Connect(() => c.patch({}));
  const stop = () => {
    listener.Disconnect();
    unsubscribe();
    c.cleanup.delete(stop);
  };
  c.cleanup.add(stop);
  const unsubscribe = c.store.subscribe(() => {
    if (c.state.picker?.search !== search) stop();
  });
  c.patch({ picker: { search, model, choose: c.guard(choose) }, catalog: undefined });
  c.dialog("model-picker");
  if (c.state.capabilities?.catalogRead.available) void c.read("modelCatalog", {});
}
export function picker(c: WindowController): UiNode | null {
  const { picker: p, catalog, capabilities } = c.state;
  if (!p) return null;
  const { ui } = c,
    { model, search } = p;
  const query = search.Text().trim().toLowerCase();
  const models = catalog?.models ?? [];
  const selected = models.find((m) => m.id === model?.id && m.providerID === model.providerID);
  const valid = !!selected?.enabled && (model?.variant === undefined || selected.variants.includes(model.variant));
  const groups = new Map<string, UiNode[]>();
  for (const [i, m] of models.entries()) {
    if (!`${m.providerLabel} ${m.providerID} ${m.name} ${m.id}`.toLowerCase().includes(query)) continue;
    let group = groups.get(m.providerID);
    if (!group) {
      group = [header(c, m.providerLabel)];
      groups.set(m.providerID, group);
    }
    group.push(
      button(
        c,
        `tp-model-${i}`,
        `${m.name} · ${m.id}`,
        () => c.patch({ picker: { ...p, model: { providerID: m.providerID, id: m.id } } }),
        !m.enabled,
      ),
    );
  }
  const gate = capabilities?.catalogRead;
  return ui.col({ gap: 8, pad: 12, scrollY: true, maxH: 560 }, [
    ui.field({
      key: "tp-model-search",
      editor: search,
      placeholder: tr(c, "Search models or providers", "搜索模型或提供商"),
      clearable: true,
    }),
    gate && !gate.available && ui.text(reason(c, gate.reason), note),
    model && ui.text(modelLabel(model), note),
    model && catalog && !valid && ui.badge({ text: tr(c, "Unavailable", "不可用"), variant: "warning" }),
    selected &&
      ui.select({
        key: "tp-variant-select",
        label: tr(c, "Variant", "变体"),
        value: model?.variant ?? "",
        options: [
          { value: "", label: tr(c, "Provider default", "提供商默认值") },
          ...selected.variants.map((value) => ({ value, label: value })),
        ],
        onChange: c.guard((e: UiEvent) => {
          if (e.value !== "" && (!e.value || !selected.variants.includes(e.value))) return;
          c.patch({
            picker: {
              ...p,
              model: { providerID: selected.providerID, id: selected.id, ...(e.value ? { variant: e.value } : {}) },
            },
          });
        }),
      }),
    button(
      c,
      "tp-model-confirm",
      tr(c, "Use model", "使用模型"),
      () => {
        if (model && valid && c.state.picker === p) {
          c.close();
          p.choose(model);
        }
      },
      !valid,
    ),
    ...[...groups.values()].flat(),
    catalog?.nextCursor &&
      button(c, "tp-model-more", tr(c, "More models", "更多模型"), () =>
        c.read("modelCatalog", { cursor: catalog.nextCursor! }),
      ),
  ]);
}
