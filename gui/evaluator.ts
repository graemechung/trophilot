import type { WindowController } from "./controller.ts";
import { reason, tr } from "./copy.ts";
import { modelLabel } from "./derive.ts";
import { header } from "./kit.ts";
import { card, note } from "./theme.ts";

export function evaluator(c: WindowController): UiNode {
  const { ui } = c;
  const { rulesTab, evaluationKind, evaluation } = c.state;
  const e = evaluationKind === rulesTab ? evaluation : undefined;
  const blocked = e && (!e.authorized || e.reason === "EARLIER_UNKNOWN");
  const winnerIndex = e?.trace.findIndex((v) => v.ruleID === e.winner) ?? -1;
  const earlier = e?.reason === "EARLIER_UNKNOWN" ||
    (blocked && e.trace.some((v, i) => v.outcome === "unknown" && (!e.winner || i < winnerIndex)));
  return ui.col({ ...card, key: "tp-evaluation" }, [
    header(c, tr(c, "Live dry run", "实时模拟")),
    ui.text(tr(c, "Preview only. No changes are applied.", "仅预览，不执行更改。"), note),
    !e && ui.text(tr(c, "No current evaluation", "暂无当前评估"), note),
    blocked && ui.text(`${earlier
      ? tr(c, "An earlier unknown blocks later rules and fallback.", "前序条件未知，已阻止后续规则和回退。")
      : tr(c, "Application blocked", "已阻止应用")} ${reason(c, e.reason)}`,
      { key: "tp-evaluation-block", role: "alert", wrap: true, color: "status-warning", weight: "semibold" }),
    e && ui.text(`${tr(c, "Winning rule", "命中规则")} · ${e.winner ?? "—"}`, { key: "tp-rule-winner", wrap: true }),
    e && ui.text(`${tr(c, "Projected", "预计")} · ${e.targetPreset ?? modelLabel(e.targetModel)}`, { wrap: true }),
    e && ui.text(`${tr(c, "Running subagents affected", "受影响的运行中子代理")} · ${e.affectedRunningChildren}`, note),
    ...(e?.trace ?? []).map((v) => ui.text([v.ruleID, v.outcome, ...v.unknownNodeIDs].join(" · "), note)),
    ...(e?.plan ?? []).map((v) => ui.text([v.role ?? "—", v.action, v.preset ?? modelLabel(v.target), reason(c, v.reason)].filter(Boolean).join(" · "), note)),
  ]);
}
