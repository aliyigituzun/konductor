import { isModuleEnabled, type ModuleId, type ProjectModules } from "@konductor/schema";
import type { FeatureFlags } from "./types.js";

/** The six project tabs (DASHBOARD_REDESIGN_IMPLEMENTATION.md, section 3). */
export type DashboardTabId = "now" | "plan" | "agents" | "assets" | "reviews" | "docs";

export const DASHBOARD_TABS: Array<{ id: DashboardTabId; label: string }> = [
  { id: "now", label: "Now" },
  { id: "plan", label: "Plan" },
  { id: "agents", label: "Agents" },
  { id: "assets", label: "Assets" },
  { id: "reviews", label: "Reviews" },
  { id: "docs", label: "Docs" },
];

/** Views inside a tab, carried as `?view=`. The first entry is the default. */
export const PLAN_VIEWS = ["features", "todos"] as const;
export const AGENT_VIEWS = ["sessions", "chat", "tasks", "approvals", "memory"] as const;
export type PlanView = typeof PLAN_VIEWS[number];
export type AgentView = typeof AGENT_VIEWS[number];

export function planView(value: string | null): PlanView {
  return (PLAN_VIEWS as readonly string[]).includes(value ?? "") ? value as PlanView : "features";
}

export function agentView(value: string | null): AgentView {
  return (AGENT_VIEWS as readonly string[]).includes(value ?? "") ? value as AgentView : "sessions";
}

/** Tabs backed by an optional host-wide feature; a tab with no entry here is always shown. */
export const TAB_FEATURE_REQUIREMENT: Partial<Record<DashboardTabId, keyof FeatureFlags>> = {
  assets: "asset_manager_enabled",
  reviews: "customer_endpoint_enabled",
  docs: "docs_manager_enabled",
};

/** Tabs a module adds; a tab with no entry here is core and always shown. */
export const TAB_MODULE: Partial<Record<DashboardTabId, ModuleId>> = {
  assets: "assets",
  reviews: "previews",
  docs: "wiki",
};

/**
 * Whether a module is on in this project. `modules` is null before the project's
 * configuration has loaded; that counts as on so nothing flashes away meanwhile.
 */
export function isModuleOn(modules: ProjectModules | null | undefined, id: ModuleId): boolean {
  return !modules || isModuleEnabled(modules, id);
}

/**
 * A tab shows only when both the host-wide onboarding flag and this project's
 * module allow it, so different projects (and Project Spaces) can carry different
 * sets. `features` is null while the host flags are still loading, and `modules`
 * is null/omitted before a project's config has loaded: both count as enabled so
 * a tab does not flash away during that gap.
 */
export function isTabEnabled(
  tab: DashboardTabId,
  features: FeatureFlags | null,
  modules?: ProjectModules | null,
): boolean {
  const hostKey = TAB_FEATURE_REQUIREMENT[tab];
  const hostEnabled = !hostKey || (features?.[hostKey] ?? true);
  const moduleId = TAB_MODULE[tab];
  return hostEnabled && (!moduleId || isModuleOn(modules, moduleId));
}

/** Agents views shown in this project: Memory only while the Memory module is on. */
export function agentViews(modules: ProjectModules | null | undefined): AgentView[] {
  return AGENT_VIEWS.filter((view) => view !== "memory" || isModuleOn(modules, "memory"));
}

export function isDashboardTab(value: string | null): value is DashboardTabId {
  return DASHBOARD_TABS.some((tab) => tab.id === value);
}

/**
 * Rewrites a link from the nine-tab dashboard to the six-tab one, or returns null
 * when the params are already current. Old links keep working: `status` becomes
 * `now`, `features`/`todos` become Plan views, `memory`/`approvals` become Agents
 * views, and `files` (Project Details) opens with `info=1`.
 */
export function migrateTabParams(params: URLSearchParams): URLSearchParams | null {
  const tab = params.get("tab");
  const next = new URLSearchParams(params);
  switch (tab) {
    case "status": next.set("tab", "now"); break;
    case "features": next.set("tab", "plan"); next.set("view", "features"); break;
    case "todos": next.set("tab", "plan"); next.set("view", "todos"); break;
    case "memory": next.set("tab", "agents"); next.set("view", "memory"); break;
    case "approvals": next.set("tab", "agents"); next.set("view", "approvals"); break;
    case "files": next.delete("tab"); next.set("info", "1"); break;
    default: return null;
  }
  return next;
}
