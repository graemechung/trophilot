import type { WindowController } from "./controller.ts";
import type { Review } from "./store.ts";
import { impact, modelLabel } from "./derive.ts";
import { rebase, roleDiff, sameRevision } from "./drafts.ts";
import { button, header } from "./kit.ts";
import { reason, tr } from "./copy.ts";
import { note } from "./theme.ts";

export function saveTitle(c: WindowController, action: Review["action"]) {
  if (action === "only") return tr(c, "Save only", "仅保存");
  if (action === "apply") return tr(c, "Apply immediately", "立即应用");
  return tr(c, "Save & Apply Immediately (with running subagent handoff)", "保存并立即应用（交接运行中的子代理）");
}
export async function review(c: WindowController, draft: Review["draft"], action: Review["action"]) {
  const { revisions: expected, generation } = c.state;
  if (!expected) return;
  const request: Review = { draft, action, expected: { ...expected }, fingerprint: c.planFingerprint() };
  c.patch({ review: request, evaluation: undefined });
  c.dialog("apply-review");
  const evaluation = await c.preview(draft);
  if (c.current(generation) && c.state.review === request && evaluation)
    c.patch({ review: { ...request, evaluation } });
}
export function applyDialog(c: WindowController): UiNode | null {
  const { review: r, summary, revisions, error } = c.state;
  if (!r) return null;
  const { draft, action, evaluation: e, expected } = r;
  const only = action === "only",
    apply = action === "apply",
    counts = e && impact(e);
  const stale = !sameRevision(expected, revisions) || r.fingerprint !== c.planFingerprint();
  const blocked = stale || !e || !c.canConfirm(r) || (!apply && draft !== c.state.drafts.preset);
  async function confirm() {
    if (!r || blocked || !c.canConfirm(r)) return;
    const result = apply
      ? await c.write("presetApply", { name: draft.preset.name, target: { kind: "root" } }, expected)
      : await c.write(
          "presetSave",
          {
            preset: draft.preset,
            ...(draft.previousName ? { previousName: draft.previousName } : {}),
            applyNow: !only,
          },
          expected,
        );
    if (result && c.state.review === r) {
      c.patch({ selected: draft.preset.name });
      c.close();
    }
  }
  return c.ui.col({ key: "tp-apply-review", pad: 12, gap: 8, scrollY: true, maxH: 540 }, [
    header(c, `${saveTitle(c, action)} · ${draft.preset.name}`),
    !apply && c.ui.text("oh-my-opencode-slim.json + trophilot.jsonc", note),
    only && c.ui.text(tr(c, "No changes to running sessions.", "不更改运行中的会话。"), note),
    !only && c.ui.text(`${tr(c, "Future children", "未来子会话")} · ${draft.preset.slim}`, note),
    !only && counts && header(c, `${tr(c, "Running subagents affected", "受影响的运行中子代理")} · ${counts.running}`),
    !only &&
      counts &&
      c.ui.text(
        `${tr(c, "Handoff", "交接")} ${counts.handoff.length} · ${tr(c, "Idle switch", "空闲切换")} ${counts.switchIdle.length} · ${tr(c, "Bind", "绑定")} ${counts.bind.length}`,
        note,
      ),
    !only &&
      counts &&
      c.ui.text(
        `${tr(c, "Unchanged", "不变")} ${counts.unchanged.length} · ${tr(c, "Blocked", "已阻止")} ${counts.blocked.length}`,
        note,
      ),
    ...(!only && e
      ? e.plan.map((n) =>
          c.ui.text(
            `${n.nodeKey === summary?.rootKey ? tr(c, "Root", "根会话") : (n.role ?? "—")} · ${n.action} · ${modelLabel(n.current)} → ${modelLabel(n.target)} ${reason(c, n.reason)}`,
            note,
          ),
        )
      : []),
    e?.reason && c.ui.text(reason(c, e.reason), note),
    (stale || error) && c.ui.text(reason(c, stale ? "REVISION_CONFLICT" : error), { role: "alert" }),
    stale && button(c, "tp-preview-refresh", tr(c, "Refresh preview", "刷新预览"), () => review(c, draft, action)),
    button(c, "tp-apply-confirm", saveTitle(c, action), confirm, blocked),
  ]);
}
export function conflictDialog(c: WindowController): UiNode | null {
  const { presetBase: base, drafts, editor, revisions } = c.state;
  const draft = drafts.preset;
  if (!draft) return null;
  const saved = editor?.presets.find((p) => p.name === (draft.previousName ?? draft.preset.name));
  const merged = base && saved && revisions && rebase(base, saved, draft.preset);
  const lines = saved
    ? roleDiff(saved, draft.preset).map((role) => {
        const chain = (p: typeof saved) => p.roles[role]?.models.map(modelLabel).join(" → ") ?? "—";
        return `${role} · ${chain(saved)} / ${chain(draft.preset)}`;
      })
    : [];
  return c.ui.col({ key: "tp-revision-conflict", pad: 12, gap: 8, scrollY: true, maxH: 540 }, [
    header(c, reason(c, "REVISION_CONFLICT")),
    c.ui.text(tr(c, "Saved now / Your draft", "当前保存 / 你的草稿"), note),
    c.ui.text(
      `${saved?.name ?? "—"} / ${draft.preset.name} · Slim: ${saved?.slim ?? "—"} / ${draft.preset.slim}`,
      note,
    ),
    ...lines.map((line) => c.ui.text(line, note)),
    button(
      c,
      "tp-reload",
      tr(c, "Reload saved", "重新加载"),
      () => {
        c.discard("preset");
        c.close();
      },
      !revisions,
    ),
    button(
      c,
      "tp-rebase",
      tr(c, "Rebase draft", "合并草稿"),
      () => {
        if (merged && draft === c.state.drafts.preset) {
          c.discard("preset");
          c.draft({ ...draft, preset: merged });
          c.close();
        }
      },
      !merged,
    ),
  ]);
}
