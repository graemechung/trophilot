import type { QuotaSourceEntry } from "./phase6-contract";
import type { TeamFacts } from "./team";

/** The facts are anonymous; not even an account identifier enters the registry. */
export function quotaSources(facts: TeamFacts): QuotaSourceEntry[] {
  return Array.from(facts.records.values(), record => {
    const reports = record.accounts ?? [record];
    const { provider, period } = record;
    return {
      provider, period, label: `${provider} · ${period}`,
      state: reports.every(r => r.present && r.freshness === "fresh") ? "ready"
        : reports.some(r => r.freshness === "stale") ? "stale" : "unavailable",
      supported: period === "five_hour" ? ["remaining", "pacing-surplus", "window-state", "reset-by"]
        : ["remaining", "pacing-surplus"],
    };
  });
}
