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
    expect(input).toMatchObject({ archived: false, directory: "/offline", limit: 50 });
    expect(Object.hasOwn(input, "project")).toBeFalse();
    if (input.parentID !== "root") return { data: [], cursor: {} };
    return input.cursor ? { data: [rows[1]], cursor: {} } : { data: [], cursor: { next: "more" } };
  });
  const { tree } = await sessionTree(ctx, "child", unknown);
  expect(tree.nodes[1]).toMatchObject({ current: true, roleProven: false, parentKey: tree.rootKey, nodeKey: tree.currentKey });
  expect(tree.rootKey).toEqual((await sessionTree(ctx, "root", unknown)).tree.rootKey);
  expect(tree.rootKey).not.toEqual((await sessionTree(host([rows[0]]), "root", unknown)).tree.rootKey);
  expect(JSON.stringify(tree)).not.toContain("private");
});
function workspace(rows: ReturnType<typeof row>[], list?: Function) {
  const ctx = host(rows, list);
  return { ...ctx, location: { directory: "/offline", project: { id: "current" } } as typeof ctx.location };
}
test("a present host location cannot borrow a missing or invalid directory from the session", async () => {
  const ctx = host([row("root")]);
  let reads = 0;
  const session = { ...ctx.session, get: async () => { reads++; return row("root"); } };
  for (const location of [{ project: { id: "local" } }, { directory: null }, { directory: " " }, { directory: 42 }]) {
    const invalid = { session, location } as unknown as typeof ctx;
    await expect(sessionTree(invalid, "root", unknown)).rejects.toThrow("SCOPE_MISMATCH");
  }
  expect(reads).toBe(0);
});
test("rotated project IDs do not exclude same-directory descendants or change tree identity", async () => {
  const rows = [{...row("root"),projectID:"historic"}, {...row("child","root"),projectID:"rotated"},
    {...row("peer","root"),projectID:"current"}];
  const requests: Record<string,unknown>[] = [];
  const ctx = workspace(rows, async (input: Record<string,unknown>) => {
    requests.push(input);
    return {data:rows.filter(r=>r.parentID===input.parentID && (!input.project || input.project===r.projectID)),cursor:{}};
  });
  const result = await sessionTree(ctx,"child",unknown);
  expect(result.tree.complete).toBeTrue();
  expect(result.tree.rootSessionID).toBe("root");
  expect(result.ids.get(result.tree.currentKey)).toBe("child");
  expect(requests).toEqual(["root","child","peer"].map(parentID =>
    ({parentID,directory:"/offline",archived:false,limit:50,cursor:undefined})));
  expect(requests.every(input=>!Object.hasOwn(input,"project"))).toBeTrue();
  const rotated = [...rows].reverse().map(r=>({...r,projectID:"new"}));
  const again = await sessionTree(workspace(rotated),"root",unknown);
  expect(again.revision).toBe(result.revision);
  expect(again.tree.rootKey).toBe(result.tree.rootKey);
  const elsewhere = await sessionTree(host(rotated.map(r=>({...r,location:{directory:"/other"}}))),"root",unknown);
  expect(elsewhere.revision).not.toBe(result.revision);
  expect(elsewhere.tree.rootKey).not.toBe(result.tree.rootKey);
});
test("invalid project metadata or directory fails closed on root, ancestor and listed child", async () => {
  const root = row("root"), middle = row("middle","root"), child = row("child","middle");
  for (const invalid of [
    {projectID:undefined}, {projectID:""}, {projectID:" "}, {projectID:42},
    {location:undefined}, {location:{}}, {location:{directory:""}}, {location:{directory:"/foreign"}},
  ]) {
    const bad = (session: ReturnType<typeof row>) => ({...session,...invalid}) as ReturnType<typeof row>;
    await expect(sessionTree(workspace([bad(root)]),"root",unknown)).rejects.toThrow("SCOPE_MISMATCH");
    await expect(sessionTree(workspace([root,bad(middle),child]),"child",unknown)).rejects.toThrow("SCOPE_MISMATCH");
    await expect(sessionTree(workspace([root,bad(middle)]),"root",unknown)).rejects.toThrow("SCOPE_MISMATCH");
  }
});
test("cycles, archives, wrong parents, excessive depth and missing descendants fail closed", async () => {
  const root = row("root"), child = row("child", "root");
  for (const ctx of [
    host([row("child", "child")]), host([child, row("root", "child")]),
    host([child, { ...root, time: { archived: 0 } }]),
    host([child, root], async () => ({ data: [row("child","wrong")], cursor: {} })),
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
