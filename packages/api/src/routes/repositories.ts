import { listProjectRepositories, removeProjectRepository, RepositoryError, saveProjectRepository } from "@konductor/store";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { requireProject } from "./projects.js";

/** The project's repositories: the primary one plus any others agents may work in. */
export function registerRepositoryRoutes(router: Router): void {
  const fail = (error: unknown): never => {
    if (error instanceof RepositoryError) {
      throw new ApiError(error.message, { status: error.code === "REPOSITORY_NOT_FOUND" ? 404 : 400, code: error.code });
    }
    throw error;
  };

  router.get("/api/projects/:id/repositories", async ({ params }) => {
    const project = await requireProject(params["id"]!);
    return json({ repositories: await listProjectRepositories(project.repo_path) });
  });

  router.put("/api/projects/:id/repositories/:repo", async ({ params, request }) => {
    const project = await requireProject(params["id"]!);
    const body = await readJsonBody<Record<string, unknown>>(request);
    await saveProjectRepository(project.repo_path, { ...body, id: params["repo"] }).catch(fail);
    return json({ repositories: await listProjectRepositories(project.repo_path) });
  });

  router.delete("/api/projects/:id/repositories/:repo", async ({ params }) => {
    const project = await requireProject(params["id"]!);
    await removeProjectRepository(project.repo_path, params["repo"]!).catch(fail);
    return json({ repositories: await listProjectRepositories(project.repo_path) });
  });
}
