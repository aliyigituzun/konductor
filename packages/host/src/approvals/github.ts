import type { ApprovalRequest, AuthUser, KonductorConfig, Session, TodoGit, TodoItem } from "@konductor/schema";
import { commitTrailers, issueReference, noReplyEmail } from "@konductor/schema";
import {
  appendUpdate,
  getAuthUser,
  getFeatureIssueLink,
  getProject,
  readConfig,
  readInstanceSettings,
  readTodo,
  setTodoGit,
} from "@konductor/store";
import {
  actingClient,
  commentOnIssue,
  createBranch,
  createCommitOnBranch,
  createPull,
  getBranchSha,
  requiresSignedCommits,
  updateIssue,
  type ActingAs,
} from "@konductor/github";
import { TOKEN_CREDENTIAL_ARGS, type EnvironmentHandle } from "@konductor/environments";
import { HostApiError } from "../errors.js";

/**
 * The GitHub side of boundary actions. Agents never hold GitHub credentials: the
 * host pushes and opens PRs after approval, as the member who requested the work
 * (their App user token), and falls back to the App's bot identity when that
 * member has not linked GitHub or the repository requires signed commits. Every
 * agent commit is stamped with the requester as author and the Konductor trailers
 * before it leaves the environment.
 */

export type ProjectGitHub = { config: KonductorConfig; repo: string; repo_path: string };

export async function projectGitHub(projectId: string): Promise<ProjectGitHub | null> {
  const entry = await getProject(projectId);
  if (!entry) return null;
  const config = await readConfig(entry.repo_path).catch(() => null);
  if (!config?.github.repo) return null;
  return { config, repo: config.github.repo, repo_path: entry.repo_path };
}

/** The person a session's GitHub actions are attributed to. */
export function requesterOf(approval: Pick<ApprovalRequest, "on_behalf_of_user_id" | "requested_by">, session: Session): string | null {
  return approval.on_behalf_of_user_id ?? approval.requested_by.user_id ?? session.owner_user_id;
}

/** The single to-do a session works on, when it has exactly one with a branch. */
async function sessionTodo(repoPath: string, session: Session, explicit?: unknown): Promise<TodoItem | null> {
  const id = typeof explicit === "string" && explicit ? explicit : session.todo_ids.length === 1 ? session.todo_ids[0]! : null;
  return id ? readTodo(repoPath, id) : null;
}

function shellSafe(value: string): string {
  return value.replace(/['"`$\\\n\r]/g, "").trim();
}

async function run(handle: EnvironmentHandle, argv: string[], env?: Record<string, string>): Promise<{ ok: boolean; out: string; err: string }> {
  const result = await handle.exec(argv, env ? { env } : {});
  return { ok: result.code === 0, out: result.stdout.trim(), err: result.stderr.trim() };
}

export type StampResult = { stamped: number; detail: string | null };

/**
 * Make every commit not yet on `origin` carry the requester as author and the
 * Konductor trailers. Rewrites only a linear range and only when needed, and
 * checks the tree is unchanged afterwards; on any trouble it leaves the commits
 * as they were and says why.
 */
export async function stampCommits(
  handle: EnvironmentHandle,
  input: { author: { name: string; email: string } | null; trailers: string[] },
): Promise<StampResult> {
  const range = await run(handle, ["git", "rev-list", "--reverse", "HEAD", "--not", "--remotes=origin"]);
  if (!range.ok) return { stamped: 0, detail: "Could not list unpushed commits." };
  const commits = range.out.split("\n").filter(Boolean);
  if (commits.length === 0) return { stamped: 0, detail: null };
  const merges = await run(handle, ["git", "rev-list", "--merges", "HEAD", "--not", "--remotes=origin"]);
  if (merges.out) return { stamped: 0, detail: "Unpushed merge commits were left unstamped." };

  let needed = false;
  for (const sha of commits) {
    const show = await run(handle, ["git", "log", "-1", "--format=%ae%x00%B", sha]);
    const [email, body = ""] = show.out.split("\u0000");
    if ((input.author && email !== input.author.email) || input.trailers.some((trailer) => !body.includes(trailer))) {
      needed = true;
      break;
    }
  }
  if (!needed) return { stamped: 0, detail: null };

  const parent = await run(handle, ["git", "rev-parse", `${commits[0]}^`]);
  if (!parent.ok) return { stamped: 0, detail: "The first commit has no parent; left unstamped." };
  const treeBefore = await run(handle, ["git", "rev-parse", "HEAD^{tree}"]);
  const author = input.author ? ` --author='${shellSafe(input.author.name)} <${shellSafe(input.author.email)}>'` : "";
  const trailers = input.trailers.map((trailer) => ` --trailer '${shellSafe(trailer)}'`).join("");
  const exec = `git -c trailer.ifExists=addIfDifferent commit --amend --no-edit --no-verify --allow-empty${author}${trailers}`;
  const rebase = await run(handle, [
    "git", "-c", "user.name=Konductor", "-c", "user.email=konductor@localhost", "-c", "core.hooksPath=/dev/null",
    "rebase", "-q", "--no-autosquash", "--exec", exec, parent.out,
  ]);
  if (!rebase.ok) {
    await run(handle, ["git", "rebase", "--abort"]);
    return { stamped: 0, detail: `Commits were left unstamped: ${rebase.err.split("\n").at(-1) ?? "rebase failed"}` };
  }
  const treeAfter = await run(handle, ["git", "rev-parse", "HEAD^{tree}"]);
  if (treeAfter.out !== treeBefore.out) {
    await run(handle, ["git", "reset", "-q", "--hard", "ORIG_HEAD"]);
    return { stamped: 0, detail: "Stamping changed the tree; the original commits were kept." };
  }
  return { stamped: commits.length, detail: null };
}

type Requester = { user: AuthUser | null; acting: (ActingAs & { fallback: boolean }) | null };

async function requester(gh: ProjectGitHub, userId: string | null): Promise<Requester> {
  const user = userId ? await getAuthUser(userId) : null;
  return { user, acting: await actingClient(gh.config, userId) };
}

function authorFor(user: AuthUser | null): { name: string; email: string } | null {
  if (!user?.github) return null;
  return { name: user.github.name ?? user.github.login, email: noReplyEmail({ id: user.github.id, login: user.github.login }) };
}

export type GitHubPushResult = { ok: boolean; detail: string; acted_as: string | null; fallback: boolean };

/**
 * Push a session's branch for the requester. The caller has already checked the
 * approved commit and the branch lease.
 */
export async function pushAsRequester(
  gh: ProjectGitHub,
  handle: EnvironmentHandle,
  session: Session,
  input: { branch: string; requester_user_id: string | null; todo_id?: unknown },
): Promise<GitHubPushResult> {
  const { user, acting } = await requester(gh, input.requester_user_id);
  const todo = await sessionTodo(gh.repo_path, session, input.todo_id);
  const trailers = commitTrailers({ session_id: session.id, todo_id: todo?.id ?? null, requested_by_login: user?.github?.login ?? null });
  const stamp = await stampCommits(handle, { author: authorFor(user), trailers });
  const note = stamp.detail ? ` ${stamp.detail}` : "";
  const actedAs = acting?.kind === "installation" ? acting.login : acting?.login ?? null;

  if (acting?.fallback && acting.kind === "installation") {
    const base = todo?.git?.base ?? gh.config.default_branch;
    if (await requiresSignedCommits(acting.client, gh.repo, base).catch(() => false)) {
      const signed = await pushAsSignedBotCommit(gh, handle, { branch: input.branch, base, acting, user, trailers });
      if (signed.ok) await recordPush(gh, todo, session, input.branch);
      return { ...signed, detail: signed.detail + note, acted_as: actedAs, fallback: true };
    }
  }

  const result = await handle.syncBack({ branch: input.branch, token: acting?.token ?? null });
  if (result.pushed) await recordPush(gh, todo, session, input.branch);
  const who = acting?.fallback ? ` as ${actedAs} (requester has no linked GitHub account)` : actedAs ? ` as ${actedAs}` : "";
  return { ok: result.pushed, detail: `${result.detail.replace(/\.$/, "")}${who}.${note}`, acted_as: actedAs, fallback: Boolean(acting?.fallback) };
}

async function recordPush(gh: ProjectGitHub, todo: TodoItem | null, session: Session, branch: string): Promise<void> {
  if (!todo?.git || todo.git.branch !== branch) return;
  const git: TodoGit = { ...todo.git, branch_exists: true, session_ids: todo.git.session_ids.includes(session.id) ? todo.git.session_ids : [...todo.git.session_ids, session.id] };
  await setTodoGit(gh.repo_path, todo.id, () => ({ git }));
}

/**
 * Repos that require signed commits: Konductor cannot sign as the requester, so it
 * recreates the branch's new changes as one commit through GraphQL
 * `createCommitOnBranch` (GitHub signs it as the App) and names the requester in
 * Requested-by and Co-authored-by trailers. The local branch is then moved onto
 * that commit without touching the working tree.
 */
async function pushAsSignedBotCommit(
  gh: ProjectGitHub,
  handle: EnvironmentHandle,
  input: { branch: string; base: string; acting: ActingAs; user: AuthUser | null; trailers: string[] },
): Promise<{ ok: boolean; detail: string }> {
  // The token reaches git only through this command's env, never argv or config.
  const fetchArgs = ["git", ...TOKEN_CREDENTIAL_ARGS];
  const tokenEnv = { KONDUCTOR_GIT_TOKEN: input.acting.token, GIT_TERMINAL_PROMPT: "0" };
  let remoteSha = await getBranchSha(input.acting.client, gh.repo, input.branch);
  if (!remoteSha) {
    const mergeBase = await run(handle, ["git", "merge-base", "HEAD", `origin/${input.base}`]);
    if (!mergeBase.ok) return { ok: false, detail: `Could not find where ${input.branch} branched from ${input.base}.` };
    await createBranch(input.acting.client, gh.repo, input.branch, mergeBase.out);
    remoteSha = mergeBase.out;
  } else {
    const fetched = await run(handle, [...fetchArgs, "fetch", "-q", "origin", input.branch], tokenEnv);
    if (!fetched.ok) return { ok: false, detail: `Could not fetch ${input.branch}: ${fetched.err}` };
  }
  const diff = await run(handle, ["git", "diff", "--name-status", "--no-renames", remoteSha, "HEAD"]);
  if (!diff.ok) return { ok: false, detail: `Could not diff against ${input.branch}: ${diff.err}` };
  const additions: Array<{ path: string; contents_base64: string }> = [];
  const deletions: string[] = [];
  for (const line of diff.out.split("\n").filter(Boolean)) {
    const [status, path] = line.split("\t");
    if (!status || !path) continue;
    if (status === "D") deletions.push(path);
    else {
      const blob = await run(handle, ["sh", "-c", 'git show "HEAD:$1" | base64 | tr -d "\\n"', "sh", path]);
      if (!blob.ok) return { ok: false, detail: `Could not read ${path}.` };
      additions.push({ path, contents_base64: blob.out });
    }
  }
  if (additions.length === 0 && deletions.length === 0) return { ok: true, detail: `${input.branch} is already up to date.` };
  const subjects = await run(handle, ["git", "log", "--format=%s", `${remoteSha}..HEAD`]);
  const headline = subjects.out.split("\n").at(-1) || `Update ${input.branch}`;
  const coAuthor = input.user?.github ? [`Co-authored-by: ${input.user.github.name ?? input.user.github.login} <${noReplyEmail(input.user.github)}>`] : [];
  const commit = await createCommitOnBranch(input.acting.client, {
    repo: gh.repo,
    branch: input.branch,
    expected_head_oid: remoteSha,
    headline,
    body: [subjects.out, "", ...input.trailers, ...coAuthor].join("\n"),
    additions,
    deletions,
  });
  await run(handle, [...fetchArgs, "fetch", "-q", "origin", input.branch], tokenEnv);
  await run(handle, ["git", "reset", "-q", "--soft", commit.oid]);
  return { ok: true, detail: `Pushed ${input.branch} as one signed commit ${commit.oid.slice(0, 7)} (the repository requires signed commits)` };
}

function sessionUrl(session: Session): string | null {
  const base = readInstanceSettings().public_url;
  return base ? `${base.replace(/\/+$/, "")}/?session=${encodeURIComponent(session.id)}` : null;
}

/** PR body: the agent's text, then the to-do, requester, session, and issue reference. */
export function pullBody(input: { body: string; todo: TodoItem | null; requester: AuthUser | null; session: Session; session_url: string | null; preview_url?: string | null }): string {
  const lines = [input.body.trim()];
  if (input.todo?.description?.trim() && !input.body.includes(input.todo.description.trim())) lines.push("", input.todo.description.trim());
  const meta: string[] = [];
  const who = input.requester?.github ? `@${input.requester.github.login}` : input.requester?.display_name ?? null;
  if (who) meta.push(`Requested by ${who} via Konductor`);
  meta.push(input.session_url ? `Session: ${input.session_url}` : `Session: ${input.session.id}`);
  if (input.preview_url) meta.push(`Preview: ${input.preview_url}`);
  const ref = input.todo?.git ? issueReference(input.todo.git) : null;
  if (ref) meta.push(ref);
  return [...lines.filter((line, index) => index > 0 || line), "", "---", ...meta].join("\n").trim();
}

export async function openPullAsRequester(
  gh: ProjectGitHub,
  session: Session,
  input: { branch: string; base: string; title: string; body: string; requester_user_id: string | null; todo_id?: unknown },
): Promise<{ ok: boolean; detail: string }> {
  const { user, acting } = await requester(gh, input.requester_user_id);
  if (!acting) return { ok: false, detail: "Pushed, but no GitHub credential can open the pull request; link GitHub in your profile." };
  const todo = await sessionTodo(gh.repo_path, session, input.todo_id);
  const title = todo?.title && (!input.title || input.title === session.title) ? todo.title : input.title;
  const pull = await createPull(acting.client, gh.repo, {
    title,
    head: input.branch,
    base: todo?.git?.base ?? input.base,
    body: pullBody({ body: input.body, todo, requester: user, session, session_url: sessionUrl(session) }),
  });
  if (todo?.git && todo.git.branch === input.branch) {
    await setTodoGit(gh.repo_path, todo.id, (current) => ({ git: { ...current.git!, pr: { number: pull.number, url: pull.html_url, state: "open", draft: Boolean(pull.draft) } } }));
    await appendUpdate(gh.repo_path, { kind: "brief", subject: "todo", action: "edited", message: `PR #${pull.number} opened for "${todo.title}"`, agent: "github", feature_item_id: todo.feature_item_id ?? null });
  }
  const as = acting.fallback ? ` as ${acting.login} for ${user?.display_name ?? "the requester"}` : acting.login ? ` as ${acting.login}` : "";
  return { ok: true, detail: `Opened ${pull.html_url}${as}.` };
}

// ---- issue writes (external.write) -------------------------------------------------------

/** Binds an issue write to the to-do's linked issue, so the approver sees exactly what runs. */
export async function boundIssueWrite(session: Session, payload: Record<string, unknown>): Promise<{ target: string; payload: Record<string, unknown>; summary: string }> {
  const gh = await projectGitHub(session.project_id);
  if (!gh) throw new HostApiError("This project is not connected to a GitHub repository.", { status: 400, code: "GITHUB_NOT_CONNECTED" });
  const todo = await sessionTodo(gh.repo_path, session, payload["todo_id"]);
  const featureIssue = todo?.feature_item_id ? await getFeatureIssueLink(gh.repo_path, todo.feature_item_id) : null;
  const number = todo?.git?.linked_issue_number ?? featureIssue?.number ?? null;
  if (!number) throw new HostApiError("The session's to-do has no linked GitHub issue.", { status: 400, code: "ISSUE_REQUIRED" });
  if (payload["kind"] === "issue.comment") {
    const body = String(payload["body"] ?? "").trim().slice(0, 10_000);
    if (!body) throw new HostApiError("A comment needs a body.", { status: 400, code: "BODY_REQUIRED" });
    return { target: `github:issue.comment:${gh.repo}#${number}`, payload: { kind: "issue.comment", repo: gh.repo, number, body }, summary: `Comment on ${gh.repo}#${number}` };
  }
  const state = payload["state"] === "closed" || payload["state"] === "open" ? payload["state"] : undefined;
  const reason = payload["state_reason"] === "not_planned" ? "not_planned" : state === "closed" ? "completed" : undefined;
  const title = typeof payload["title"] === "string" && payload["title"].trim() ? payload["title"].trim().slice(0, 256) : undefined;
  if (!state && !title) throw new HostApiError("Say what to change: state or title.", { status: 400, code: "CHANGE_REQUIRED" });
  const verb = state === "closed" ? `Close ${gh.repo}#${number}${reason === "not_planned" ? " as not planned" : ""}` : state === "open" ? `Reopen ${gh.repo}#${number}` : `Retitle ${gh.repo}#${number}`;
  return {
    target: `github:issue.update:${gh.repo}#${number}`,
    payload: { kind: "issue.update", repo: gh.repo, number, ...(state ? { state } : {}), ...(reason ? { state_reason: reason } : {}), ...(title ? { title } : {}) },
    summary: verb,
  };
}

export async function executeIssueWrite(approval: ApprovalRequest, session: Session): Promise<{ ok: boolean; detail: string }> {
  const gh = await projectGitHub(session.project_id);
  if (!gh) return { ok: false, detail: "The project is no longer connected to GitHub." };
  const { acting } = await requester(gh, requesterOf(approval, session));
  if (!acting) return { ok: false, detail: "No GitHub credential can write to this repository." };
  const repo = String(approval.payload["repo"]);
  const number = Number(approval.payload["number"]);
  if (approval.payload["kind"] === "issue.comment") {
    const comment = await commentOnIssue(acting.client, repo, number, String(approval.payload["body"]));
    return { ok: true, detail: `Commented: ${comment.html_url}` };
  }
  const patch: Parameters<typeof updateIssue>[3] = {};
  if (approval.payload["state"] === "open" || approval.payload["state"] === "closed") patch.state = approval.payload["state"];
  if (approval.payload["state_reason"] === "completed" || approval.payload["state_reason"] === "not_planned") patch.state_reason = approval.payload["state_reason"];
  if (typeof approval.payload["title"] === "string") patch.title = approval.payload["title"];
  const issue = await updateIssue(acting.client, repo, number, patch);
  return { ok: true, detail: `Updated ${issue.html_url}.` };
}

export { ensureTodoBranch } from "@konductor/github";
