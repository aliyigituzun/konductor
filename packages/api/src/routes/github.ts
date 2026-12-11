import {
  ProjectGitHubSettingsSchema,
  parseIssueReference,
  type AuthPrincipal,
  type FeatureItem,
  type KonductorConfig,
  type StatusSnapshot,
} from "@konductor/schema";
import {
  appendUpdate,
  createGitHubAppSetupState,
  getFeatureIssueLink,
  listFeatureIssueLinks,
  listGitHubDeliveries,
  readConfig,
  readGitHubAppInfo,
  readGitHubApp,
  readGitHubUserToken,
  readGitHubPersonalToken,
  readInstanceSettings,
  readStatus,
  readTodo,
  removeGitHubApp,
  setFeatureIssueLink,
  setTodoGit,
  writeConfig,
  type GitHubDelivery,
} from "@konductor/store";
import {
  actingClient,
  createIssue,
  ensureTodoBranch,
  findRepoInstallation,
  getIssue,
  issueLinkFrom,
  listInstallations,
  listOpenIssues,
  readerClient,
  resyncAll,
  updateIssue,
  type ActingAs,
} from "@konductor/github";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { createFeatureItem } from "./features.js";
import { requireProject } from "./projects.js";

/**
 * GitHub routes: the instance's App, a project's repository connection, feature ↔
 * issue links, issue import, and to-do branches. Dashboard actions by members act
 * with the signed-in member's own GitHub token and need no approval; the App's bot
 * identity is the fallback when the member has not linked GitHub.
 */

async function projectConfig(projectId: string): Promise<{ repoPath: string; config: KonductorConfig }> {
  const entry = await requireProject(projectId);
  const config = await readConfig(entry.repo_path);
  if (!config) throw new ApiError("Project has no konductor.config.json.", { status: 400, code: "CONFIG_MISSING" });
  return { repoPath: entry.repo_path, config };
}

function requireRepo(config: KonductorConfig): string {
  if (!config.github.repo) throw new ApiError("Connect this project to a GitHub repository first.", { status: 400, code: "GITHUB_NOT_CONNECTED" });
  return config.github.repo;
}

async function actor(config: KonductorConfig, principal: AuthPrincipal | null): Promise<ActingAs & { fallback: boolean }> {
  const acting = await actingClient(config, principal?.user.id ?? null);
  if (!acting) {
    throw new ApiError("No GitHub credential can act on this repository. Link GitHub in your profile.", { status: 409, code: "GITHUB_CREDENTIAL_MISSING" });
  }
  return acting;
}

async function reader(config: KonductorConfig, principal: AuthPrincipal | null): Promise<ActingAs> {
  const read = (await readerClient(config)) ?? (await actingClient(config, principal?.user.id ?? null));
  if (!read) throw new ApiError("No GitHub credential can read this repository.", { status: 409, code: "GITHUB_CREDENTIAL_MISSING" });
  return read;
}

function wrapGitHub<T>(work: Promise<T>): Promise<T> {
  return work.catch((error: Error & { status?: number }) => {
    if (error instanceof ApiError) throw error;
    throw new ApiError(`GitHub: ${error.message}`, { status: error.status === 404 ? 404 : 502, code: "GITHUB_ERROR" });
  });
}

function findFeature(status: StatusSnapshot | null, featureId: string): { feature: FeatureItem; category: { id: string; title: string } } | null {
  for (const category of status?.features ?? []) {
    const feature = category.items.find((item) => item.id === featureId);
    if (feature) return { feature, category };
  }
  return null;
}

function featureUrl(projectId: string, featureId: string): string | null {
  const base = readInstanceSettings().public_url;
  return base ? `${base.replace(/\/+$/, "")}/project/${encodeURIComponent(projectId)}?tab=plan&view=features&feature=${encodeURIComponent(featureId)}` : null;
}

function issueLabels(config: KonductorConfig, status: StatusSnapshot | null, found: { feature: FeatureItem; category: { title: string } }): string[] | undefined {
  if (!config.github.label_mapping) return undefined;
  const phases = (status?.feature_phases ?? []).filter((phase) => found.feature.phase_ids?.includes(phase.id)).map((phase) => phase.title);
  return [found.category.title, ...phases].map((label) => label.slice(0, 50));
}

/** Open an issue for a feature and link it. Used by the route and by auto-create. */
export async function createIssueForFeature(projectId: string, featureId: string, principal: AuthPrincipal | null): Promise<void> {
  const { repoPath, config } = await projectConfig(projectId);
  const repo = requireRepo(config);
  if (await getFeatureIssueLink(repoPath, featureId)) throw new ApiError("This feature already has an issue.", { status: 409, code: "ISSUE_LINKED" });
  const status = await readStatus(repoPath);
  const found = findFeature(status, featureId);
  if (!found) throw new ApiError("Feature not found.", { status: 404, code: "FEATURE_NOT_FOUND" });
  const acting = await actor(config, principal);
  const link = featureUrl(projectId, featureId);
  const body = [found.feature.description?.trim() ?? "", link ? `Tracked in Konductor: ${link}` : ""].filter(Boolean).join("\n\n");
  const labels = issueLabels(config, status, found);
  const issue = await wrapGitHub(createIssue(acting.client, repo, { title: found.feature.title, body, ...(labels ? { labels } : {}) }));
  await setFeatureIssueLink(repoPath, featureId, issueLinkFrom(repo, issue));
  await appendUpdate(repoPath, { kind: "brief", subject: "feature", action: "edited", message: `Issue #${issue.number} opened for "${found.feature.title}"`, agent: "github", feature_item_id: featureId, source: "dashboard" });
}

/** Called after a feature is created from the dashboard. Never fails the create. */
export async function afterFeatureCreated(projectId: string, featureId: string, principal: AuthPrincipal | null): Promise<void> {
  try {
    const { config } = await projectConfig(projectId);
    if (config.github.repo && config.github.link_features && config.github.auto_create_issues) await createIssueForFeature(projectId, featureId, principal);
  } catch {
    // The feature exists; the issue can be created from the feature later.
  }
}

/**
 * A feature renamed in Konductor renames its issue (last edit wins; GitHub edits
 * come back through the sync). Best effort; both titles go to the feed.
 */
export async function afterFeatureRenamed(projectId: string, featureId: string, previous: string, title: string, principal: AuthPrincipal | null): Promise<void> {
  try {
    const { repoPath, config } = await projectConfig(projectId);
    const link = await getFeatureIssueLink(repoPath, featureId);
    if (!link || previous === title) return;
    const acting = await actingClient(config, principal?.user.id ?? null);
    if (!acting) return;
    const issue = await updateIssue(acting.client, link.repo, link.number, { title });
    await setFeatureIssueLink(repoPath, featureId, issueLinkFrom(link.repo, issue));
    await appendUpdate(repoPath, { kind: "brief", subject: "feature", action: "edited", message: `Issue #${link.number} renamed: "${previous}" → "${title}"`, agent: "github", feature_item_id: featureId, source: "dashboard" });
  } catch {
    // Titles converge on the next resync.
  }
}

function deliverySummary(delivery: GitHubDelivery) {
  return { id: delivery.id, event: delivery.event, received_at: new Date(delivery.received_at).toISOString(), processed: delivery.processed_at !== null, error: delivery.error };
}

export function registerGitHubRoutes(router: Router): void {
  // ---- instance: the App ---------------------------------------------------------------

  router.get("/api/github", async () => {
    const app = await readGitHubAppInfo();
    const settings = readInstanceSettings();
    let installations: Array<{ id: number; account: string | null }> = [];
    if (app) {
      const full = await readGitHubApp();
      installations = full ? (await listInstallations(full).catch(() => [])).map((item) => ({ id: item.id, account: item.account?.login ?? null })) : [];
    }
    return json({
      mode: settings.mode,
      public_url: settings.public_url,
      app,
      install_url: app ? `${app.html_url.replace(/\/+$/, "")}/installations/new` : null,
      installations,
      deliveries: (await listGitHubDeliveries(20)).map(deliverySummary),
    });
  });

  /** Start registering this instance's App. Returns the page that posts the manifest to GitHub. */
  router.post("/api/github/app", async ({ request }) => {
    const settings = readInstanceSettings();
    if (settings.mode !== "server" || !settings.public_url) {
      throw new ApiError("Register a GitHub App on a server instance with a public URL. Local instances use your gh login.", { status: 409, code: "PUBLIC_URL_REQUIRED" });
    }
    const body = await readJsonBody<{ owner?: unknown }>(request).catch(() => ({} as { owner?: unknown }));
    const owner = typeof body.owner === "string" && body.owner.trim() ? body.owner.trim() : null;
    const state = await createGitHubAppSetupState(owner);
    return json({ url: `${settings.public_url.replace(/\/+$/, "")}/github/app/new?state=${state}` });
  });

  router.delete("/api/github/app", async () => {
    await removeGitHubApp();
    return json({ ok: true });
  });

  // ---- project: repository connection ----------------------------------------------------

  router.get("/api/project/:id/github", async ({ params, principal }) => {
    const { repoPath, config } = await projectConfig(params["id"]!);
    const app = await readGitHubAppInfo();
    const userId = principal?.user.id ?? null;
    const linked = userId ? Boolean((await readGitHubUserToken(userId)) ?? (app ? null : await readGitHubPersonalToken(userId))) : false;
    const readable = config.github.repo ? Boolean(await readerClient(config)) : false;
    return json({
      settings: config.github,
      app,
      credential: app ? (config.github.installation_id ? "installation" : "not_installed") : readable ? "local" : "none",
      member_linked: linked,
      linked_issues: (await listFeatureIssueLinks(repoPath)).size,
    });
  });

  router.put("/api/project/:id/github", async ({ params, request }) => {
    const { repoPath, config } = await projectConfig(params["id"]!);
    const body = await readJsonBody<Record<string, unknown>>(request);
    const parsed = ProjectGitHubSettingsSchema.safeParse({ ...config.github, ...body, installation_id: config.github.installation_id });
    if (!parsed.success) throw new ApiError(parsed.error.issues[0]?.message ?? "Invalid GitHub settings.", { status: 400, code: "INVALID_GITHUB_SETTINGS" });
    const next = parsed.data;
    const app = await readGitHubApp();
    if (next.repo && app) {
      next.installation_id = await findRepoInstallation(app, next.repo).catch(() => null);
    } else if (!next.repo) {
      next.installation_id = null;
    }
    await writeConfig(repoPath, { ...config, github: next });
    const installUrl = app && next.repo && !next.installation_id ? `${app.html_url.replace(/\/+$/, "")}/installations/new` : null;
    return json({ settings: next, install_url: installUrl });
  });

  router.delete("/api/project/:id/github", async ({ params }) => {
    const { repoPath, config } = await projectConfig(params["id"]!);
    await writeConfig(repoPath, { ...config, github: ProjectGitHubSettingsSchema.parse({}) });
    return json({ ok: true });
  });

  router.post("/api/project/:id/github/resync", async ({ params }) => {
    await projectConfig(params["id"]!);
    const [result] = await resyncAll({ project_id: params["id"]! });
    return json(result ?? { issues: 0, todos: 0, errors: ["This project is not connected to GitHub."] });
  });

  // ---- issues ------------------------------------------------------------------------------

  /** Open issues not yet linked to a feature, for import. */
  router.get("/api/project/:id/github/issues", async ({ params, principal }) => {
    const { repoPath, config } = await projectConfig(params["id"]!);
    const repo = requireRepo(config);
    const read = await reader(config, principal);
    const linked = new Set([...(await listFeatureIssueLinks(repoPath)).values()].filter((link) => link.repo.toLowerCase() === repo.toLowerCase()).map((link) => link.number));
    const issues = await wrapGitHub(listOpenIssues(read.client, repo));
    return json({
      issues: issues.filter((issue) => !linked.has(issue.number)).map((issue) => ({
        number: issue.number, title: issue.title, url: issue.html_url,
        labels: (issue.labels ?? []).map((label) => typeof label === "string" ? label : label.name),
      })),
    });
  });

  /** Import open issues as features in one category (and optionally phases). */
  router.post("/api/project/:id/github/import", async ({ params, request, principal }) => {
    const projectId = params["id"]!;
    const { repoPath, config } = await projectConfig(projectId);
    const repo = requireRepo(config);
    const body = await readJsonBody<{ numbers?: unknown; category_id?: unknown; phase_ids?: unknown }>(request);
    const numbers = Array.isArray(body.numbers) ? body.numbers.filter((value): value is number => Number.isInteger(value) && value > 0).slice(0, 100) : [];
    if (numbers.length === 0) throw new ApiError("Choose the issues to import.", { status: 400, code: "ISSUES_REQUIRED" });
    if (typeof body.category_id !== "string") throw new ApiError("Choose a category.", { status: 400, code: "CATEGORY_REQUIRED" });
    const phaseIds = Array.isArray(body.phase_ids) ? body.phase_ids.filter((value): value is string => typeof value === "string") : [];
    const read = await reader(config, principal);
    const imported: Array<{ number: number; feature_item_id: string }> = [];
    for (const number of numbers) {
      const { issue } = await wrapGitHub(getIssue(read.client, repo, number));
      if (!issue || issue.pull_request) continue;
      const created = await createFeatureItem(repoPath, {
        title: issue.title, description: issue.body?.slice(0, 4000) ?? "", category_id: body.category_id, phase_ids: phaseIds, status: "todo",
      }, { agent: "github" });
      await setFeatureIssueLink(repoPath, created.feature_item_id, issueLinkFrom(repo, issue));
      imported.push({ number, feature_item_id: created.feature_item_id });
    }
    return json({ imported });
  });

  /** Link a feature to an issue: `{ create: true }`, or `{ reference: "#12" | URL }`. */
  router.post("/api/project/:id/features/:featureId/issue", async ({ params, request, principal }) => {
    const projectId = params["id"]!;
    const featureId = params["featureId"]!;
    const { repoPath, config } = await projectConfig(projectId);
    const repo = requireRepo(config);
    const body = await readJsonBody<{ create?: unknown; reference?: unknown }>(request);
    if (body.create === true) {
      await createIssueForFeature(projectId, featureId, principal);
      return json({ issue: await getFeatureIssueLink(repoPath, featureId) }, 201);
    }
    const ref = typeof body.reference === "string" ? parseIssueReference(body.reference, repo) : null;
    if (!ref) throw new ApiError("Give an issue number (#123) or URL.", { status: 400, code: "ISSUE_REFERENCE_INVALID" });
    if (ref.repo.toLowerCase() !== repo.toLowerCase()) throw new ApiError(`Features link to issues in ${repo} only.`, { status: 400, code: "ISSUE_REPO_MISMATCH" });
    if (!findFeature(await readStatus(repoPath), featureId)) throw new ApiError("Feature not found.", { status: 404, code: "FEATURE_NOT_FOUND" });
    const taken = [...(await listFeatureIssueLinks(repoPath)).entries()].find(([id, link]) => id !== featureId && link.repo.toLowerCase() === repo.toLowerCase() && link.number === ref.number);
    if (taken) throw new ApiError(`#${ref.number} is already linked to another feature.`, { status: 409, code: "ISSUE_LINKED" });
    const read = await reader(config, principal);
    const { issue } = await wrapGitHub(getIssue(read.client, repo, ref.number));
    if (!issue || issue.pull_request) throw new ApiError(`#${ref.number} is not an issue.`, { status: 400, code: "ISSUE_REFERENCE_INVALID" });
    const link = issueLinkFrom(repo, issue);
    await setFeatureIssueLink(repoPath, featureId, link);
    await appendUpdate(repoPath, { kind: "brief", subject: "feature", action: "edited", message: `Linked to issue #${issue.number}`, agent: "dashboard", feature_item_id: featureId, source: "dashboard" });
    return json({ issue: link });
  });

  router.delete("/api/project/:id/features/:featureId/issue", async ({ params }) => {
    const { repoPath } = await projectConfig(params["id"]!);
    await setFeatureIssueLink(repoPath, params["featureId"]!, null);
    return json({ ok: true });
  });

  /** Close or reopen the linked issue, as the signed-in member. */
  router.post("/api/project/:id/features/:featureId/issue/state", async ({ params, request, principal }) => {
    const featureId = params["featureId"]!;
    const { repoPath, config } = await projectConfig(params["id"]!);
    const link = await getFeatureIssueLink(repoPath, featureId);
    if (!link) throw new ApiError("This feature has no linked issue.", { status: 404, code: "ISSUE_NOT_LINKED" });
    const body = await readJsonBody<{ state?: unknown; state_reason?: unknown }>(request);
    if (body.state !== "open" && body.state !== "closed") throw new ApiError("state is open or closed.", { status: 400, code: "INVALID_STATE" });
    const reason = body.state === "closed" ? (body.state_reason === "not_planned" ? "not_planned" : "completed") : "reopened";
    const acting = await actor(config, principal);
    const issue = await wrapGitHub(updateIssue(acting.client, link.repo, link.number, { state: body.state, state_reason: reason }));
    const next = issueLinkFrom(link.repo, issue);
    await setFeatureIssueLink(repoPath, featureId, next);
    await appendUpdate(repoPath, {
      kind: "brief", subject: "feature", action: "edited", agent: "dashboard", feature_item_id: featureId, source: "dashboard",
      message: `Issue #${link.number} ${body.state === "open" ? "reopened" : reason === "not_planned" ? "closed as not planned" : "closed as completed"}${acting.fallback ? ` by ${acting.login}` : ""}`,
    });
    return json({ issue: next });
  });

  // ---- to-do branches ----------------------------------------------------------------------

  router.post("/api/project/:id/todos/:todoId/branch", async ({ params, principal }) => {
    const { config } = await projectConfig(params["id"]!);
    requireRepo(config);
    const git = await ensureTodoBranch(params["id"]!, params["todoId"]!, { requester_user_id: principal?.user.id ?? null }).catch((error: Error) => {
      throw new ApiError(error.message, { status: /not found/.test(error.message) ? 404 : 502, code: "BRANCH_FAILED" });
    });
    return json({ git });
  });

  /** Per-to-do options: `closes_issue` turns `Refs #N` into `Closes #N` in its PR. */
  router.put("/api/project/:id/todos/:todoId/git", async ({ params, request }) => {
    const { repoPath } = await projectConfig(params["id"]!);
    const todo = await readTodo(repoPath, params["todoId"]!);
    if (!todo) throw new ApiError("To-do not found.", { status: 404, code: "TODO_NOT_FOUND" });
    if (!todo.git) throw new ApiError("This to-do has no branch yet.", { status: 400, code: "BRANCH_REQUIRED" });
    const body = await readJsonBody<{ closes_issue?: unknown }>(request);
    const updated = await setTodoGit(repoPath, todo.id, (current) => ({ git: { ...current.git!, ...(typeof body.closes_issue === "boolean" ? { closes_issue: body.closes_issue } : {}) } }));
    return json({ git: updated.git });
  });
}
