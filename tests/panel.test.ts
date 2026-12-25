import { expect, test } from "bun:test";
import { capabilities, editorRead, launchOptions } from "../src/panel";
import { EditorDocument, Capabilities } from "../src/phase6-contract";
import { configSchema } from "../src/presets";
import { quotaSources } from "../src/quota-sources";
import { buildTeamFacts } from "../src/team";
test("only installed read surfaces are advertised; all ten other gates are explicit", () => {
  const caps = Capabilities.parse(capabilities({ session: { get() {}, list() {} } } as never));
  expect(Object.keys(caps)).toHaveLength(12);
  expect(Object.keys(caps).filter(k => caps[k as keyof Capabilities].available)).toEqual(["treeRead"]);
  expect(caps.childHandoff).toEqual({ available: false, reason: "BOUNDARY_UNSUPPORTED" });
});
test("legacy presets become ordered chains and registry exposes no raw quota", () => {
  const policy = configSchema.parse({
    version: 2, rules: [], presets: { default: { slim: "base", roles: {
      deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
    } } },
  });
  const editor = EditorDocument.parse(editorRead(policy, 0));
  expect(editor.presets[0].roles.deep.models).toEqual([{ providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" }]);
  expect(launchOptions(editor)).toEqual({ presets: [{ name: "default", slim: "base" }], canCreate: false, reason: "HOST_UNSUPPORTED" });
  const facts = buildTeamFacts(editor.settings, undefined, 0, { normalTask: "unknown" });
  const records = new Map(facts.records);
  const first = [...records.values()][0];
  records.set("openai|five_hour", { ...first, freshness: "stale" });
  records.set("openai|week", { ...first, period: "week", freshness: "fresh", present: true, remainingPercent: 67 });
  const sources = quotaSources({ ...facts, records });
  expect(sources.map(s => s.state)).toEqual(["stale", "ready", "unavailable", "unavailable"]);
  expect(JSON.stringify(sources)).not.toContain("67");
});
