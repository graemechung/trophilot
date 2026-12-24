import { expect, test } from "bun:test";
import { quotaProviderIdForModelProvider } from "../../src/policy/provider-map";

test("only registered model provider IDs share the domestic quota", () => {
  for (const id of ["glm-coding-plan", "zhipu", "zhipuai-coding-plan"]) {
    expect(quotaProviderIdForModelProvider(id)).toBe("zhipu");
  }
});

test("labels, model paths, lookalikes and unrelated providers stay unmapped", () => {
  for (const id of [
    "", "Zhipu", "智谱", "zhipu ", "zhipu/glm", "zhipuai", "zai",
    "opencode-go", "deepseek", "constructor", "__proto__",
  ]) {
    expect(quotaProviderIdForModelProvider(id)).toBeNull();
  }
});
