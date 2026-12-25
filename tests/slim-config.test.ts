import { test, expect } from "bun:test";
import { editSlim, readSlimConfig, readSlimPresets } from "../src/slim-config";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("final symlink must resolve under approved root to one safe file", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "slim-")));
  try {
    const path = join(dir,"slim"), target = join(dir,"target");
    fs.symlinkSync(target, path);
    const read = () => readSlimConfig(path, [dir]);
    expect(read).toThrow();
    fs.writeFileSync(target, "{}");
    expect(read().target).toBe(target);
    for (const presets of [
      { a:{extends:"b",agents:{}}, b:{extends:"a",agents:{}} },
      { a:{extends:"missing",agents:{}} },
      { a:{deep:{model:[]}} },
      { a:{deep:{model:[{id:"missing-provider"}]}} },
      { a:{deep:{model:"p/m",models:[{model:"p/m"}]}} },
      { a:{toString:{model:"p/m"}} },
    ]) {
      fs.writeFileSync(target, JSON.stringify({presets}));
      expect(() => readSlimPresets(path,[dir])).toThrow("CONFIG_INVALID");
    }
    fs.writeFileSync(target, "{}");
    expect(() => readSlimConfig(path, [join(dir, "child")])).toThrow();
    fs.linkSync(target, join(dir,"second"));
    expect(read).toThrow();
    fs.unlinkSync(join(dir,"second"));
    for (const text of ['{"presets":{}, "presets":{}}','{"constructor":{}}','{"nested":{"__proto__":1}}'," ".repeat(524289)]) {
      fs.writeFileSync(target, text);
      expect(read).toThrow();
    }
    fs.unlinkSync(target);
    fs.symlinkSync(path, target);
    expect(read).toThrow();
  } finally { fs.rmSync(dir, { recursive: true }); }
});
test("role chains retain unrelated fields and comments, clear stale variant and fallbacks, refuse readonly", () => {
  const model = { providerID: "p", id: "x" };
  const a = { name: "a", slim: "a", roles: { deep: { models: [model] } } };
  const b = { ...a, roles: { deep: { models: [{ ...model, variant: "fast" }, model] } } };
  const text = '{// keep\n"presets":{"a":{"deep":{"model":"p/x","variant":"old","extra":true}}}}';
  const next = editSlim(text,a,b);
  expect(next).toContain("// keep");
  expect(next).toContain("fast");
  expect(next).not.toContain("old");
  expect(next).not.toContain('"models"');
  const restored = editSlim(next,b,a);
  expect(restored).not.toContain("models");
  expect(restored).not.toContain("variant");
  expect(restored).toContain("extra");
  expect(() => editSlim(text.replace("extra","readonly"),a,b)).toThrow("UNAUTHORIZED");
});
