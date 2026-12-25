import { expect, test } from "bun:test";
import { selectRule } from "../src/orchestrator";
import type { OrchestratorConfig } from "../src/phase6-contract";
import { buildTeamFacts } from "../src/team";

const facts = buildTeamFacts({ timeZone: "UTC", maxAgeMs: 1000 }, undefined, Date.UTC(2026, 0, 5), { normalTask: "unknown" });
const model = { providerID: "p", id: "m" };
const config: OrchestratorConfig = {
  version: 3, enabled: true, mode: "new-only", fallback: model, rules: [
    { id: "first", enabled: true, when: { type: "normal-task", id: "task", value: true }, then: { type: "observe" } },
    { id: "second", enabled: true, when: { type: "weekday", id: "day", days: [1] },
      then: { type: "select", model, mode: "active-handoff" } },
  ],
};
test("earlier unknown vetoes the later winner without hiding its recommendation", () => {
  expect(selectRule(config, facts)).toMatchObject({
    authorized: false, winner: "second", targetModel: model, mode: "active-handoff", reason: "EARLIER_UNKNOWN",
    trace: [{ ruleID: "first", outcome: "unknown", unknownNodeIDs: ["task"] },
      { ruleID: "second", outcome: "true", unknownNodeIDs: [] }],
  });
  expect(selectRule({ ...config, rules: config.rules.slice(0, 1) }, facts)).toMatchObject({
    authorized: false, reason: "CONDITION_UNKNOWN", targetModel: null,
  });
  expect(selectRule({ ...config, rules: [] }, facts).authorized).toBe(true);
  expect(selectRule(config, { ...facts, hasNormalTask: true }).reason).toBe("OBSERVE_ONLY");
});
