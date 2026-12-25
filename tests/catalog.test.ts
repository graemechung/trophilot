import { expect, test } from "bun:test";
import { modelCatalog } from "../src/catalog";
import { ModelRef } from "../src/phase6-contract";
test("catalog and mutation models reject traversal and path-shaped identifiers", async () => {
  for (const id of ["../../private/synthetic/file","a..b","a/..","./name","/m","a/","a\\b","C:/path","a/b/c","a//b"]) {
    const model = {providerID:"p",id};
    expect(ModelRef.safeParse(model).success).toBeFalse();
    const ctx = {
      provider:{list: async () => ({data:[]})},
      model:{list: async () => ({data:[{...model, enabled:true, variants:[]}]})},
    } as never;
    await expect(modelCatalog(ctx,{})).rejects.toThrow("CATALOG_CHANGED");
  }
  for (const id of ["m-v1.1","vendor/model:latest"]) expect(ModelRef.safeParse({providerID:"p",id}).success).toBeTrue();
});
test("catalog projects safe fields and invalidates pages on visible changes", async () => {
  const model = {
    providerID: "p", id: "m", name: "Model", variants: [{ id: "fast", settings: "private" }],
    enabled: true, experimental: { defaultVariant: "fast" }, headers: "private", body: "private",
  };
  const ctx = {
    provider: { list: async () => ({ data: [{ id: "p", name: "Provider", settings: "private" }] }) },
    model: { list: async () => ({ data: [model, { ...model, id: "m2" }] }) },
  } as never;
  const first = await modelCatalog(ctx, { limit: 1 });
  expect(first.catalog.models[0]).toEqual({
    id: "m", providerID: "p", providerLabel: "p", name: "m", variants: ["fast"], defaultVariant: "fast", enabled: true,
  });
  const cursor = first.catalog.nextCursor!;
  model.headers = "changed";
  expect((await modelCatalog(ctx, { cursor })).catalog.complete).toBe(true);
  model.enabled = false;
  await expect(modelCatalog(ctx, { cursor })).rejects.toThrow("CATALOG_CHANGED");
});
test("only trusted public provider names and model identifiers appear in the catalog", async () => {
  const name = "Personal Profile Alice Example";
  const providers = ["openai", "opencode-go", "custom-provider"];
  const ctx = {
    provider: { list: async () => ({ data: providers.map(id => ({ id, name })) }) },
    model: { list: async () => ({ data: providers.map(providerID => ({
      providerID, name, id: "family/model-v1", enabled: true, variants: [],
    })) }) },
  } as never;
  const { catalog } = await modelCatalog(ctx, {});
  expect(catalog.models.map(m => m.providerLabel)).toEqual(["OpenAI", "OpenCode Go", "custom-provider"]);
  expect(catalog.models.every(m => m.name === m.id)).toBe(true);
  expect(JSON.stringify(catalog)).not.toContain(name);
});
test("chat-only request and defensive filtering; unsafe display text falls back to identifiers", async () => {
  for (const name of ["/Users/SYNTHETIC/path", "C:\\private", "user@example.org", "https://example.org",
    "User: Private", "sk-synthetic-token", "Bearer abc", "token abc", "a".repeat(40)]) {
    const row = { providerID: "p", id: "m", name, enabled: true, variants: [] };
    const ctx = {
      provider: { list: async () => ({ data: [{ id: "p", name: "Account: SYNTHETIC_USER" }] }) },
      model: { list: async (input: unknown) => {
        expect(input).toEqual({ types: ["chat"] });
        return { data: ["chat", "video", "image", "audio", "embedding"].map(type => ({ ...row, type })) };
      } },
    } as never;
    const { catalog } = await modelCatalog(ctx, {});
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]).toMatchObject({ name: "m", providerLabel: "p" });
  }
});
