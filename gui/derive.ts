import type { Evaluation, ModelRef, Operation, Summary } from "./model.ts";
import type { WindowState } from "./store.ts";
export const active = (op: Operation) =>
  !["adopted", "blocked", "cancelled", "confirmed"].includes(op.phase) ||
  (op.phase === "confirmed" && (!op.executionVerified || !op.switchVerified));
export const modelLabel = (m?: ModelRef | null) =>
  m ? `${m.providerID}/${m.id}${m.variant ? ` · ${m.variant}` : ""}` : "—";
export const presetName = (s?: Summary) =>
  s?.root.binding.status === "bound" ? (s.root.binding.presetName ?? "—") : "—";
export function status(s: Readonly<WindowState>) {
  const h = s.summary?.health;
  if (
    s.error ||
    s.uncertain ||
    s.operations.some((o) => o.phase === "uncertain") ||
    h?.configuration === "invalid" ||
    h?.syncState === "recovery-required"
  )
    return "error";
  if (s.summary?.pending || s.operations.some(active)) return "pending";
  if (h?.quota === "stale" || h?.quota === "unavailable") return "quota";
  if (!h || h.rules !== "ready" || h.syncState !== "synced") return "warning";
  return s.summary?.auto ? "auto" : "off";
}
export function impact(e: Evaluation) {
  const changes = e.plan.filter((n) => n.eligible && n.reason === null && n.action !== "none");
  return {
    running: e.affectedRunningChildren,
    blocked: e.plan.filter((n) => n.reason !== "UNCHANGED" && (!n.eligible || n.reason !== null)),
    unchanged: e.plan.filter(
      (n) => n.reason === "UNCHANGED" || (n.action === "none" && n.eligible && n.reason === null),
    ),
    changes,
    handoff: changes.filter((n) => n.action === "handoff"),
    switchIdle: changes.filter((n) => n.action === "switch-idle"),
    bind: changes.filter((n) => n.action === "bind"),
  };
}
