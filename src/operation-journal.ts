import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { ReadFailure, revision } from "./catalog";
import { ID, LaunchResult, MutationResult, Operation } from "./phase6-contract";

const row = z.strictObject({
  id: z.uuidv4(), root: ID.nullable(), session: ID.nullable(), digest: ID,
  intent: z.enum(["configuration", "policy", "binding", "create", "handoff", "ack"]),
  result: z.union([Operation, MutationResult, LaunchResult]).nullable(),
}).refine(v => !v.result || v.result.operationID === v.id);
export type JournalRow = z.infer<typeof row>;
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k, canonical(v)]));
  return value;
}
export function fingerprint(method: string, input: object) {
  const { requestID, ...rest } = input as Record<string, unknown>;
  return revision([method, canonical(rest)]);
}

export function operationJournal(storage: Pick<Plugin.Context["storage"], "get" | "set">) {
  const key = (id: string) => `trophilot.operation.${id}`;
  async function read(id: string, digest?: string) {
    let entry: JournalRow;
    try {
      const raw = await storage.get(key(id));
      if (raw === undefined) return;
      entry = row.parse(raw);
      if (entry.id !== id) throw new Error();
    } catch { throw new ReadFailure("JOURNAL_UNAVAILABLE"); }
    if (digest && digest !== entry.digest) throw new ReadFailure("OPERATION_CONFLICT");
    return entry;
  }
  async function write(entry: JournalRow) {
    try {
      const value = row.parse(entry);
      await storage.set(key(value.id), JSON.parse(JSON.stringify(value)));
      if (revision(await read(value.id)) !== revision(value)) throw new Error();
    } catch { throw new ReadFailure("JOURNAL_UNAVAILABLE"); }
  }
  // Called only inside the shared per-session lane. Keep the last operation
  // pointer across reloads: an incomplete intent must not silently become a
  // fresh request under a new UUID. Plugin storage itself has no CAS.
  async function claim(session: string, id: string, signal?: AbortSignal) {
    const pointer = `trophilot.fence.${revision(session)}`;
    try {
      const previous = await storage.get(pointer);
      if (previous !== undefined) {
        const last = await read(z.uuidv4().parse(previous));
        if (!last || last.session !== session || !last.result || !("phase" in last.result))
          throw new ReadFailure("JOURNAL_UNAVAILABLE");
        if (last.intent !== "ack" || !["confirmed","adopted","cancelled","blocked"].includes(last.result.phase))
          throw new ReadFailure("OPERATION_CONFLICT");
      }
      signal?.throwIfAborted();
      await storage.set(pointer, id);
      if (await storage.get(pointer) !== id) throw new Error();
    } catch (error) {
      if (error instanceof ReadFailure) throw error;
      throw new ReadFailure("JOURNAL_UNAVAILABLE");
    }
  }
  return { read, write, claim };
}
