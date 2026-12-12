import { z } from "zod";

/**
 * More than one repository per project. The project's own repository (where
 * `konductor.config.json` lives) is always `primary`; `repositories` lists the
 * others. A launch chooses one to work in, and the brief lists them all.
 */

export const PRIMARY_REPOSITORY_ID = "primary";

export const RepositoryIdSchema = z.string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and dashes.")
  .refine((id) => id !== PRIMARY_REPOSITORY_ID, "primary names the project's own repository.");

export const ProjectRepositorySchema = z.object({
  id: RepositoryIdSchema,
  /** Absolute, or relative to the project's repository. */
  path: z.string().min(1),
  default_branch: z.string().min(1).default("main"),
  description: z.string().max(500).default(""),
});
export type ProjectRepository = z.infer<typeof ProjectRepositorySchema>;

export const ProjectRepositoriesSchema = z.array(ProjectRepositorySchema)
  .refine((list) => new Set(list.map((entry) => entry.id)).size === list.length, "Repository ids must be unique.");

// Pure path handling: this package is also bundled into the dashboard.
const isAbsolutePath = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/** Join and normalize POSIX-style; `..` past the root stays at the root. */
export function joinRepositoryPath(base: string, relative: string): string {
  const root = base.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of `${base}/${relative}`.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return root + parts.join("/");
}

/** Where a repository is on disk; `primary` (or null) is the project's own. */
export function repositoryPath(projectRepoPath: string, repositories: ProjectRepository[] | undefined, id: string | null | undefined): string | null {
  if (!id || id === PRIMARY_REPOSITORY_ID) return projectRepoPath;
  const entry = (repositories ?? []).find((candidate) => candidate.id === id);
  if (!entry) return null;
  return isAbsolutePath(entry.path) ? joinRepositoryPath(entry.path, ".") : joinRepositoryPath(projectRepoPath, entry.path);
}

/** Every repository, primary first, with its resolved path. */
export function listRepositories(
  projectRepoPath: string,
  defaultBranch: string,
  repositories: ProjectRepository[] | undefined,
): Array<ProjectRepository & { id: string; resolved_path: string; primary: boolean }> {
  return [
    { id: PRIMARY_REPOSITORY_ID, path: ".", default_branch: defaultBranch, description: "The project's own repository.", resolved_path: projectRepoPath, primary: true },
    ...(repositories ?? []).map((entry) => ({ ...entry, resolved_path: repositoryPath(projectRepoPath, repositories, entry.id)!, primary: false })),
  ];
}
