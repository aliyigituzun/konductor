import { describe, expect, test } from "bun:test";
import type { ProjectModules } from "@konductor/schema";
import { agentViews, isTabEnabled } from "./tabs.js";

const modules = (on: string[]): ProjectModules => Object.fromEntries(
  ["assets", "wiki", "previews", "memory", "github", "usage"].map((id) => [id, { enabled: on.includes(id), settings: {} }]),
);
const hostAll = { asset_manager_enabled: true, docs_manager_enabled: true, customer_endpoint_enabled: true };

describe("tabs follow modules", () => {
  test("module tabs hide while their module is off; core tabs never do", () => {
    const none = modules([]);
    expect(isTabEnabled("assets", hostAll, none)).toBe(false);
    expect(isTabEnabled("reviews", hostAll, none)).toBe(false);
    expect(isTabEnabled("docs", hostAll, none)).toBe(false);
    for (const tab of ["now", "plan", "agents"] as const) expect(isTabEnabled(tab, hostAll, none)).toBe(true);
    const all = modules(["assets", "wiki", "previews"]);
    expect(isTabEnabled("assets", hostAll, all)).toBe(true);
    expect(isTabEnabled("reviews", hostAll, all)).toBe(true);
    expect(isTabEnabled("docs", hostAll, all)).toBe(true);
  });

  test("the host switch still narrows a module that is on", () => {
    expect(isTabEnabled("assets", { ...hostAll, asset_manager_enabled: false }, modules(["assets"]))).toBe(false);
  });

  test("nothing hides while configuration is loading", () => {
    expect(isTabEnabled("assets", null, null)).toBe(true);
    expect(agentViews(null)).toEqual(["sessions", "chat", "tasks", "approvals", "memory"]);
  });

  test("the Memory view needs the Memory module", () => {
    expect(agentViews(modules([]))).toEqual(["sessions", "chat", "tasks", "approvals"]);
    expect(agentViews(modules(["memory"]))).toEqual(["sessions", "chat", "tasks", "approvals", "memory"]);
  });
});
