import { expect, test } from "bun:test";
import { editDocument, legacyProjection, readDocument } from "../src/config-document";
import type { Change } from "../src/config-document";
const role = { model: "p/m", variant: "fast" };
const legacy = {
  version: 3, timeZone: "Asia/Shanghai", rules: [], fallback: { type: "select", preset: "default" },
  presets: Object.fromEntries(["default","opencode-go","zhipu"].map(slim =>
    [slim, { slim, roles: { deep: role, designer: role, fixer: role } }])),
};
test("upgrade v3 via logical edit; preserve legacy projection and reject dangling references", () => {
  const text = `// keep\n${JSON.stringify(legacy)}`;
  const change = { method: "presetDuplicate", input: { sourceName: "default", newName: "extra" } } as Change;
  const next = editDocument(text, change);
  expect(next.doc.diskVersion).toBe(4);
  expect(next.text).toContain("// keep");
  expect(legacyProjection(next.text)?.version).toBe(3);
  expect(() => editDocument(next.text,{ method: "presetDelete", input: { name: "default" } } as Change))
    .toThrow("PRESET_IN_USE");
  expect(() => readDocument('{"version":4,"version":4}')).toThrow();
});
test("v2 cannot be silently migrated", () => {
  const text = JSON.stringify({ version: 2, rules: [], presets: { default: { slim: "base", roles: {
    deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
  } } } });
  expect(readDocument(text).migrationRequired).toBeTrue();
  expect(() => editDocument(text, {} as Change)).toThrow("MIGRATION_REQUIRED");
});
