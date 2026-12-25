import type { OrchestratorConfig, Reason, RuleSet, RuleTrace } from "./phase6-contract";
import { evaluateRule, type TeamFacts } from "./team";

/** First true wins. Earlier missing evidence permanently withholds authority. */
export function selectRule(config: RuleSet | OrchestratorConfig, facts: TeamFacts) {
  const trace: RuleTrace[] = [];
  let unknown = false;
  const result = (winner: string | null, reason: Reason | null,
    action: (typeof config.rules)[number]["then"] | RuleSet["fallback"] | null) => ({
    winner, reason, authorized: !reason && action?.type === "select", trace,
    targetPreset: action && "preset" in action ? action.preset : null,
    targetModel: action && "model" in action ? action.model : null,
    mode: "mode" in config ? (action && "mode" in action && action.mode) || config.mode : null,
  });
  if ("enabled" in config && !config.enabled) return result(null, "AUTO_DISABLED", null);
  for (const rule of config.rules) {
    if (!rule.enabled) {
      trace.push({ ruleID: rule.id, outcome: "disabled", unknownNodeIDs: [] });
      continue;
    }
    const { value, unknown: ids } = evaluateRule(rule.when, facts);
    trace.push({ ruleID: rule.id, outcome: value === "unknown" ? value : value ? "true" : "false", unknownNodeIDs: ids });
    if (value === "unknown") unknown = true;
    if (value === true) {
      return result(rule.id, rule.then.type === "observe" ? "OBSERVE_ONLY" : unknown ? "EARLIER_UNKNOWN" : null, rule.then);
    }
  }
  if (unknown) return result(null, "CONDITION_UNKNOWN", null);
  if (!config.fallback) return result(null, "NO_TARGET", null);
  if ("type" in config.fallback) return result(null, null, config.fallback);
  return result(null, null, { type: "select", model: config.fallback });
}
