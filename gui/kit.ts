import type { WindowController } from "./controller.ts";
import type { MutationResult, Operation } from "./model.ts";
import { phase, reason, tr } from "./copy.ts";
import { active, modelLabel, presetName } from "./derive.ts";
import { card, title, note } from "./theme.ts";
export const header = (c: WindowController, text: string) => c.ui.text(text, title);
export const badge = (c: WindowController, text: string, variant: UiBadgeProps["variant"] = "neutral") =>
  c.ui.badge({ text, variant });
export const button = (c: WindowController, key: string, text: string, run: () => unknown, disabled = false) =>
  c.ui.button({ key, text, label: text, disabled, loading: false, ...(!disabled && { onPress: c.guard(run) }) });

// The receipt records what was pending at dispatch. Only project verified lifecycle updates for display.
function displayedMutation(receipt: MutationResult, operations: Operation[]): MutationResult {
  if (!receipt.outcomes.some((o) => o.result === "pending" || o.result === "uncertain")) return receipt;
  const outcomes = receipt.outcomes.map((o) => {
    if (o.result !== "pending" && o.result !== "uncertain") return o;
    const op = operations.find((candidate) => candidate.operationID === o.operationID);
    if (!op) return o;
    const result: MutationResult["outcomes"][number]["result"] =
      op.phase === "uncertain"
        ? "uncertain"
        : active(op)
          ? "pending"
          : op.phase === "blocked" || op.phase === "cancelled"
            ? "blocked"
            : "applied";
    return { ...o, result, reason: op.reason };
  });
  const failed = outcomes.filter((o) => ["blocked", "failed", "uncertain"].includes(o.result));
  const reconciliation = failed.length
    ? outcomes.every((o) => o.result === "blocked")
      ? "blocked"
      : "partial"
    : outcomes.some((o) => o.result === "pending")
      ? "pending"
      : "complete";
  return { ...receipt, outcomes, reconciliation };
}
export function banner(c: WindowController) {
  const { error, pendingWrite, uncertain, tree, mutation: receipt, operations } = c.state;
  const mutation = receipt && displayedMutation(receipt, operations);
  const message = c.manualRecovery
    ? tr(
        c,
        "Manual recovery required. Verify both restored files independently. Do not retry.",
        "需手动恢复，请分别验证两个文件，切勿重试。",
      )
    : uncertain
      ? tr(c, "Write unconfirmed. Do not retry.", "写入未确认，请勿重试。")
      : pendingWrite
        ? tr(c, "Working…", "处理中…")
        : reason(c, error ?? (tree?.complete === false ? "TREE_INCOMPLETE" : null));
  return c.ui.col({ gap: 4 }, [
    message && c.ui.text(message, { role: pendingWrite ? "status" : "alert", wrap: true }),
    mutation && c.ui.text(`${mutation.persistence} · ${mutation.reconciliation}`, note),
    ...(mutation?.outcomes ?? [])
      .filter((o) => ["failed", "blocked", "uncertain"].includes(o.result))
      .map((o) => c.ui.text(`${o.result} · ${reason(c, o.reason)}`, note)),
  ]);
}
export function scopeStrip(c: WindowController) {
  const s = c.state.summary;
  const label = !s
    ? tr(c, "Scope not verified", "范围未经验证")
    : `${s.current.root ? tr(c, "Root", "根会话") : `${tr(c, "Child", "子会话")} ${s.current.role ?? "—"}`} · ${tr(c, "Tree", "会话树")} ${presetName(s)}`;
  return c.ui.col({ key: "tp-scope", gap: 4 }, [
    header(c, label),
    s && !s.current.root && c.ui.text(`${tr(c, "Current model", "当前模型")} · ${modelLabel(s.current.model)}`, note),
    banner(c),
  ]);
}
export function progress(c: WindowController, op: Operation) {
  const stage = op.phase === "confirmed" && !(op.executionVerified && op.switchVerified) ? "uncertain" : op.phase;
  return c.ui.col({ ...card, key: `tp-handoff-op-${op.operationID}` }, [
    c.ui.badge({
      key: `tp-handoff-${stage}`,
      text: phase(c, stage),
      variant: stage === "confirmed" ? "success" : "neutral",
    }),
    c.ui.text(`${op.role ?? "—"} · ${modelLabel(op.target)}`, note),
    op.reason && c.ui.text(reason(c, op.reason), note),
    op.canCancel &&
      button(
        c,
        `tp-cancel-${op.operationID}`,
        tr(c, "Cancel", "取消"),
        () => c.cancel(op.operationID),
        !c.canCancel(op.operationID),
      ),
  ]);
}
