import { existsSync } from "node:fs";
import {
  ProjectRepositorySchema,
  listRepositories,
  repositoryPath,
  type ProjectRepository,
} from "@konductor/schema";
import { readConfig, writeConfig } from "./config.js";

/** A project's repositories as configuration and the CLI show them. */
export type RepositoryListing = ReturnType<typeof listRepositories>[number] & { exists: boolean };

async function requireConfig(cwd: string) {
  const config = await readConfig(cwd);
  if (!config) throw new Error("No Konductor configuration in this directory.");
  return config;
}

export async function listProjectRepositories(cwd: string): Promise<RepositoryListing[]> {
  const config = await requireConfig(cwd);
  return listRepositories(cwd, config.default_branch, config.repositories).map((repo) => ({ ...repo, exists: existsSync(repo.resolved_path) }));
}

export class RepositoryError extends Error {
  constructor(message: string, readonly code: "REPOSITORY_INVALID" | "REPOSITORY_NOT_FOUND") {
    super(message);
    this.name = "RepositoryError";
  }
}

/** Add a repository, or replace the one with the same id. Its path must exist. */
export async function saveProjectRepository(cwd: string, input: unknown): Promise<ProjectRepository> {
  const parsed = ProjectRepositorySchema.safeParse(input);
  if (!parsed.success) {
    throw new RepositoryError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "repository"}: ${issue.message}`).join("; "), "REPOSITORY_INVALID");
  }
  const config = await requireConfig(cwd);
  const repository = parsed.data;
  const others = (config.repositories ?? []).filter((entry) => entry.id !== repository.id);
  const path = repositoryPath(cwd, [repository], repository.id)!;
  if (!existsSync(path)) throw new RepositoryError(`Nothing at ${path}.`, "REPOSITORY_INVALID");
  if (path === cwd) throw new RepositoryError("That is the project's own repository.", "REPOSITORY_INVALID");
  await writeConfig(cwd, { ...config, repositories: [...others, repository] });
  return repository;
}

export async function removeProjectRepository(cwd: string, id: string): Promise<void> {
  const config = await requireConfig(cwd);
  const repositories = config.repositories ?? [];
  if (!repositories.some((entry) => entry.id === id)) throw new RepositoryError(`No repository called ${id}.`, "REPOSITORY_NOT_FOUND");
  await writeConfig(cwd, { ...config, repositories: repositories.filter((entry) => entry.id !== id) });
}
