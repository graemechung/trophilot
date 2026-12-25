import { expect, test } from "bun:test";
import { sessionTree } from "../src/session-tree";

const row = (id: string, parentID?: string) => ({
  id, parentID, projectID: "project", location: { directory: "/offline" }, agent: "deep", time: {}, title: "private",
});
function host(rows: ReturnType<typeof row>[], list?: Function) {
  return { session: {
    get: async ({ sessionID }: { sessionID: string }) => rows.find(r => r.id === sessionID),
    list: list ?? (async ({ parentID }: { parentID: string }) => ({
      data: rows.filter(r => r.parentID === parentID), cursor: {},
    })),
  } } as unknown as Parameters<typeof sessionTree>[0];
}
const unknown = () => "unknown" as const;
test("child route verifies membership across pages and returns stable, scoped keys only", async () => {
  const rows = [row("root"), row("child", "root")];
  const ctx = host(rows, async (input: Record<string, unknown>) => {
    expect(input).toMatchObject({ project: "project", archived: false, directory: "/offline", limit: 50 });
    if (input.parentID !== "root") return { data: [], cursor: {} };
    return input.cursor ? { data: [rows[1]], cursor: {} } : { data: [], cursor: { next: "more" } };
  });
  const { tree } = await sessionTree(ctx, "child", unknown);
  expect(tree.nodes[1]).toMatchObject({ current: true, roleProven: false, parentKey: tree.rootKey, nodeKey: tree.currentKey });
  expect(tree.rootKey).toEqual((await sessionTree(ctx, "root", unknown)).tree.rootKey);
  expect(tree.rootKey).not.toEqual((await sessionTree(host([rows[0]]), "root", unknown)).tree.rootKey);
  expect(JSON.stringify(tree)).not.toContain("private");
});
test("cycles, archives, project/directory drift, excessive depth and missing descendants fail closed", async () => {
  const root = row("root"), child = row("child", "root");
  for (const ctx of [
    host([row("child", "child")]), host([child, row("root", "child")]),
    host([child, { ...root, time: { archived: 0 } }]), host([child, { ...root, projectID: "foreign" }]),
    host([child, { ...root, location: { directory: "/foreign" } }]),
    host([child, root], async () => ({ data: [], cursor: {} })),
    host([row("child", "0"), ...Array.from({ length: 17 }, (_, i) => row(String(i), String(i + 1)))]),
  ]) await expect(sessionTree(ctx, "child", unknown)).rejects.toThrow();
});
test("repeated cursor, 128-node cap and hung discovery return incomplete", async () => {
  const root = [row("root")];
  for (const list of [
    async () => ({ data: [], cursor: { next: "same" } }),
    async ({ cursor = "0" }) => ({
      data: Array.from({ length: 50 }, (_, i) => row(`${cursor}-${i}`, "root")), cursor: { next: String(+cursor + 1) },
    }),
    () => new Promise(() => {}),
  ]) {
    const { tree } = await sessionTree(host(root, list), "root", unknown, AbortSignal.timeout(100));
    expect(tree.complete).toBe(false);
    expect(tree.nodes.length).toBeLessThanOrEqual(128);
  }
});
test("malformed pages never prove completeness or forward malformed cursors", async () => {
  for (const cursor of ["bad", [], { next: 123 }, { next: " " }, { next: "a".repeat(4097) }, null, undefined]) {
    let calls = 0;
    const ctx = host([row("root")], async () => { calls++; return { data: [], cursor }; });
    const { tree } = await sessionTree(ctx, "root", unknown);
    expect(tree.complete).toBe(false);
    expect(calls).toBe(1);
  }
  for (const time of ["bad", [], { created: Infinity }, { idle: "1" }, { updated: NaN }]) {
    await expect(sessionTree(host([{ ...row("root"), time }]), "root", unknown)).rejects.toThrow("INVALID_ANCESTRY");
  }
});
test("only a cursor object can attest a terminal page", async () => {
  for (const page of [{ data: [] }, { data: [], cursor: null }, { data: [], cursor: {} },
    { data: [], cursor: { next: null } }, { data: [], cursor: { next: undefined } }]) {
    const { tree } = await sessionTree(host([row("root")], async () => page), "root", unknown);
    expect(tree.complete).toBe(page.cursor != null);
  }
});
