import { test, expect } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { configStore } from "../src/config-transaction";
import type { Change } from "../src/config-document";

function fixture(run: (store: ReturnType<typeof configStore>, path: string, target: string) => void) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trophilot-sync-")));
  try {
    for (const dir of ["trophilot","opencode"]) fs.mkdirSync(join(root,dir));
    const path = join(root,"opencode","oh-my-opencode-slim.json"), target = join(root,"target");
    fs.writeFileSync(target, "{}", { mode: 0o640 });
    fs.symlinkSync(target, path);
    const role = { model: "p/m", variant: "fast" };
    fs.writeFileSync(join(root,"trophilot","trophilot.jsonc"),JSON.stringify({
      version: 3, timeZone: "Asia/Shanghai", rules: [], fallback: { type: "select", preset: "default" },
      presets: Object.fromEntries(["default","opencode-go","zhipu"].map(slim =>
        [slim, { slim, roles: { deep: role, designer: role, fixer: role } }])),
    }));
    run(configStore({ root, allowedSymlinkRoots: [root] }), path, target);
  } finally { fs.rmSync(root,{ recursive:true }); }
}
const change = { method: "presetDuplicate", input: { sourceName: "default", newName: "extra" } } as Change;
const expected = ({a,b}: ReturnType<ReturnType<typeof configStore>["read"]>) =>
  ({ trophilot: a.revision, slim: b.revision, generation: 0, catalog: null, tree: null });
test("same bytes on a replacement inode before readback cannot authorize compensation", () => fixture((store,_,target) => {
  let external = 0;
  expect(() => store.commit(expected(store.read()),change, () => { throw Error(); }, stage => {
    if (stage !== "slim-readback") return;
    fs.copyFileSync(target, target+".external");
    fs.renameSync(target+".external", target);
    external = fs.statSync(target).ino;
  })).toThrow("RECOVERY_REQUIRED");
  expect(fs.statSync(target).ino).toBe(external);
  expect(store.read().recovery).toBeTrue();
}));
test("failed marker sync recreates the durable latch and preserves a process latch", () => fixture((store,_,target) => {
  const root = dirname(target);
  const marker = join(root,"trophilot",".dual-recovery");
  expect(() => store.commit(expected(store.read()),change,undefined,stage => {
    if (stage === "marker-sync" || stage === "unlock") throw Error("injected");
  })).toThrow("RECOVERY_REQUIRED");
  expect(fs.existsSync(marker)).toBeTrue();
  fs.unlinkSync(marker);
  const reopened = configStore({root, allowedSymlinkRoots:[root]});
  expect(reopened.read().recovery).toBeTrue();
  expect(() => reopened.commit(expected(reopened.read()),{method:"backupRestore", input:{backupID:store.snapshot().entries[0].id}}))
    .toThrow("RECOVERY_REQUIRED");
}));
test("cleanup errors do not mask committed or compensated outcomes", () => {
  for (const compensate of [false,true]) fixture(store => {
    const run = () => store.commit(expected(store.read()), change, compensate ? () => { throw Error(); } : undefined,
      stage => { if (stage === "unlock") throw Error("cleanup"); });
    if (compensate) expect(run).toThrow("CONFIG_UNAVAILABLE");
    else expect(run().editor.diskVersion).toBe(4);
  });
});
test("dual rename preserves symlink + target mode, detects stale revision and restores verified backup", () => fixture((store,path,target) => {
  const old = store.read();
  const next = store.commit(expected(old), change);
  expect(next.editor.diskVersion).toBe(4);
  expect(fs.readlinkSync(path)).toBe(target);
  expect(fs.statSync(target).mode & 0o777).toBe(0o640);
  expect(() => store.commit(expected(old),change)).toThrow("REVISION_CONFLICT");
  const backupID = store.snapshot().entries[0].id;
  const restored = store.commit(expected(next), { method: "backupRestore", input: { backupID } });
  expect(restored.a.text).toBe(old.a.text);
  expect(restored.b.text).toBe(old.b.text);
}));
test("retargeting identical bytes conflicts", () => fixture((store,path,target) => {
  const old = store.read();
  fs.unlinkSync(path);
  fs.writeFileSync(target+"2","{}");
  fs.symlinkSync(target+"2",path);
  expect(() => store.commit(expected(old),change)).toThrow("REVISION_CONFLICT");
}));
test("compensation only while the committed identity still matches", () => fixture((store,_,target) => {
  expect(() => store.commit(expected(store.read()),change, () => { throw Error(); })).toThrow("CONFIG_UNAVAILABLE");
  expect(store.read().b.text).toBe("{}");
  expect(() => store.commit(expected(store.read()),change, () => { fs.writeFileSync(target,'{"external":1}'); }))
    .toThrow("RECOVERY_REQUIRED");
  expect(store.read().b.text).toBe('{"external":1}');
  expect(() => store.commit(expected(store.read()),change)).toThrow("RECOVERY_REQUIRED");
}));
