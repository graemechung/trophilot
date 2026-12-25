import type { WindowController } from "./controller.ts";
import type { QuotaSourceEntry, TeamCondition, TeamSource } from "./model.ts";
import { button } from "./kit.ts";
import { tr } from "./copy.ts";
import { note } from "./theme.ts";

type Kind = TeamCondition["type"];
type Metric = QuotaSourceEntry["supported"][number];
type Change = (next: TeamCondition) => void;
const digits = (n: number) => String(n).padStart(2, "0");
const minutes = Array.from({ length: 60 }, (_, i) => digits(i));

function collect(node: TeamCondition, ids: Set<string>): number {
  ids.add(node.id);
  if ("children" in node) return 1 + Math.max(...node.children.map((child) => collect(child, ids)));
  return "child" in node ? 1 + collect(node.child, ids) : 1;
}

export function conditions(c: WindowController, value: TeamCondition, change: (next: TeamCondition) => void): UiNode {
  const { ui } = c;
  const t = (en: string, zh: string) => tr(c, en, zh);
  const labels: Record<Kind, string> = {
    "normal-task": t("Ordinary task", "普通任务"),
    weekday: t("Weekday", "星期"),
    "time-range": t("Time between", "时间范围"),
    remaining: t("Remaining %", "剩余额度 %"),
    "pacing-surplus": t("Pacing surplus (points)", "进度盈余（百分点）"),
    "window-state": t("Window is", "窗口状态"),
    "reset-by": t("Resets by", "重置截止时间"),
    all: t("All of", "全部满足"),
    any: t("Any of", "任一满足"),
    not: t("Not", "不满足"),
  };
  const ids = new Set<string>();
  collect(value, ids);
  const count = ids.size;
  function fresh() {
    let i = 1;
    while (ids.has(`c${i}`)) i++;
    ids.add(`c${i}`);
    return `c${i}`;
  }
  const leaf = (): TeamCondition => ({ id: fresh(), type: "normal-task", value: true });
  const sources = c.state.editor?.quotaSources ?? [];
  // Never display wire labels. Identical wire pairs cannot uniquely identify an account.
  function sourceLabel({ provider, period }: TeamSource) {
    const name = provider === "openai" ? "OpenAI" : provider === "zhipu" ? "Zhipu" : "—";
    const window = period === "five_hour" ? "5h" : period === "week" ? t("Weekly", "每周") : "—";
    return `${name} · ${window}`;
  }
  const pairs = new Map<string, QuotaSourceEntry | null>();
  for (const source of sources) {
    if (!["openai", "zhipu"].includes(source.provider) || !["five_hour", "week"].includes(source.period)) continue;
    const key = JSON.stringify([source.provider, source.period]);
    pairs.set(key, pairs.has(key) ? null : source);
  }
  const metrics = new Map<Metric, QuotaSourceEntry[]>();
  for (const source of pairs.values()) {
    if (!source || source.state === "unavailable") continue;
    for (const metric of source.supported) {
      if ((metric === "window-state" || metric === "reset-by") && source.period !== "five_hour") continue;
      const items = metrics.get(metric) ?? [];
      items.push(source);
      metrics.set(metric, items);
    }
  }
  const available = (type: Metric) => metrics.get(type) ?? [];
  const sourceOf = ({ provider, period }: QuotaSourceEntry): TeamSource => ({ provider, period });
  function select<T extends string>(key: string, current: string, values: readonly T[], set: (v: T) => void,
    label: (v: T) => string = (v) => v) {
    return ui.select({ key, value: current, options: values.map((v) => ({ value: v, label: label(v) })),
      onChange: c.guard((e: UiEvent) => {
        const v = values.find((v) => v === e.value);
        if (v !== undefined) set(v);
      }) });
  }
  function clock(key: string, time: string, set: (time: string) => void, end = false) {
    const [h, m] = time.split(":");
    return ui.row({ gap: 2 }, [
      select(`${key}-hour`, h, minutes.slice(0, end ? 25 : 24), (v) => set(`${v}:${v === "24" ? "00" : m}`)),
      ui.text(":"),
      select(`${key}-minute`, m, h === "24" ? ["00"] : minutes, (v) => set(`${h}:${v}`)),
    ]);
  }
  function render(n: TeamCondition, set: Change, depth: number): UiNode {
    const key = `tp-condition-${n.id}`;
    const group = "children" in n;
    const height = collect(n, new Set());
    const room = (extra: number) => count + extra <= 64;
    const wrap = depth + height <= 4;
    const choices = (Object.keys(labels) as Kind[]).filter((type) => {
      if (type === n.type || type === "weekday" || type === "time-range" || type === "normal-task") return true;
      if (type === "all" || type === "any") return group || (wrap && room(1));
      if (type === "not") return wrap && room(1);
      return available(type).length > 0;
    });
    function replace(type: Kind) {
      if (type === n.type) return;
      const id = n.id;
      switch (type) {
        case "all": case "any":
          return set(group ? { ...n, type } : { id: fresh(), type, children: [n] });
        case "not": return set({ id: fresh(), type, child: n });
        case "weekday": return set({ id, type, days: [1, 2, 3, 4, 5] });
        case "time-range": return set({ id, type, start: "09:00", end: "17:00" });
        case "normal-task": return set({ id, type, value: true });
        default: {
          const windowOnly = type === "window-state" || type === "reset-by";
          const source = "source" in n && (!windowOnly || n.source.period === "five_hour")
            ? n.source : sourceOf(available(type)[0]);
          if (type === "reset-by") return set({ id, type, source, time: "18:00" });
          if (type === "window-state") return set({ id, type, source, value: "active" });
          return set({ id, type, source, op: "gte", value: 50 });
        }
      }
    }
    const fields: UiNode[] = [select(`${key}-type`, n.type, choices, replace, (type) => labels[type])];
    if ("source" in n) {
      const items = available(n.type);
      const { provider, period } = n.source;
      const index = items.findIndex((s) => s.provider === provider && s.period === period);
      const label = (s: QuotaSourceEntry) => sourceLabel(s) + (s.state === "stale" ? t(" · Stale", " · 已过期") : "");
      if (index < 0) fields.push(ui.text(`${t("Unavailable source", "来源不可用")} · ${sourceLabel(n.source)}`,
        { role: "alert", wrap: true, color: "status-warning" }));
      fields.push(select(`${key}-source`, String(index), items.map((_, i) => String(i)),
        (v) => set({ ...n, source: sourceOf(items[Number(v)]) }), (v) => label(items[Number(v)])));
    }
    switch (n.type) {
      case "remaining": case "pacing-surplus":
        fields.push(select(`${key}-op`, n.op, ["lt", "lte", "gt", "gte"] as const, (op) => set({ ...n, op }),
          (v) => ({ lt: "<", lte: "≤", gt: ">", gte: "≥" })[v]),
          select(`${key}-value`, String(n.value), Array.from({ length: 101 }, (_, i) => String(i)),
            (v) => set({ ...n, value: Number(v) })));
        break;
      case "normal-task":
        fields.push(ui.switch({ key: `${key}-value`, checked: n.value, onChange: c.guard(({ checked }: UiEvent) => {
          if (typeof checked === "boolean") set({ ...n, value: checked });
        }) }));
        break;
      case "weekday":
        for (let day = 1; day <= 7; day++) {
          const checked = n.days.includes(day);
          fields.push(button(c, `${key}-day-${day}`, `${checked ? "✓ " : ""}${t("Mon Tue Wed Thu Fri Sat Sun", "一 二 三 四 五 六 日").split(" ")[day-1]}`,
            () => set({ ...n, days: checked ? n.days.filter((d) => d !== day) : [...n.days, day].sort() }),
            checked && n.days.length === 1));
        }
        break;
      case "window-state":
        fields.push(select(`${key}-state`, n.value, ["active", "inactive-confirmed", "unknown"] as const,
          (value) => set({ ...n, value })));
        break;
      case "reset-by": fields.push(clock(key, n.time, (time) => set({ ...n, time }))); break;
      case "time-range":
        fields.push(clock(`${key}-start`, n.start, (start) => { if (start < n.end) set({ ...n, start }); }),
          ui.text("–"), clock(`${key}-end`, n.end, (end) => { if (end > n.start) set({ ...n, end }); }, true),
          ui.text(t("Overnight? Use Any with two ranges split at midnight (24:00 / 00:00).", "跨夜请用任一满足，在午夜拆分为两个时间段。"), note));
        break;
      case "not":
        fields.push(button(c, `${key}-unwrap`, t("Remove NOT", "移除否定"), () => set(n.child)));
        break;
    }
    function append(nested: boolean) {
      const item: TeamCondition = nested ? { id: fresh(), type: "any", children: [leaf()] } : leaf();
      set(group ? { ...n, children: [...n.children, item] } : { id: fresh(), type: "all", children: [n, item] });
    }
    const full = group ? n.children.length >= 8 || depth >= 4 : !wrap;
    return ui.col({ key, gap: 5, pl: depth === 1 ? 0 : 8 }, [
      ui.row({ gap: 5, wrap: true }, fields),
      "child" in n && render(n.child, (child) => set({ ...n, child }), depth + 1),
      ...(group ? n.children.map((child, i) => ui.col({ key: child.id, gap: 3 }, [
        render(child, (next) => set({ ...n, children: n.children.map((v, j) => i === j ? next : v) }), depth + 1),
        button(c, `${key}-remove-${i}`, t("Remove condition", "移除条件"), () =>
          set(n.children.length === 1 ? child : { ...n, children: n.children.filter((_, j) => j !== i) })),
      ])) : []),
      (group || depth === 1) && ui.row({ gap: 4, wrap: true }, [
        button(c, depth === 1 ? "tp-condition-add" : `${key}-add`, t("Add condition", "添加条件"), () => append(false), full || !room(group ? 1 : 2)),
        button(c, depth === 1 ? "tp-group-add" : `${key}-group`, t("Add group", "添加组"), () => append(true), full || depth > 2 || !room(group ? 2 : 3)),
      ]),
    ]);
  }
  return render(value, change, 1);
}
