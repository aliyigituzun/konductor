import { expect, test } from "bun:test";
import { ProjectRepositoriesSchema, joinRepositoryPath, listRepositories, repositoryPath } from "./repositories.js";

test("repository paths resolve against the project's repository", () => {
  const repos = ProjectRepositoriesSchema.parse([
    { id: "api", path: "../api" },
    { id: "site", path: "/srv/site/" },
  ]);
  expect(repositoryPath("/work/game", repos, null)).toBe("/work/game");
  expect(repositoryPath("/work/game", repos, "primary")).toBe("/work/game");
  expect(repositoryPath("/work/game", repos, "api")).toBe("/work/api");
  expect(repositoryPath("/work/game", repos, "site")).toBe("/srv/site");
  expect(repositoryPath("/work/game", repos, "nope")).toBeNull();
  expect(joinRepositoryPath("/a/b", "./c/../d")).toBe("/a/b/d");
});

test("ids are unique, lowercase and never primary", () => {
  expect(ProjectRepositoriesSchema.safeParse([{ id: "api", path: "a" }, { id: "api", path: "b" }]).success).toBe(false);
  expect(ProjectRepositoriesSchema.safeParse([{ id: "primary", path: "a" }]).success).toBe(false);
  expect(ProjectRepositoriesSchema.safeParse([{ id: "Api", path: "a" }]).success).toBe(false);
  expect(ProjectRepositoriesSchema.parse([{ id: "api", path: "a" }])[0]).toEqual({ id: "api", path: "a", default_branch: "main", description: "" });
});

test("the list starts with the project's own repository", () => {
  const list = listRepositories("/work/game", "trunk", [{ id: "api", path: "../api", default_branch: "main", description: "" }]);
  expect(list.map((repo) => [repo.id, repo.resolved_path, repo.primary])).toEqual([["primary", "/work/game", true], ["api", "/work/api", false]]);
  expect(list[0]!.default_branch).toBe("trunk");
});
