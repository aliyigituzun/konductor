import { describe, expect, test } from "bun:test";
import type { AuthPrincipal, UserPermission } from "@konductor/schema";
import { memberSatisfies, principalHas, projectRequirement } from "./project-policy.js";

const SET = "00000000-0000-4000-8000-000000000000";
const member = (permissions: UserPermission[], projectIds = ["p1"], status: "active" | "disabled" = "active") => ({
  user: { id: "u", role: "member", status, permission_sets: [{ id: SET, name: "Set", permissions, project_ids: projectIds }] },
} as unknown as AuthPrincipal);
const admin = { user: { id: "a", role: "admin", status: "active", permission_sets: [] } } as unknown as AuthPrincipal;

describe("projectRequirement", () => {
  test("reads are not project-gated", () => {
    expect(projectRequirement("GET", "/api/project/p1/features")).toBeNull();
  });

  test("specific routes map to their permission, others to participation", () => {
    expect(projectRequirement("POST", "/api/project/p1/decisions/d1/resolve")).toEqual({ projectId: "p1", require: ["decisions.resolve"] });
    expect(projectRequirement("POST", "/api/projects/p1/sessions")).toEqual({ projectId: "p1", require: ["agents.remote.use"] });
    expect(projectRequirement("PUT", "/api/projects/p1/agent-policy")?.require).toEqual(["agents.remote.policy.edit", "agents.remote.budgets.edit"]);
    expect(projectRequirement("PUT", "/api/project/p1/config/features")?.require).toBe("admin");
    expect(projectRequirement("PUT", "/api/projects/p1/modules/assets")?.require).toBe("admin");
    expect(projectRequirement("POST", "/api/project/p1/something-new")).toEqual({ projectId: "p1", require: "participant" });
  });

  test("deleting the project itself is left to the coarse check", () => {
    expect(projectRequirement("DELETE", "/api/project/p1")).toBeNull();
  });
});

describe("memberSatisfies", () => {
  test("a permission must come from a set on that project", () => {
    expect(memberSatisfies(member(["decisions.resolve"]), "p1", ["decisions.resolve"])).toBe(true);
    expect(memberSatisfies(member(["decisions.resolve"]), "p2", ["decisions.resolve"])).toBe(false);
    expect(memberSatisfies(member(["decisions.add"]), "p1", ["decisions.resolve"])).toBe(false);
  });

  test("participation and admin-only routes", () => {
    expect(memberSatisfies(member(["todos.add"]), "p1", "participant")).toBe(true);
    expect(memberSatisfies(member(["todos.add"]), "p2", "participant")).toBe(false);
    expect(memberSatisfies(member(["todos.add"]), "p1", "admin")).toBe(false);
    expect(memberSatisfies(admin, "p1", "admin")).toBe(true);
  });

  test("auth off allows everything", () => {
    expect(principalHas(null, "p1", "agents.remote.approve")).toBe(true);
  });
});
