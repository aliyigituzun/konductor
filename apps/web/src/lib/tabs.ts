import type { FeatureFlags, ProjectFeatureFlags } from "./types.js";

export type DashboardTabId = "status" | "features" | "todos" | "agents" | "memory" | "assets" | "reviews" | "docs" | "files";

/** Tabs backed by an optional host-wide feature; a tab with no entry here is always shown. */
export const TAB_FEATURE_REQUIREMENT: Partial<Record<DashboardTabId, keyof FeatureFlags>> = {
  assets: "asset_manager_enabled",
  reviews: "customer_endpoint_enabled",
  docs: "docs_manager_enabled",
  files: "docs_manager_enabled",
};

/** Tabs backed by an optional per-project feature; a tab with no entry here is always shown. */
export const TAB_PROJECT_FEATURE_REQUIREMENT: Partial<Record<DashboardTabId, keyof ProjectFeatureFlags>> = {
  assets: "assets_enabled",
  reviews: "reviews_enabled",
  docs: "wiki_enabled",
};

/**
 * A tab shows only when both the host-wide onboarding flag and this project's own
 * toggle allow it, so different projects (and Project Spaces) can carry different
 * feature sets. `features` is null while the host flags are still loading, and
 * `projectFeatures` is null/omitted before a project's config has loaded — both
 * default to "assume enabled" so a tab does not flash away during that gap.
 */
export function isTabEnabled(
  tab: DashboardTabId,
  features: FeatureFlags | null,
  projectFeatures?: ProjectFeatureFlags | null,
): boolean {
  const hostKey = TAB_FEATURE_REQUIREMENT[tab];
  const hostEnabled = !hostKey || (features?.[hostKey] ?? true);
  const projectKey = TAB_PROJECT_FEATURE_REQUIREMENT[tab];
  const projectEnabled = !projectKey || (projectFeatures?.[projectKey] ?? true);
  return hostEnabled && projectEnabled;
}
