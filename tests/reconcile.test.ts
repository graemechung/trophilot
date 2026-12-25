import { expect, test } from "bun:test";
import { createActivity } from "../src/activity";
import { proveRoles } from "../src/reconcile";
import { dryRun } from "../src/routing";
import { editorRead } from "../src/panel";
import { teamConfigSchema } from "../src/presets";
import type { Tree, TreeNode } from "../src/phase6-contract";
const root: TreeNode = {
  nodeKey: "r", role: "orchestrator", roleProven: true, root: true, current: false,
  model: null, activity: "busy", parentKey: null, binding: { status:"unbound", presetName:null },
  handoff: { available:true }, pendingOperationID:null,
};
const tree: Tree = { complete:true, currentSessionID:"child", rootSessionID:"root", rootKey:"r", currentKey:"c",
  nodes: [root, { ...root,nodeKey:"c",role:"deep",parentKey:"r",root:false,current:true }] };
const role = { model:"p/m",variant:"fast" };
const editor = editorRead(teamConfigSchema.parse({ version:3,timeZone:"Asia/Shanghai",rules:[],
  fallback:{ type:"select",preset:"default" },presets:Object.fromEntries(["default","opencode-go","zhipu"].map(slim =>
    [slim,{ slim,roles:{ deep:role,designer:role,fixer:role } }])) }),0);
test("step agent supersedes idle and contradicts a stale session role", async () => {
  const observed = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const index = createActivity();
  index.observe("child","idle");
  index.subscribe({subscribe:async function* () {
    yield {type:"session.step.started",created:10,data:{sessionID:"child",agent:"oracle"}};
    observed.resolve();
    await done.promise;
  }} as never);
  await observed.promise;
  const resolved = {tree:structuredClone(tree),revision:"v",ids:new Map([["c","child"],["r","root"]])};
  proveRoles(resolved,editor.presets[0],index);
  expect(index.read("child")).toBe("busy");
  expect(resolved.tree.nodes[1].roleProven).toBeFalse();
  done.resolve();
  index.dispose();
});
test("child role proof requires verified tree and effective role, not child's binding", () => {
  const resolved = { tree, revision:"rev", ids:new Map([["c","child"],["r","root"]]) };
  proveRoles(resolved,undefined,createActivity());
  expect(tree.nodes[1].roleProven).toBeFalse();
  proveRoles(resolved,editor.presets[0],createActivity());
  expect(tree.nodes[1].roleProven).toBeTrue();
  const index = createActivity();
  index.tool({ sessionID:"child", messageID:"m", id:"call", agent:"fixer" }, true);
  proveRoles(resolved,editor.presets[0],index);
  expect(tree.nodes[1].roleProven).toBeFalse();
});
test("orchestrator modes distinguish verified new, idle, busy and retry", () => {
  const catalog = [{ providerID:"p",id:"m",name:"m",providerLabel:"p",enabled:true,variants:[],defaultVariant:null }];
  for (const mode of ["new-only","idle-and-new","active-handoff"] as const) {
    const draft = { kind:"orchestrator",value:{ enabled:true,mode,version:3,rules:[],fallback:{providerID:"p",id:"m"} } } as const;
    const run = (activity: TreeNode["activity"], fresh=false) => dryRun(editor,{...tree,nodes:[{...root,activity}]},
      {draft:{ ...draft,value:{...draft.value,rules:[]} }},0,undefined,undefined,fresh,undefined,catalog).plan[0].action;
    expect(run("unknown",true)).toBe("switch-idle");
    expect(run("idle")).toBe(mode === "new-only" ? "none" : "switch-idle");
    expect(run("busy")).toBe(mode === "active-handoff" ? "handoff" : "none");
    expect(run("retry")).toBe("none");
  }
});
