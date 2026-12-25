import {
  todoStatusAfterGit,
  type FeatureItem,
  type GitHubChecksState,
  type GitHubIssueLink,
  type KonductorConfig,
  type TodoGit,
  type TodoItem,
} from "@konductor/schema";
import {
  appendUpdate,
  findFeatureByIssue,
  listFeatureIssueLinks,
  listTodos,
  readConfig,
  readGitHubCache,
  readRegistry,
  readStatus,
  setFeatureIssueLink,
  setTodoGit,
  writeGitHubCache,
  writeConfig,
  writeStatus,
} from "@konductor/store";
import type { GitHubClient } from "./client.js";
import { checksForRef, findPullForBranch, getBranchSha, getIssue, type GitHubIssue, type GitHubPull } from "./ops.js";

/**
 * Applies what GitHub says to Konductor state. Webhooks (server) and the poller
 * (local) both land here, as does "Resync with GitHub". GitHub owns issue and PR
 * state; Konductor owns feature status and only *suggests* changes from issue
 * state (the dashboard derives the suggestion), with two exceptions the spec
 * makes: a reopened issue moves a done feature back to `needs_revision`, and
 * PR events set to-do status. Every change becomes an update-feed entry.
 */

const AGENT = "github";

async function feed(cwd: string, message: string, extra: { subject: "feature" | "todo"; feature_item_id?: string | null }): Promise<void> {
  await appendUpdate(cwd, { kind: "brief", subject: extra.subject, action: "edited", message, agent: AGENT, ...(extra.feature_item_id ? { feature_item_id: extra.feature_item_id } : {}) });
}

function findFeature(features: Array<{ items: FeatureItem[] }>, featureId: string): FeatureItem | null {
  for (const category of features) {
    const item = category.items.find((candidate) => candidate.id === featureId);
    if (item) return item;
  }
  return null;
}

/** Patch one feature in the status snapshot. Null when the snapshot or feature is gone. */
export async function patchFeature(cwd: string, featureId: string, patch: Partial<Pick<FeatureItem, "title" | "status">>): Promise<FeatureItem | null> {
  const status = await readStatus(cwd);
  if (!status?.features) return null;
  const current = findFeature(status.features, featureId);
  if (!current) return null;
  const features = status.features.map((category) => ({
    ...category,
    items: category.items.map((item) => item.id === featureId ? { ...item, ...patch } : item),
  }));
  await writeStatus(cwd, { ...status, features });
  return { ...current, ...patch };
}

export function issueLinkFrom(repo: string, issue: Pick<GitHubIssue, "number" | "node_id" | "html_url" | "title" | "state" | "state_reason">): GitHubIssueLink {
  return {
    repo,
    number: issue.number,
    node_id: issue.node_id,
    url: issue.html_url,
    title: issue.title,
    state: issue.state,
    state_reason: issue.state_reason ?? null,
    synced_at: new Date().toISOString(),
  };
}

export type IssueChange = { feature_id: string; changed: Array<"state" | "title">; reopened_done: boolean };

/**
 * Apply an issue's current state to its linked feature. Title edits on GitHub win
 * when they are the newer edit (both values go to the feed). A done feature whose
 * issue is reopened moves back to `needs_revision`.
 */
export async function applyIssue(cwd: string, repo: string, issue: GitHubIssue, action: string | null = null): Promise<IssueChange | null> {
  const linked = await findFeatureByIssue(cwd, repo, issue.number);
  if (!linked) return null;
  const previous = linked.link;
  const next = issueLinkFrom(repo, issue);
  // GitHub reports reopened issues as open with `state_reason: "reopened"`; keep that marker.
  if (action === "reopened") next.state_reason = "reopened";
  await setFeatureIssueLink(cwd, linked.feature_id, next);

  const changed: IssueChange["changed"] = [];
  if (previous.state !== next.state || previous.state_reason !== next.state_reason) changed.push("state");
  const status = await readStatus(cwd);
  const feature = status?.features ? findFeature(status.features, linked.feature_id) : null;
  let reopenedDone = false;
  if (feature) {
    if (issue.title && issue.title !== feature.title && (action === "edited" || previous.title !== issue.title)) {
      await patchFeature(cwd, feature.id, { title: issue.title });
      changed.push("title");
      await feed(cwd, `Feature title changed on GitHub: "${feature.title}" → "${issue.title}"`, { subject: "feature", feature_item_id: feature.id });
    }
    if (next.state === "open" && previous.state === "closed" && feature.status === "done") {
      await patchFeature(cwd, feature.id, { status: "needs_revision" });
      reopenedDone = true;
    }
  }
  if (changed.includes("state")) {
    const label = next.state === "open" ? (next.state_reason === "reopened" ? "reopened" : "opened") : next.state_reason === "not_planned" ? "closed as not planned" : "closed as completed";
    await feed(cwd, `Issue #${issue.number} ${label}${reopenedDone ? "; feature moved back to needs revision" : ""}`, { subject: "feature", feature_item_id: linked.feature_id });
  }
  return { feature_id: linked.feature_id, changed, reopened_done: reopenedDone };
}

async function todoForBranch(cwd: string, repo: string, branch: string): Promise<TodoItem | null> {
  return (await listTodos(cwd)).find((todo) => todo.git && todo.git.branch === branch && todo.git.repo.toLowerCase() === repo.toLowerCase()) ?? null;
}

const LABEL: Record<string, string> = {
  done: "done (verified)",
  awaiting_check: "merged, awaiting a manual check",
  needs_revision: "needs revision",
  todo: "in progress",
};

/** Write a to-do's new git state and the status it implies, with a feed entry when anything moved. */
async function writeTodoGit(cwd: string, todo: TodoItem, git: TodoGit, message: string | null): Promise<TodoItem> {
  const derived = todoStatusAfterGit(todo, git);
  const updated = await setTodoGit(cwd, todo.id, () => ({ git, ...(derived ? { status: derived } : {}) }));
  if (message || (derived && derived !== todo.status)) {
    await feed(cwd, message ?? `To-do "${todo.title}" is ${LABEL[derived!] ?? derived}`, { subject: "todo", feature_item_id: todo.feature_item_id ?? null });
  }
  return updated;
}

export function pullState(pull: Pick<GitHubPull, "state" | "merged_at"> & { merged?: boolean }): "open" | "merged" | "closed" {
  if (pull.merged || pull.merged_at) return "merged";
  return pull.state;
}

export async function applyPull(cwd: string, repo: string, pull: GitHubPull): Promise<TodoItem | null> {
  const todo = await todoForBranch(cwd, repo, pull.head.ref);
  if (!todo?.git) return null;
  const state = pullState(pull);
  const before = todo.git.pr;
  const git: TodoGit = { ...todo.git, pr: { number: pull.number, url: pull.html_url, state, draft: Boolean(pull.draft) } };
  if (before?.state === state && before.number === pull.number && before.draft === Boolean(pull.draft)) {
    await setTodoGit(cwd, todo.id, () => ({ git }));
    return todo;
  }
  const verb = state === "merged" ? "merged" : state === "closed" ? "closed without merging" : before ? (pull.draft ? "marked draft" : "ready for review") : "opened";
  return writeTodoGit(cwd, todo, git, `PR #${pull.number} for "${todo.title}" ${verb}`);
}

export async function applyChecks(cwd: string, repo: string, branch: string, checks: GitHubChecksState | null): Promise<TodoItem | null> {
  const todo = await todoForBranch(cwd, repo, branch);
  if (!todo?.git || todo.git.checks === checks) return null;
  const git: TodoGit = { ...todo.git, checks };
  const message = checks === "failing" ? `CI failing on "${todo.title}"` : checks === "passing" && todo.git.checks === "failing" ? `CI passing again on "${todo.title}"` : null;
  if (!message) {
    const derived = todoStatusAfterGit(todo, git);
    await setTodoGit(cwd, todo.id, () => ({ git, ...(derived ? { status: derived } : {}) }));
    return todo;
  }
  return writeTodoGit(cwd, todo, git, message);
}

export async function applyBranch(cwd: string, repo: string, branch: string, exists: boolean): Promise<TodoItem | null> {
  const todo = await todoForBranch(cwd, repo, branch);
  if (!todo?.git || todo.git.branch_exists === exists) return null;
  const git: TodoGit = { ...todo.git, branch_exists: exists };
  if (!exists && !todo.git.pr) {
    const updated = await setTodoGit(cwd, todo.id, () => ({ git, status: "todo" }));
    await feed(cwd, `Branch ${branch} for "${todo.title}" was deleted without a PR`, { subject: "todo", feature_item_id: todo.feature_item_id ?? null });
    return updated;
  }
  return setTodoGit(cwd, todo.id, () => ({ git }));
}

/** Parse `Key: value` trailers out of a commit message. */
export function parseTrailers(message: string): Record<string, string> {
  const trailers: Record<string, string> = {};
  for (const line of message.split("\n").reverse()) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9-]*):\s*(.+)$/);
    if (match) trailers[match[1]!] = match[2]!.trim();
    else if (line.trim() && Object.keys(trailers).length > 0) break;
  }
  return trailers;
}

/** A push: commits carrying `Konductor-Todo`/`Konductor-Session` trailers tie sessions to to-dos. */
export async function applyPush(cwd: string, repo: string, branch: string, commits: Array<{ message: string }>): Promise<number> {
  const todos = await listTodos(cwd);
  let matched = 0;
  for (const commit of commits) {
    const trailers = parseTrailers(commit.message);
    const todoId = trailers["Konductor-Todo"];
    const sessionId = trailers["Konductor-Session"];
    if (!todoId || !sessionId) continue;
    const todo = todos.find((candidate) => candidate.id === todoId);
    if (!todo?.git || todo.git.session_ids.includes(sessionId)) continue;
    todo.git = { ...todo.git, session_ids: [...todo.git.session_ids, sessionId] };
    await setTodoGit(cwd, todo.id, () => ({ git: todo.git }));
    matched += 1;
  }
  if (commits.length > 0) await applyBranch(cwd, repo, branch, true);
  return matched;
}

// ---- dispatch --------------------------------------------------------------------------

export type ProjectTarget = { project_id: string; cwd: string; config: KonductorConfig };

/** Registered projects whose primary repo is `repo`. */
export async function projectsForRepo(repo: string): Promise<ProjectTarget[]> {
  const registry = await readRegistry();
  const targets: ProjectTarget[] = [];
  for (const entry of registry.projects) {
    const config = await readConfig(entry.repo_path).catch(() => null);
    if (config?.github.repo && config.github.repo.toLowerCase() === repo.toLowerCase()) targets.push({ project_id: entry.id, cwd: entry.repo_path, config });
  }
  return targets;
}

type Payload = Record<string, any>;

/** Apply one webhook delivery to every project on its repo. Returns how many projects it touched. */
/**
 * `resolveChecks` rolls up every check run on the commit; it returns undefined when
 * no credential can read the repo, and the delivery's own conclusion is used.
 */
export async function dispatchEvent(event: string, payload: Payload, resolveChecks?: (target: ProjectTarget, repo: string, sha: string, branch: string) => Promise<GitHubChecksState | null | undefined>): Promise<number> {
  if (event === "installation" || event === "installation_repositories") return applyInstallation(payload);
  const repo: string | undefined = payload["repository"]?.full_name;
  if (!repo) return 0;
  const targets = await projectsForRepo(repo);
  for (const target of targets) {
    const { cwd } = target;
    switch (event) {
      case "issues":
        if (payload["issue"]) await applyIssue(cwd, repo, payload["issue"] as GitHubIssue, payload["action"] ?? null);
        break;
      case "pull_request":
        if (payload["pull_request"]) await applyPull(cwd, repo, payload["pull_request"] as GitHubPull);
        break;
      case "check_suite":
      case "check_run": {
        const unit = payload["check_suite"] ?? payload["check_run"]?.check_suite;
        const branch: string | undefined = unit?.head_branch;
        const sha: string | undefined = unit?.head_sha ?? payload["check_run"]?.head_sha;
        if (!branch) break;
        const fromPayload: GitHubChecksState = unit?.conclusion ? (["success", "neutral", "skipped"].includes(unit.conclusion) ? "passing" : "failing") : "pending";
        const rolled = resolveChecks && sha ? await resolveChecks(target, repo, sha, branch).catch(() => undefined) : undefined;
        const checks = rolled === undefined ? fromPayload : rolled;
        await applyChecks(cwd, repo, branch, checks);
        break;
      }
      case "create":
        if (payload["ref_type"] === "branch") await applyBranch(cwd, repo, payload["ref"], true);
        break;
      case "delete":
        if (payload["ref_type"] === "branch") await applyBranch(cwd, repo, payload["ref"], false);
        break;
      case "push": {
        const ref: string = payload["ref"] ?? "";
        if (!ref.startsWith("refs/heads/")) break;
        const branch = ref.slice("refs/heads/".length);
        if (payload["deleted"]) await applyBranch(cwd, repo, branch, false);
        else await applyPush(cwd, repo, branch, payload["commits"] ?? []);
        break;
      }
      default:
        break;
    }
  }
  return targets.length;
}

/**
 * The App was installed on (or removed from) repositories: projects on those repos
 * pick up or drop the installation id, so nobody has to reconnect them by hand.
 */
async function applyInstallation(payload: Payload): Promise<number> {
  const installationId: number | undefined = payload["installation"]?.id;
  if (!installationId) return 0;
  const removedAll = payload["action"] === "deleted" || payload["action"] === "suspend";
  const added: string[] = [...(payload["repositories"] ?? []), ...(payload["repositories_added"] ?? [])].map((repo: { full_name: string }) => repo.full_name);
  const removed: string[] = (payload["repositories_removed"] ?? []).map((repo: { full_name: string }) => repo.full_name);
  let touched = 0;
  const registry = await readRegistry();
  for (const entry of registry.projects) {
    const config = await readConfig(entry.repo_path).catch(() => null);
    const repo = config?.github.repo?.toLowerCase();
    if (!config || !repo) continue;
    let next = config.github.installation_id;
    if (removedAll && next === installationId) next = null;
    else if (removed.some((name) => name.toLowerCase() === repo) && next === installationId) next = null;
    else if (!removedAll && added.some((name) => name.toLowerCase() === repo)) next = installationId;
    if (next === config.github.installation_id) continue;
    await writeConfig(entry.repo_path, { ...config, github: { ...config.github, installation_id: next } });
    touched += 1;
  }
  return touched;
}

// ---- resync ----------------------------------------------------------------------------

export type ResyncResult = { issues: number; todos: number; errors: string[] };

/**
 * Re-read every linked issue and every to-do branch. Conditional requests (ETags in
 * the GitHub cache) keep polling cheap: unchanged issues cost no rate limit.
 */
export async function resyncProject(cwd: string, repo: string, client: GitHubClient): Promise<ResyncResult> {
  const result: ResyncResult = { issues: 0, todos: 0, errors: [] };
  for (const [, link] of await listFeatureIssueLinks(cwd)) {
    const key = `issue:${link.repo}#${link.number}`;
    try {
      const cached = await readGitHubCache<GitHubIssue>(cwd, key);
      const fetched = await getIssue(client, link.repo, link.number, cached?.etag ?? null);
      if (fetched.notModified) continue;
      await writeGitHubCache(cwd, key, fetched.issue, fetched.etag);
      if (fetched.issue) await applyIssue(cwd, link.repo, fetched.issue);
      result.issues += 1;
    } catch (error) {
      result.errors.push(`#${link.number}: ${(error as Error).message}`);
    }
  }
  for (const todo of await listTodos(cwd)) {
    if (!todo.git || todo.git.repo.toLowerCase() !== repo.toLowerCase()) continue;
    if (todo.git.pr?.state === "merged") continue;
    try {
      const pull = await findPullForBranch(client, repo, todo.git.branch);
      if (pull) {
        await applyPull(cwd, repo, pull);
        if (pullState(pull) === "open") await applyChecks(cwd, repo, todo.git.branch, await checksForRef(client, repo, pull.head.sha));
      } else {
        const sha = await getBranchSha(client, repo, todo.git.branch);
        await applyBranch(cwd, repo, todo.git.branch, sha !== null);
      }
      result.todos += 1;
    } catch (error) {
      result.errors.push(`${todo.git.branch}: ${(error as Error).message}`);
    }
  }
  return result;
}
