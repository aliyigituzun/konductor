import { describe, expect, test } from "bun:test";
import type { FeatureCategory, TodoItem } from "./types.js";
import { defaultFeaturePhaseId, filterFeatureCategories, isAssetRequest, linkedPhaseIds } from "./featureFilters.js";

const categories: FeatureCategory[] = [
  {
    id: "dashboard",
    title: "Dashboard",
    items: [
      { id: "filters", title: "Filters", status: "todo", phase_ids: ["build"] },
      { id: "empty-state", title: "Empty state", status: "todo", phase_ids: ["polish"] },
      { id: "responsive", title: "Responsive layout", status: "todo", phase_ids: ["build", "polish"] },
      { id: "legacy", title: "Legacy item", status: "todo" },
    ],
  },
  {
    id: "api",
    title: "API",
    items: [{ id: "health", title: "Health check", status: "done", phase_ids: ["release"] }],
  },
];

describe("filterFeatureCategories", () => {
  test("shows all categories when no phases are selected", () => {
    expect(filterFeatureCategories(categories, [])).toEqual(categories);
  });

  test("uses union semantics for multiple selected phases", () => {
    const result = filterFeatureCategories(categories, ["build", "polish"]);
    expect(result.map((category) => category.id)).toEqual(["dashboard"]);
    expect(result[0]!.items.map((item) => item.id)).toEqual(["filters", "empty-state", "responsive"]);
  });

  test("omits categories with no matching features", () => {
    expect(filterFeatureCategories(categories, ["release"]).map((category) => category.id)).toEqual(["api"]);
  });
});

describe("linkedPhaseIds", () => {
  test("keeps legacy to-dos without explicit phase placement renderable", () => {
    const legacyTodo = {
      id: "legacy",
      title: "Existing work",
      status: "todo",
      related_feature_item_ids: ["filters"],
      related_asset_ids: [],
    } as unknown as TodoItem;

    expect(linkedPhaseIds(legacyTodo, new Map([["filters", ["build"]]]))).toEqual(["build"]);
  });
});

describe("isAssetRequest", () => {
  test("separates asset requests from work to-dos, treating records without a kind as work", () => {
    const base = { id: "t", title: "T", status: "todo", related_feature_item_ids: [], related_phase_ids: [], related_asset_ids: [] };
    expect(isAssetRequest({ ...base, kind: "asset_request", requested_asset_id: "logo" } as unknown as TodoItem)).toBe(true);
    expect(isAssetRequest({ ...base, kind: "work" } as unknown as TodoItem)).toBe(false);
    expect(isAssetRequest(base as unknown as TodoItem)).toBe(false);
  });
});

describe("defaultFeaturePhaseId", () => {
  test("uses the only selected phase as the creation default", () => {
    expect(defaultFeaturePhaseId(["build"])).toBe("build");
  });

  test("leaves the creation default empty without exactly one selected phase", () => {
    expect(defaultFeaturePhaseId([])).toBe("");
    expect(defaultFeaturePhaseId(["build", "polish"])).toBe("");
  });
});
