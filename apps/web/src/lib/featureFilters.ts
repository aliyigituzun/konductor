import type { FeatureCategory, TodoItem } from "./types.js";

/** A to-do belongs to every phase of the features it is linked to. */
export function linkedPhaseIds(todo: TodoItem, phaseIdsByFeature: Map<string, string[]>): string[] {
  // Older persisted to-dos predate explicit phase placement. The API normally
  // normalizes them, but the dashboard must also tolerate an already-loaded
  // legacy record rather than crashing the entire route while it is rendered.
  const relatedFeatureIds = Array.isArray(todo.related_feature_item_ids) ? todo.related_feature_item_ids : [];
  const relatedPhaseIds = Array.isArray(todo.related_phase_ids) ? todo.related_phase_ids : [];
  const featureIds = [...relatedFeatureIds, ...(todo.feature_item_id ? [todo.feature_item_id] : [])];
  return [...new Set([...relatedPhaseIds, ...featureIds.flatMap((id) => phaseIdsByFeature.get(id) ?? [])])];
}

/** Asset requests are to-dos raised from the asset library; the To-dos queue shows them in their own view. */
export function isAssetRequest(todo: TodoItem): boolean {
  return todo.kind === "asset_request";
}

export function filterFeatureCategories(
  categories: FeatureCategory[],
  selectedPhaseIds: string[],
): FeatureCategory[] {
  if (selectedPhaseIds.length === 0) return categories;
  const selected = new Set(selectedPhaseIds);
  return categories
    .map((category) => ({
      ...category,
      items: category.items.filter((item) => item.phase_ids?.some((phaseId) => selected.has(phaseId))),
    }))
    .filter((category) => category.items.length > 0);
}

/** Returns the sole phase filter for use as a creation-form default. */
export function defaultFeaturePhaseId(selectedPhaseIds: string[]): string {
  return selectedPhaseIds.length === 1 ? selectedPhaseIds[0]! : "";
}
