import { test, expect } from "bun:test";
import { fingerprint, operationJournal } from "../src/operation-journal";
test("canonical input excludes correlation; restart detects corrupt and conflicting rows", async () => {
  const digest = fingerprint("quickHandoff",{ a: 1, b: 2, requestID: "a" });
  expect(digest).toBe(fingerprint("quickHandoff",{ b: 2, requestID: "b", a: 1 }));
  const map = new Map();
  const storage = { get: async (k: string) => map.get(k), set: async (k: string,v: unknown) => { map.set(k,v); } };
  const id = crypto.randomUUID();
  await operationJournal(storage).write({ id, digest, root: "r", session: "s", result: null, intent: "create" });
  await expect(operationJournal(storage).read(id,"different")).rejects.toThrow("OPERATION_CONFLICT");
  map.set([...map.keys()][0],{});
  await expect(operationJournal(storage).read(id)).rejects.toThrow("JOURNAL_UNAVAILABLE");
  await expect(operationJournal({ ...storage, set: async () => {} }).write({
    id, digest, root: "r", session: "s", result: null, intent: "create",
  })).rejects.toThrow("JOURNAL_UNAVAILABLE");
});
