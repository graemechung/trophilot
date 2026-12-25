import type { WindowController } from "./controller.ts";
import type { PresetDefinition, Role } from "./model.ts";
import { modelLabel } from "./derive.ts";
import { dirty, sameRevision } from "./drafts.ts";
import { reason, tr } from "./copy.ts";
import { button, header } from "./kit.ts";
import { card, note } from "./theme.ts";
import { review, saveTitle } from "./apply.ts";
import { openPicker } from "./picker.ts";
import { validID } from "./contracts.ts";

export const roles: Role[] = [
  "orchestrator",
  "coordinator",
  "oracle",
  "deep",
  "designer",
  "fixer",
  "explorer",
  "ultrabrain",
  "desktop",
];
export function presets(c: WindowController): UiNode {
  const { ui } = c,
    { drafts, editor, selected, summary, capabilities, tree, generation, revisions } = c.state;
  const all = editor?.presets ?? [],
    draft = drafts.preset;
  const saved =
    all.find((p) => p.name === (draft?.previousName ?? selected)) ??
    all.find((p) => p.slim === summary?.root.binding.presetName) ??
    all[0];
  const current = draft?.preset ?? saved;
  const locked = !c.allowed("presetSave"),
    dialog = c.ctx.services.Dialog;
  function capturePrompt() {
    const live = c.captureGesture();
    const expected = revisions && { ...revisions };
    const base: PresetDefinition | undefined = saved && JSON.parse(JSON.stringify(saved));
    return () => {
      if (!live() || !c.current(generation) || c.state.drafts.preset !== draft) return false;
      const fresh = c.state.editor?.presets.find((p) => p.name === base?.name);
      if (!sameRevision(expected, c.state.revisions) || dirty(base, fresh)) {
        c.patch({ error: "REVISION_CONFLICT" });
        return false;
      }
      return true;
    };
  }
  function edit(preset: PresetDefinition) {
    if (draft !== c.state.drafts.preset) return;
    c.draft(draft ? { ...draft, preset } : { kind: "preset", preset, ...(saved ? { previousName: saved.name } : {}) });
  }
  async function nameAction(action: "create" | "duplicate" | "rename", title: string) {
    const promptCurrent = capturePrompt();
    const name = (await dialog.PromptAsync({ title }))?.trim();
    if (!name || !promptCurrent()) return;
    if (!validID(name) || all.some((p) => p.name === name)) {
      c.patch({ error: "INVALID_INPUT" });
      return;
    }
    if (action === "create") c.draft({ kind: "preset", preset: { name, slim: name, roles: {} } });
    else if (current && action === "rename") edit({ ...current, name });
    else if (current && (await c.write("presetDuplicate", { sourceName: current.name, newName: name }, revisions)))
      c.patch({ selected: name });
  }
  function row(role: Role) {
    const mapping = current.roles[role],
      chain = mapping?.models ?? [];
    const disabled = locked || !!mapping?.readonly || !capabilities?.catalogRead.available;
    function pick(index: number) {
      openPicker(c, chain[index], (model) => {
        const models = [...chain];
        models[index] = model;
        edit({ ...current, roles: { ...current.roles, [role]: { ...mapping, models } } });
      });
    }
    const mismatch = chain.length && tree?.nodes.some((n) => n.role === role && dirty(n.model, chain[0]));
    return ui.col({ ...card, key: `tp-role-${role}` }, [
      header(c, role),
      button(
        c,
        `tp-primary-${role}`,
        chain.length ? modelLabel(chain[0]) : tr(c, "Inherited · Choose model", "继承 · 选择模型"),
        () => pick(0),
        disabled,
      ),
      !!mismatch && ui.text(tr(c, "Running model differs", "运行模型不同"), note),
      mapping?.readonlyReason && ui.text(reason(c, mapping.readonlyReason), note),
      ...chain.slice(1).map((m, i) => button(c, `tp-${role}-${i + 1}`, modelLabel(m), () => pick(i + 1), disabled)),
      chain.length > 0 &&
        chain.length < 8 &&
        button(c, `tp-add-${role}`, tr(c, "Add fallback", "添加备用模型"), () => pick(chain.length), disabled),
      chain.length > 0 &&
        button(
          c,
          `tp-remove-${role}`,
          chain.length === 1 ? tr(c, "Inherit", "继承") : tr(c, "Remove last fallback", "移除末尾备用模型"),
          () => {
            const roles = { ...current.roles };
            if (chain.length === 1) delete roles[role];
            else roles[role] = { ...mapping, models: chain.slice(0, -1) };
            edit({ ...current, roles });
          },
          locked || !!mapping?.readonly,
        ),
    ]);
  }
  const create = tr(c, "Create", "新建"),
    duplicate = tr(c, "Duplicate", "复制"),
    rename = tr(c, "Rename", "重命名"),
    remove = tr(c, "Delete", "删除");
  const refs = current?.referencedByRules ?? [];
  const gate = capabilities?.configurationWrite;
  return ui.col({ gap: 8 }, [
    gate && !gate.available && ui.text(reason(c, gate.reason), note),
    ui.select({
      key: "tp-preset-select",
      options: all.map((p) => ({ value: p.name, label: p.name })),
      value: saved?.name,
      disabled: !!draft,
      onChange: c.guard((e: UiEvent) => {
        if (all.some((p) => p.name === e.value)) c.patch({ selected: e.value });
      }),
    }),
    button(c, "tp-create", create, () => nameAction("create", create), locked || !!draft),
    current && button(c, "tp-duplicate", duplicate, () => nameAction("duplicate", duplicate), locked || !!draft),
    current && button(c, "tp-rename", rename, () => nameAction("rename", rename), locked),
    current &&
      button(
        c,
        "tp-delete",
        remove,
        async () => {
          const promptCurrent = capturePrompt();
          if (
            (await dialog.ConfirmAsync({ title: `${remove} ${current.name}?` })) &&
            promptCurrent() &&
            !c.state.drafts.preset
          )
            await c.write("presetDelete", { name: current.name }, revisions);
        },
        locked || !!draft || !!refs.length,
      ),
    !!refs.length && ui.text(`${tr(c, "Referenced by rules", "规则引用")} · ${refs.join(", ")}`, note),
    current && header(c, `${current.name} · Slim ${current.slim}`),
    draft &&
      button(c, "tp-discard", tr(c, "Discard draft", "放弃草稿"), () => c.discard("preset"), !!c.state.pendingWrite),
    ...(current ? roles.map(row) : []),
    button(
      c,
      "tp-save-apply",
      saveTitle(c, "save"),
      () => draft && review(c, draft, "save"),
      !draft || !Object.keys(draft.preset.roles).length || locked || !capabilities?.presetBind.available,
    ),
    button(
      c,
      "tp-save-only",
      saveTitle(c, "only"),
      () => draft && review(c, draft, "only"),
      !draft || !Object.keys(draft.preset.roles).length || locked,
    ),
  ]);
}
