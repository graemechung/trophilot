import { ReadFailure } from "./catalog";

// The plugin and opt-in legacy coordinator are separate bundle entrypoints.
const symbol = Symbol.for("trophilot.execution-fence.v1");
const shared = globalThis as typeof globalThis & { [symbol]?: Set<string> };
const lanes = shared[symbol] ??= new Set<string>();
// Legacy contenders must still reach their journal's whole-graph CAS,
// including explicit recovery while the original sender is suspended.
const legacy = Symbol.for("trophilot.execution-fence.legacy.v1");
const holders = (globalThis as typeof globalThis & { [legacy]?: Map<string,number> })[legacy] ??= new Map();
export function acquireLegacy(id: string) {
  if (lanes.has(`session:${id}`)) throw new ReadFailure("OPERATION_CONFLICT");
  holders.set(id, (holders.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = holders.get(id)! - 1;
    if (count) holders.set(id, count);
    else holders.delete(id);
  };
}
const uncertain = Symbol.for("trophilot.execution-fence.uncertain.v1");
const held = (globalThis as typeof globalThis & { [uncertain]?: Map<string,string> })[uncertain] ??= new Map();
export function retain(id: string, operationID: string) {
  held.set(id, operationID);
}
export function settle(id: string, operationID: string) {
  if (held.get(id) !== operationID) return;
  held.delete(id);
  lanes.delete(`session:${id}`);
}
export function acquire(id: string, lane: "session" | "root" | "operation" | "policy" = "session") {
  const key = `${lane}:${id}`;
  if (lanes.has(key) || (lane === "session" && holders.has(id))) throw new ReadFailure("OPERATION_CONFLICT");
  lanes.add(key);
  let released = false;
  return () => {
    if (!released) lanes.delete(key);
    released = true;
  };
}
export async function exclusive<T>(id: string, lane: Parameters<typeof acquire>[1], run: () => Promise<T>) {
  const release = acquire(id, lane);
  try { return await run(); } finally { release(); }
}
