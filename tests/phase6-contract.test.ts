import { expect, test } from "bun:test";
import { Capabilities, phase6Methods, Reply, TeamCondition, Write } from "../src/phase6-contract";

const revisions = { tree: null, catalog: null, generation: 1, slim: null, trophilot: null };
const write = { requestID: "req", sessionID: "ses", operationID: crypto.randomUUID(), expected: revisions };

test("mutations require UUIDv4 and a closed revision tuple", () => {
  expect(Object.keys(phase6Methods)).toHaveLength(28);
  expect(Write.safeParse(write).success).toBe(true);
  for (const change of [
    { operationID: "00000000-0000-1000-8000-000000000000" }, { expected: { ...revisions, extra: 1 } },
    { operationID: undefined }, { expected: { ...revisions, tree: undefined } }, { extra: 1 },
  ]) expect(Write.safeParse({ ...write, ...change }).success).toBe(false);
  expect(phase6Methods.modelCatalog.input.safeParse({ requestID: "req", limit: 129 }).success).toBe(false);
});

test("reply variants are closed; conditions reject deep and non-unique trees", () => {
  const failure = { requestID: "req", revisions, ok: false, error: { code: "INTERNAL", retryable: false, effect: "none" } };
  expect(Reply(Capabilities).safeParse(failure).success).toBe(true);
  expect(Reply(Capabilities).safeParse({ ...failure, data: {} }).success).toBe(false);
  expect(Reply(Capabilities).safeParse({ ...failure, error: { ...failure.error, message: "raw" } }).success).toBe(false);
  let node: unknown = { id: "leaf", type: "normal-task", value: true };
  expect(TeamCondition.safeParse({ id: "and", type: "all", children: [node, node] }).success).toBe(false);
  for (let i = 0; i < 5000; i++) node = { id: `n${i}`, type: "not", child: node };
  expect(TeamCondition.safeParse(node).success).toBe(false);
});
