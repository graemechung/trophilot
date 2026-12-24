const domesticPlanIDs = new Set(["glm-coding-plan", "zhipu", "zhipuai-coding-plan"]);

/**
 * Model provider IDs are opaque; even a matching display label is not evidence.
 * Only an exact match on one of the three IDs below maps to the Quota provider
 * `zhipu`. No prefix, display name, other text, percent value or assumed shared
 * quota pool is ever used to infer a mapping.
 */
export function quotaProviderIdForModelProvider(id: string): "zhipu" | null {
  return domesticPlanIDs.has(id) ? "zhipu" : null;
}
