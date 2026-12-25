import { expect, test } from "bun:test";
import { acquire, acquireLegacy, exclusive } from "../src/execution-fence";
test("legacy recovery and dispatch share exclusion against the new engine", () => {
  const first = acquireLegacy("child"), second = acquireLegacy("child");
  first();
  expect(() => acquire("child")).toThrow("OPERATION_CONFLICT");
  second();
  const release = acquire("child");
  expect(() => acquireLegacy("child")).toThrow("OPERATION_CONFLICT");
  release();
});
test("exclusive lanes survive re-entry and release after exceptions", async () => {
  const release = acquire("session");
  expect(() => acquire("session")).toThrow("OPERATION_CONFLICT");
  await exclusive("session","root",async () => {});
  release();
  await expect(exclusive("session","session",async () => { throw Error(); })).rejects.toThrow();
  acquire("session")();
});
