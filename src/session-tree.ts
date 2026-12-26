import type { Plugin } from "@opencode/plugin";
import { randomUUID } from "node:crypto";
import { readSession, type SessionInfo } from "./host";
import { ReadFailure, revision } from "./catalog";
import { ID, ModelRef, type Activity, type Tree, type TreeNode } from "./phase6-contract";
import type { SlimPresetState } from "./slim";

// Only the owning root's binding supplies role proof. Hash the same
// projection for panel, preview and writes, independent of peer key order.
export function reviewedTreeRevision(tree: string, binding?: SlimPresetState) {
  const sorted = (map: Record<string,string>) => Object.keys(map).sort().map(k => [k, map[k]]);
  const team = binding?.team;
  return revision([tree, binding?.status ?? "unavailable", binding?.presetName,
    team && [sorted(team.agentModels), sorted(team.agentVariants), sorted(team.inheritance)]]);
}

const salt = randomUUID();
export function nodeKey(id: string, treeRevision?: string) {
  return revision([salt, treeRevision, id]);
}

function plain(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new ReadFailure("TIMEOUT");
  let rejectAbort: () => void;
  const timeout = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(new ReadFailure("TIMEOUT"));
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try { return await Promise.race([work, timeout]); }
  finally { signal.removeEventListener("abort", rejectAbort!); }
}

export async function sessionTree(
  ctx: Pick<Plugin.Context, "session"> & Partial<Pick<Plugin.Context, "location">>,
  currentSessionID: string, activity: (id: string) => Activity,
  signal: AbortSignal = AbortSignal.timeout(3000),
): Promise<{ tree: Tree; revision: string; ids: Map<string,string> }> {
  const chain = new Map<string, string | undefined>();
  let id = currentSessionID;
  // OpenCode can rotate project IDs across restarts within the same
  // workspace. Require valid project metadata but scope by exact directory.
  const location = ctx.location;
  let directory: string | undefined = location?.directory;
  if (location !== undefined && (typeof directory !== "string" || !directory.trim()))
    throw new ReadFailure("SCOPE_MISMATCH");
  let root: SessionInfo;
  function check(s: SessionInfo) {
    if (!plain(s) || !ID.safeParse(s.id).success || !plain(s.time) || s.time.archived !== undefined ||
      Object.values(s.time).some(value => value !== undefined && !Number.isFinite(value)))
      throw new ReadFailure("INVALID_ANCESTRY");
    if (!ID.safeParse(s.projectID).success || typeof directory !== "string" || !directory.trim() ||
        s.location?.directory !== directory)
      throw new ReadFailure("SCOPE_MISMATCH");
  }
  while (true) {
    if (chain.size > 16 || chain.has(id) || !ID.safeParse(id).success) throw new ReadFailure("INVALID_ANCESTRY");
    const read = await bounded(readSession(ctx.session, id, { signal }), signal);
    if (!read.ok) throw new ReadFailure("SESSION_UNAVAILABLE");
    const s = read.session;
    if (location === undefined && chain.size === 0) directory = s.location?.directory;
    check(s);
    chain.set(id, s.parentID);
    if (s.parentID === undefined) { root = s; break; }
    id = s.parentID;
  }
  function row(s: SessionInfo, depth: number) {
    return { id: s.id, parent: s.parentID, depth, role: ID.safeParse(s.agent).data ?? null,
      model: ModelRef.safeParse(s.model).data ?? null };
  }
  const rows = [row(root, 0)];
  const seen = new Set([root.id]);
  let complete = true;
  let pages = 0;
  outer: for (const parent of rows) {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      if (++pages > 256 || signal.aborted) { complete = false; break outer; }
      let page;
      try {
        page = await bounded(ctx.session.list({
          parentID: parent.id, directory, archived: false, limit: 50, cursor,
        }, { signal }), signal);
      } catch {
        complete = false;
        break outer;
      }
      if (!plain(page) || !Array.isArray(page.data) || page.data.length > 50 || !plain(page.cursor)) {
        complete = false;
        break outer;
      }
      const next = page.cursor.next;
      if (next != null && (typeof next !== "string" || !next.trim() || next.length > 4096 || cursors.has(next))) {
        complete = false;
        break outer;
      }
      for (const child of page.data) {
        if (rows.length >= 128 || parent.depth >= 16) { complete = false; break outer; }
        check(child);
        if (child.parentID !== parent.id || seen.has(child.id)) throw new ReadFailure("INVALID_ANCESTRY");
        if (chain.has(child.id) && chain.get(child.id) !== parent.id) throw new ReadFailure("TREE_CHANGED");
        seen.add(child.id);
        rows.push(row(child, parent.depth + 1));
      }
      cursor = next ?? undefined;
      if (cursor !== undefined) cursors.add(cursor);
    } while (cursor);
  }
  if (!seen.has(currentSessionID)) throw new ReadFailure(complete ? "TREE_CHANGED" : "TREE_INCOMPLETE");
  const ordered = [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const hash = revision([salt, directory, ordered, complete]);
  // Model changes invalidate expected.tree but not sibling identity. Rune
  // must attest non-current children by key across a multi-node switch.
  const topology = revision([salt, directory, ordered.map(({id,parent,role}) => [id,parent,role]), complete]);
  const key = (id: string) => nodeKey(id, topology);
  const nodes = rows.map((s): TreeNode => ({
    nodeKey: key(s.id), parentKey: s.parent ? key(s.parent) : null, current: s.id === currentSessionID,
    root: !s.parent, role: s.role, roleProven: !s.parent && s.role !== null,
    activity: activity(s.id), model: s.model, binding: { status: "unavailable", presetName: null },
    handoff: { available: false, reason: "BOUNDARY_UNSUPPORTED" }, pendingOperationID: null,
  }));
  return { revision: hash, ids: new Map(rows.map(row => [key(row.id), row.id])), tree: {
    rootSessionID: root.id, currentSessionID, rootKey: key(root.id), currentKey: key(currentSessionID), complete, nodes,
  } };
}
