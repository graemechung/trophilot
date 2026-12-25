import { expect, test } from "bun:test";
import { dryRun } from "../src/routing";
import { editorRead } from "../src/panel";
import { configSchema } from "../src/presets";
import { Evaluation, type RoutingMode, type Tree } from "../src/phase6-contract";

const editor = editorRead(configSchema.parse({
  version: 2, rules: [], presets: { default: { slim: "default", roles: {
    deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
  } } },
}), 0);
const tree: Tree = {
  rootSessionID: "s", currentSessionID: "s", rootKey: "r", currentKey: "r", complete: true,
  nodes: [{ nodeKey: "r", parentKey: null, root: true, current: true, model: null, role: "orchestrator",
    roleProven: true, activity: "busy", pendingOperationID: null, handoff: { available: false, reason: "BOUNDARY_UNSUPPORTED" },
    binding: { status: "unbound", presetName: null } }],
};
const catalog = [{ providerID: "p", providerLabel: "Provider", id: "m", name: "Model", enabled: true,
  variants: [] as string[], defaultVariant: null }];
test("dry-run is pure and client triggers cannot attest new sessions", () => {
  function run(mode: RoutingMode, activity: "busy" | "idle" | "retry") {
    const copy = structuredClone(tree);
    copy.nodes[0].activity = activity;
    const input = { trigger: "created", draftID: "draft", draft: {
      kind: "orchestrator", value: { version: 3, enabled: true, rules: [], mode, fallback: { providerID: "p", id: "m" } },
    } } as const;
    const before = JSON.stringify([editor, copy, input]);
    const result = dryRun(editor, copy, { ...input, draft: { ...input.draft, value: { ...input.draft.value, rules: [] } } },
      1000, undefined, undefined, false, undefined, catalog);
    expect(JSON.stringify([editor, copy, input])).toBe(before);
    expect(Evaluation.parse(result).draftID).toBe("draft");
    return result.plan[0].action;
  }
  expect(run("new-only", "idle")).toBe("none");
  expect(run("idle-and-new", "idle")).toBe("switch-idle");
  expect(run("idle-and-new", "busy")).toBe("none");
  expect(run("active-handoff", "busy")).toBe("handoff");
  expect(run("active-handoff", "retry")).toBe("none");
});
test("a child with a role label but no launch proof is never eligible", () => {
  const copy = structuredClone(tree);
  copy.nodes.push({ ...copy.nodes[0], role: "deep", nodeKey: "child", parentKey: "r", root: false, current: false, roleProven: false });
  const result = dryRun(editor, copy, { draft: { kind: "preset", preset: editor.presets[0] } }, 0,
    undefined, undefined, false, undefined, [{ ...catalog[0], ...editor.presets[0].roles.deep.models[0], variants: ["max"] }]);
  expect(result.plan[1]).toMatchObject({ eligible: false, reason: "ROLE_UNPROVEN" });
  expect(result.affectedRunningChildren).toBe(0);
});
