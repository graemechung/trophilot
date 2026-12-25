import { randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { RoutingEvent, TurnEvent, type HistoryPage, type RoutingEventKind } from "./phase6-contract";
import { revision } from "./catalog";

const snapshot = z.strictObject({
  events: z.array(RoutingEvent).max(128), turns: z.array(TurnEvent).max(128),
});
type Ring = z.infer<typeof snapshot> & { epoch: string };
type Filter = { cursor?: string; limit?: number; kind?: RoutingEventKind };
const storageKey = (root: string) => `trophilot.history.${revision(root)}`;

/** A read never creates a ring or writes storage. Storage is explicit and opt-in. */
export function createHistory(storage?: Pick<Plugin.Context["storage"], "get" | "set">) {
  const rings = new Map<string, Ring>();
  function put(root: string, value: z.infer<typeof snapshot>) {
    const ring = { ...value, epoch: randomUUID() };
    rings.set(root, ring);
    if (rings.size > 128) rings.delete(rings.keys().next().value!);
    return ring;
  }
  return {
    append(root: string, event: Omit<RoutingEvent, "seq">, turn?: TurnEvent) {
      const current = rings.get(root);
      const item = RoutingEvent.parse({ ...event, seq: (current?.events[0]?.seq ?? 0) + 1 });
      const confirmed = turn && item.result === "confirmed" ? TurnEvent.parse(turn) : null;
      const ring = current ?? put(root, { events: [], turns: [] });
      ring.events.unshift(item);
      if (confirmed) ring.turns.unshift(confirmed);
      ring.events.splice(128);
      ring.turns.splice(128);
    },
    page(root: string, { cursor, limit = 50, kind }: Filter = {}): HistoryPage {
      const ring = rings.get(root);
      const [epoch, filter, seq, extra] = cursor?.split(":") ?? [];
      const rows = ring?.events.filter(row => !kind || row.kind === kind) ?? [];
      const offset = cursor && epoch === ring?.epoch && filter === (kind ?? "*") && !extra
        ? rows.findIndex(row => String(row.seq) === seq) : -1;
      const start = Math.max(0, offset);
      const next = rows[start + limit];
      return {
        events: structuredClone(rows.slice(start, start + limit)), reset: !!cursor && offset < 0,
        nextCursor: next ? `${ring!.epoch}:${kind ?? "*"}:${next.seq}` : null,
      };
    },
    turnEvents(root: string, ids: string[]) {
      const wanted = new Set(ids);
      return structuredClone(rings.get(root)?.turns.filter(t => wanted.has(t.messageID)) ?? []);
    },
    async save(root: string) {
      const ring = rings.get(root);
      if (storage && ring) await storage.set(storageKey(root), snapshot.parse({ events: ring.events, turns: ring.turns }));
    },
    async restore(root: string) {
      if (!storage || rings.has(root)) return;
      const value = snapshot.safeParse(await storage.get(storageKey(root)));
      if (value.success && !rings.has(root)) put(root, value.data);
    },
    clear() { rings.clear(); },
  };
}
