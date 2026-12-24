import { expect, test } from "bun:test";
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPresetConfig } from "../src/config-file";

const glm = { model: "zhipuai-coding-plan/glm-5.4", variant: "max" };
const gpt = { model: "openai/gpt-5.2-codex", variant: "high" };
const roles = { deep: glm, coordinator: gpt };
const policy = JSON.stringify({
  version: 2, auto: true,
  presets: { default: { slim: "base", roles } },
  rules: [{ preset: "default", time: { timeZone: "UTC", start: 0, end: 1440 } }],
});

test("only the bounded, owner-controlled Trophilot config file can opt in", () => {
  const root = mkdtempSync(join(tmpdir(), "trophilot-config-"));
  const dir = join(root, "trophilot");
  const file = join(dir, "trophilot.jsonc");
  try {
    expect(loadPresetConfig("relative")).toBeUndefined();
    expect(loadPresetConfig(root)).toBeUndefined();
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(file, policy, { mode: 0o600 });
    expect(loadPresetConfig(root)).toEqual({
      version: 2, auto: true, maxAgeMs: 300_000, fallback: "default",
      presets: { default: { slim: "base", roles: { deep: glm, coordinator: gpt } } },
      rules: [{ preset: "default", time: { timeZone: "UTC", start: 0, end: 1440 } }],
    });
    // Version 1 is not migrated: a file that is otherwise trusted opts in to nothing.
    writeFileSync(file, JSON.stringify({
      version: 1, auto: true, allowedPresets: ["base"],
      rules: [{ preset: "base", time: { timeZone: "UTC", start: 0, end: 1440 } }],
    }));
    expect(loadPresetConfig(root)).toBeUndefined();
    writeFileSync(file, policy);
    const alias = join(root, "alias");
    symlinkSync(root, alias);
    expect(loadPresetConfig(`${dir}/..`)).toBeUndefined();
    for (const suffix of ["", "/", "/."]) {
      expect(loadPresetConfig(alias + suffix)).toBeUndefined();
    }
    for (const entry of [root, dir, file]) {
      chmodSync(entry, 0o777);
      expect(loadPresetConfig(root)).toBeUndefined();
      chmodSync(entry, entry === file ? 0o600 : 0o700);
    }
    writeFileSync(file, policy + " ".repeat(65536));
    expect(loadPresetConfig(root)).toBeUndefined();
    writeFileSync(file, Buffer.concat([Buffer.from(policy + "//"), Buffer.from([0xff])]));
    expect(loadPresetConfig(root)).toBeUndefined();
    writeFileSync(file, policy);
    const other = join(root, "other");
    linkSync(file, other);
    expect(loadPresetConfig(root)).toBeUndefined();
    unlinkSync(file);
    symlinkSync(other, file);
    expect(loadPresetConfig(root)).toBeUndefined();
    expect(loadPresetConfig(dir)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
