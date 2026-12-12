import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  DEFAULT_OTEL_ENV,
  configPath,
  ensureProjectMcpConfig,
  getProject,
  importantProjectPaths,
  listProjectRuns,
  listDecisions,
  readConfig,
  readHistory,
  readRegistryWithReachability,
  readStatus,
  readTelemetry,
  resetTelemetryUsage,
  readUpdates,
  reconcileInternalProfileTokens,
  writeProviderSecret,
  removeProject,
  repoLocal,
  writeConfig,
  setModuleEnabled,
} from "@konductor/store";
import type { AuthPrincipal, KonductorConfig, RegistryEntry, StatusSnapshot, UserPermission } from "@konductor/schema";
import { KonductorConfigSchema, ProjectFeatureFlagsSchema, validateProfile } from "@konductor/schema";
import { resolveAdapter } from "@konductor/agents";
import { principalHas } from "../auth/project-policy.js";
import { ApiError, json, readJsonBody, type Router } from "../router.js";

const MANAGED_DOCS_DIR = "docs";
export const MAX_MANAGED_DOC_BYTES = 1024 * 1024;

interface ManagedDocRecord {
  path: string;
  title: string;
  content: string;
}

export interface WikiLink {
  target: string;
  label: string;
  path: string | null;
}

async function requireProject(id: string): Promise<RegistryEntry> {
  const entry = await getProject(id);
  if (!entry) {
    throw new ApiError(`Project ${id} not found.`, {
      status: 404,
      code: "PROJECT_NOT_FOUND",
      hint: "Run `konductor init` in the repo, or refresh the dashboard registry.",
    });
  }
  if (!existsSync(entry.repo_path)) {
    throw new ApiError(`Project ${id} is registered at a path that no longer exists.`, {
      status: 410,
      code: "PROJECT_UNREACHABLE",
      hint: `Expected it at ${entry.repo_path}. Re-run \`konductor init\` from its new location.`,
    });
  }
  return entry;
}

/** Resolve a caller-supplied doc filename against a repo root; null if it escapes. */
function resolveRepoDoc(repoPath: string, filename: string): string | null {
  if (!filename.endsWith(".md")) return null;
  const root = resolve(repoPath);
  const target = resolve(root, filename);
  if (target !== root && !target.startsWith(root + sep)) return null;
  return target;
}

/** Managed docs are deliberately fenced into `docs/`; arbitrary repo editing is out of scope. */
function resolveManagedDoc(repoPath: string, filename: string): string | null {
  if (!filename.endsWith(".md") && !filename.endsWith(".markdown")) return null;
  const target = resolveRepoDoc(repoPath, filename);
  const docsRoot = resolve(repoPath, MANAGED_DOCS_DIR);
  if (!target || target === docsRoot || !target.startsWith(docsRoot + sep)) return null;
  const relativePath = relative(docsRoot, target);
  if (!relativePath || relativePath.split(sep).some((segment) => !segment || segment.startsWith("."))) return null;
  return target;
}

/** Recursively list Markdown pages within the managed docs directory, in stable path order. */
async function listManagedDocs(repoPath: string): Promise<string[]> {
  const docsRoot = resolve(repoPath, MANAGED_DOCS_DIR);
  if (!existsSync(docsRoot)) return [];
  if ((await lstat(docsRoot)).isSymbolicLink()) return [];
  const files: string[] = [];

  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(child);
      } else if (entry.isFile() && (entry.name.endsWith(".md") || entry.name.endsWith(".markdown"))) {
        files.push(relative(repoPath, child).split(sep).join("/"));
      }
    }
  }

  await visit(docsRoot);
  return files.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

function docTitle(path: string, content: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const basename = path.split("/").slice(-1)[0]!.replace(/\.markdown?$/i, "").replace(/[-_]+/g, " ");
  return heading || (basename === "index" ? "Overview" : basename);
}

function parseWikiLinkSyntax(content: string): Array<{ target: string; label: string }> {
  const links: Array<{ target: string; label: string }> = [];
  const pattern = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
  for (const match of content.matchAll(pattern)) {
    const target = match[1]?.trim();
    if (!target) continue;
    links.push({ target, label: match[2]?.trim() || target });
  }
  return links;
}

function resolveWikiLink(target: string, records: ManagedDocRecord[]): string | null {
  const clean = target.trim().replace(/^\/+/, "");
  if (!clean || clean.split("/").some((segment) => segment === "." || segment === "..")) return null;
  const prefixed = clean.startsWith("docs/") ? clean : `docs/${clean}`;
  const pathCandidates = new Set([prefixed, /\.markdown?$/i.test(prefixed) ? prefixed : `${prefixed}.md`]);
  const pathMatch = records.find((record) => pathCandidates.has(record.path));
  if (pathMatch) return pathMatch.path;
  const needle = clean.replace(/^docs\//, "").replace(/\.markdown?$/i, "").toLocaleLowerCase();
  return records.find((record) => record.title.toLocaleLowerCase() === needle)?.path ?? null;
}

async function readManagedDocRecords(repoPath: string): Promise<ManagedDocRecord[]> {
  const paths = await listManagedDocs(repoPath);
  return Promise.all(paths.map(async (path) => {
    const content = await readFile(resolve(repoPath, path), "utf-8");
    return { path, title: docTitle(path, content), content };
  }));
}

async function documentLinks(repoPath: string, path: string): Promise<{ outgoing: WikiLink[]; backlinks: ManagedDocRecord[] }> {
  const records = await readManagedDocRecords(repoPath);
  const current = records.find((record) => record.path === path);
  if (!current) throw new ApiError("Document not found.", { status: 404, code: "DOC_NOT_FOUND" });
  const asLinks = (content: string): WikiLink[] => parseWikiLinkSyntax(content).map(({ target, label }) => ({
    target,
    label,
    path: resolveWikiLink(target, records),
  }));
  const outgoing = asLinks(current.content);
  const backlinks = records.filter((record) => record.path !== path && asLinks(record.content).some((link) => link.path === path));
  return { outgoing, backlinks };
}

/** Refuse symlinked page paths or directories before a write can leave the repository. */
async function ensureWritableManagedDoc(repoPath: string, docPath: string): Promise<void> {
  const repoRoot = await realpath(repoPath);
  const docsRoot = resolve(repoPath, MANAGED_DOCS_DIR);
  await mkdir(dirname(docPath), { recursive: true });
  const realDocsRoot = await realpath(docsRoot);
  const realParent = await realpath(dirname(docPath));
  if (
    (realDocsRoot !== repoRoot && !realDocsRoot.startsWith(repoRoot + sep))
    || (realParent !== realDocsRoot && !realParent.startsWith(realDocsRoot + sep))
  ) {
    throw new ApiError("Document path resolves outside the managed docs directory.", {
      status: 400,
      code: "DOC_PATH_INVALID",
    });
  }
  if (existsSync(docPath) && (await lstat(docPath)).isSymbolicLink()) {
    throw new ApiError("A document cannot overwrite a symbolic link.", {
      status: 400,
      code: "DOC_PATH_INVALID",
    });
  }
}

/** Strip the OTEL variables Konductor added, leaving anything the user set. */
async function cleanOtelConfig(repoPath: string): Promise<void> {
  const settingsPath = join(repoPath, ".claude", "settings.local.json");
  if (!existsSync(settingsPath)) return;
  try {
    const settings = JSON.parse(await readFile(settingsPath, "utf-8")) as Record<string, unknown>;
    const env = settings["env"] as Record<string, string> | undefined;
    if (!env) return;
    for (const key of Object.keys(DEFAULT_OTEL_ENV)) delete env[key];
    if (Object.keys(env).length === 0) delete settings["env"];
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), "utf-8");
  } catch {
    // A malformed settings file is the user's to fix; deletion should not fail on it.
  }
}

export function registerProjectRoutes(router: Router): void {
  router.get("/api/registry", async () => json(await readRegistryWithReachability()));

  router.get("/api/project/:id/info", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    return json(importantProjectPaths(entry.repo_path));
  });

  router.get("/api/project/:id/docs", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    return json({ files: await listManagedDocs(entry.repo_path) });
  });

  router.get("/api/project/:id/docs/links", async ({ params, url }) => {
    const entry = await requireProject(params["id"]!);
    const path = url.searchParams.get("path");
    if (!path || !resolveManagedDoc(entry.repo_path, path)) {
      throw new ApiError("A managed document path is required.", { status: 400, code: "DOC_PATH_INVALID" });
    }
    const links = await documentLinks(entry.repo_path, path);
    return json({
      path,
      outgoing: links.outgoing,
      backlinks: links.backlinks.map(({ path: backlinkPath, title }) => ({ path: backlinkPath, title })),
    });
  });

  router.put("/api/project/:id/docs", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<{ path?: unknown; content?: unknown }>(request);
    if (typeof body.path !== "string" || typeof body.content !== "string") {
      throw new ApiError("A document path and Markdown content are required.", {
        status: 400,
        code: "DOC_CONTENT_REQUIRED",
      });
    }
    const docPath = resolveManagedDoc(entry.repo_path, body.path);
    if (!docPath) {
      throw new ApiError("Documents must be Markdown files inside `docs/`.", {
        status: 400,
        code: "DOC_PATH_INVALID",
      });
    }
    if (Buffer.byteLength(body.content, "utf-8") > MAX_MANAGED_DOC_BYTES) {
      throw new ApiError("Document is too large to save.", {
        status: 413,
        code: "DOC_TOO_LARGE",
      });
    }
    await ensureWritableManagedDoc(entry.repo_path, docPath);
    const filename = docPath.split(sep).slice(-1)[0]!;
    const tempPath = join(dirname(docPath), `.${filename}.${randomUUID()}.konductor-write`);
    await writeFile(tempPath, body.content, "utf-8");
    await rename(tempPath, docPath);
    return json({ path: body.path, content: body.content });
  });

  router.get("/api/project/:id/doc", async ({ params, url }) => {
    const entry = await requireProject(params["id"]!);
    const filename = url.searchParams.get("file");
    if (!filename) {
      throw new ApiError("Missing `file` query parameter.", {
        status: 400,
        code: "MISSING_FILE",
      });
    }
    const filePath = resolveRepoDoc(entry.repo_path, filename);
    if (!filePath || !existsSync(filePath)) {
      throw new ApiError("File not found.", { status: 404, code: "DOC_NOT_FOUND" });
    }
    return json({ content: await readFile(filePath, "utf-8") });
  });

  router.get("/api/project/:id/agents", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    const [config, runs] = await Promise.all([
      readConfig(entry.repo_path),
      listProjectRuns(entry.repo_path),
    ]);
    const isActive = (status: string) => status === "running" || status === "queued";
    return json({
      config,
      active_runs: runs.filter((run) => isActive(run.status)),
      past_runs: runs.filter((run) => !isActive(run.status)),
    });
  });

  router.put("/api/project/:id/agents/workspace", async ({ params, request, principal }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<{ agents?: NonNullable<KonductorConfig["agents"]>; provider_keys?: Record<string, string> }>(request);
    const current = await readConfig(entry.repo_path);
    if (!current) {
      throw new ApiError("Project has no konductor.config.json.", {
        status: 400,
        code: "CONFIG_MISSING",
      });
    }
    const agents = body.agents;
    if (!agents || agents.profiles.length === 0) {
      throw new ApiError("A project needs at least one agent profile.", {
        status: 400,
        code: "PROFILES_REQUIRED",
      });
    }
    if (!agents.profiles.some((profile) => profile.id === agents.default_profile)) {
      throw new ApiError("The default profile is not one of the configured profiles.", {
        status: 400,
        code: "DEFAULT_PROFILE_INVALID",
      });
    }

    const missing = workspacePermissionsMissing(principal, entry.id, current.agents, agents, body.provider_keys);
    if (missing.length > 0) {
      throw new ApiError("You do not have permission to change these agent settings.", {
        status: 403,
        code: "PROJECT_PERMISSION_DENIED",
        details: missing,
      });
    }

    const parsed = KonductorConfigSchema.safeParse({ ...current, agents });
    if (!parsed.success) {
      throw new ApiError("The agent settings are invalid.", {
        status: 400,
        code: "PROFILE_INVALID",
        details: parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      });
    }
    const next = parsed.data;

    // Preflight only profiles this save adds or changes, so a profile that went
    // stale elsewhere (an uninstalled user harness) does not block unrelated edits.
    const before = new Map((current.agents?.profiles ?? []).map((profile) => [profile.id, JSON.stringify(profile)]));
    const touched = (next.agents?.profiles ?? []).filter((profile) => before.get(profile.id) !== JSON.stringify(profile));
    const problems: string[] = [];
    for (const profile of touched) {
      const manifest = await resolveAdapter(profile.adapter, entry.repo_path).catch(() => null);
      for (const issue of validateProfile(profile, manifest, next.agents?.provider_connections ?? [])) {
        if (issue.severity === "error") problems.push(`${profile.title}: ${issue.message}`);
      }
    }
    if (problems.length > 0) {
      throw new ApiError("A profile cannot be saved as configured.", {
        status: 400,
        code: "PROFILE_INVALID",
        hint: "Fix the fields listed below, then save again.",
        details: problems,
      });
    }

    await writeConfig(entry.repo_path, next);
    for (const [providerId, key] of Object.entries(body.provider_keys ?? {})) {
      if (next.agents?.provider_connections?.some((provider) => provider.id === providerId)) {
        await writeProviderSecret(next.project_id, providerId, key);
      }
    }
    await reconcileInternalProfileTokens(next.project_id, agents.profiles);
    if (agents.profiles.some((profile) => profile.default_mcp !== false)) {
      await ensureProjectMcpConfig(entry.repo_path);
    }

    const runs = await listProjectRuns(entry.repo_path);
    const isActive = (status: string) => status === "running" || status === "queued";
    return json({
      config: next,
      active_runs: runs.filter((run) => isActive(run.status)),
      past_runs: runs.filter((run) => !isActive(run.status)),
    });
  });

  router.put("/api/project/:id/config/features", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const current = await readConfig(entry.repo_path);
    if (!current) {
      throw new ApiError("Project has no konductor.config.json.", {
        status: 400,
        code: "CONFIG_MISSING",
      });
    }
    const parsed = ProjectFeatureFlagsSchema.safeParse(await readJsonBody<unknown>(request));
    if (!parsed.success) {
      throw new ApiError("Feature toggles are invalid.", {
        status: 400,
        code: "PROJECT_FEATURES_INVALID",
        details: parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      });
    }
    // The old toggles now switch the matching modules; `features` is derived from them.
    await setModuleEnabled(entry.repo_path, "wiki", parsed.data.wiki_enabled);
    await setModuleEnabled(entry.repo_path, "assets", parsed.data.assets_enabled);
    await setModuleEnabled(entry.repo_path, "previews", parsed.data.reviews_enabled);
    return json({ features: (await readConfig(entry.repo_path))?.features });
  });

  router.post("/api/project/:id/telemetry/reset", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    return json({ telemetry: await resetTelemetryUsage(entry.repo_path) });
  });

  router.delete("/api/project/:id", async ({ params }) => {
    const id = params["id"]!;
    const entry = await getProject(id);
    await removeProject(id);

    const removed: string[] = [];
    if (entry && existsSync(entry.repo_path)) {
      const paths = repoLocal(entry.repo_path);
      for (const target of [paths.dir, configPath(entry.repo_path), join(entry.repo_path, ".mcp.json")]) {
        if (existsSync(target)) {
          await rm(target, { recursive: true, force: true });
          removed.push(target);
        }
      }
      await cleanOtelConfig(entry.repo_path);
    }
    return json({ deleted: id, removed });
  });

  // Declared last: it would otherwise shadow the more specific /project/:id/* routes.
  router.get("/api/project/:id", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    const repo = entry.repo_path;
    const [status, telemetry, history, updates, runs, config, decisions] = await Promise.all([
      readStatus(repo),
      readTelemetry(repo),
      readHistory(repoLocal(repo).historyDir),
      readUpdates(repo),
      listProjectRuns(repo),
      readConfig(repo),
      listDecisions(repo),
    ]);
    return json({
      entry,
      status,
      telemetry,
      history,
      updates,
      runs,
      config,
      decisions,
      important_paths: importantProjectPaths(repo),
    });
  });
}

export { requireProject, resolveRepoDoc };
export type { StatusSnapshot };

/**
 * Which user permissions a member lacks for this workspace change. Each part of the
 * agents block maps to its own permission; profiles carry permission modes,
 * environments, and transports, so they count as policy.
 */
export function workspacePermissionsMissing(
  principal: AuthPrincipal | null,
  projectId: string,
  before: KonductorConfig["agents"] | undefined,
  after: NonNullable<KonductorConfig["agents"]>,
  providerKeys: Record<string, string> | undefined,
): UserPermission[] {
  if (!principal || principal.user.role === "admin") return [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const needed: UserPermission[] = [];
  if (!same(before?.prompt_packs, after.prompt_packs)) needed.push("agents.remote.prompt_packs.edit");
  if (!same(before?.skill_profiles, after.skill_profiles)) needed.push("agents.remote.skill_packs.edit");
  if (!same(before?.provider_connections, after.provider_connections) || Object.keys(providerKeys ?? {}).length > 0) {
    needed.push("agents.remote.providers.edit");
  }
  if (!same(before?.profiles, after.profiles) || before?.default_profile !== after.default_profile) needed.push("agents.remote.policy.edit");
  return needed.filter((permission) => !principalHas(principal, projectId, permission));
}
