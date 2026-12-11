import type { ApprovalRequest, Session } from "@konductor/schema";
import {
  acquireBranchLease,
  ensureSessionToken,
  getProject,
  getSession,
  readProviderSecret,
} from "@konductor/store";
import { LocalBackend, findTool, toolAuthorization } from "@konductor/mcp";
import type { EnvironmentManager } from "../sessions/environments.js";
import type { LaunchRunRequest } from "../sessions/launch-plan.js";
import type { SessionSupervisor } from "../sessions/supervisor.js";
import type { ApprovalService } from "./service.js";
import { executeIssueWrite, openPullAsRequester, projectGitHub, pushAsRequester, requesterOf } from "./github.js";

/**
 * What runs once a deferred request is approved. Boundary actions run here, on the
 * host, with exactly the approved payload; the agent never runs them itself.
 */

export type ExecutorDeps = {
  environments: EnvironmentManager;
  /** Start a preview instance for a branch (customer review publishing). */
  startPreview: (projectId: string, branch: string) => Promise<{ id: string; port: number | null }>;
  /** The session checkout's HEAD commit. */
  headCommit: (session: Session) => Promise<string>;
};

export type ExecutionResult = { ok: boolean; detail: string; superseded_by?: ApprovalRequest; session_id?: string };

type Context = ExecutorDeps & { supervisor: SessionSupervisor; service: ApprovalService };

async function sessionCheckout(session: Session, environments: EnvironmentManager) {
  if (!session.environment_id) throw new Error("The session has no environment.");
  const entry = await getProject(session.project_id);
  if (!entry) throw new Error(`Project ${session.project_id} is not registered.`);
  return environments.attach(session.environment_id, entry.repo_path);
}

/** `git rev-parse HEAD` inside the session's environment. */
export async function readHeadCommit(session: Session, environments: EnvironmentManager): Promise<string> {
  const { handle } = await sessionCheckout(session, environments);
  const result = await handle.exec(["git", "rev-parse", "HEAD"]);
  const commit = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{7,64}$/.test(commit)) throw new Error(`git rev-parse failed: ${result.stderr.trim()}`);
  return commit;
}

/** `https://github.com/owner/repo(.git)` or `git@github.com:owner/repo.git` → owner/repo. */
export function githubRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const match = remoteUrl.trim().match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? { owner: match[1]!, repo: match[2]! } : null;
}

async function githubToken(projectId: string): Promise<string | null> {
  for (const scope of [`integration-project-${projectId}`, "integration-project_space-personal", "integration-host-local"]) {
    const token = await readProviderSecret(scope, "github");
    if (token) return token;
  }
  return null;
}

async function verifyCommit(approval: ApprovalRequest, session: Session, ctx: Context): Promise<ExecutionResult | null> {
  const commit = await ctx.headCommit(session);
  if (commit === approval.payload["commit"]) return null;
  const replacement = await ctx.service.supersede(approval, {
    token_id: approval.requested_by.token_id ?? "",
    label: approval.requested_by.label ?? "agent",
    session_id: session.id,
    on_behalf_of_user_id: session.owner_user_id,
    project_id: session.project_id,
  });
  return { ok: false, detail: `The branch moved to ${commit.slice(0, 7)}; superseded by ${replacement.id}.`, superseded_by: replacement };
}

async function push(approval: ApprovalRequest, session: Session, ctx: Context): Promise<ExecutionResult> {
  const branch = String(approval.payload["branch"] ?? "");
  if (!branch || branch !== session.branch) return { ok: false, detail: "The approved branch is not this session's branch." };
  const stale = await verifyCommit(approval, session, ctx);
  if (stale) return stale;
  const lease = await acquireBranchLease(session.project_id, branch, session.id);
  if (!lease.ok) return { ok: false, detail: `Branch ${branch} is held by session ${lease.holder.session_id}.` };
  const { handle } = await sessionCheckout(session, ctx.environments);
  const gh = await projectGitHub(session.project_id);
  if (gh) {
    const result = await pushAsRequester(gh, handle, session, { branch, requester_user_id: requesterOf(approval, session), todo_id: approval.payload["todo_id"] });
    return { ok: result.ok, detail: result.detail };
  }
  const result = await handle.syncBack({ branch });
  return { ok: result.pushed, detail: result.detail };
}

async function pullRequest(approval: ApprovalRequest, session: Session, ctx: Context): Promise<ExecutionResult> {
  const pushed = await push(approval, session, ctx);
  if (!pushed.ok) return pushed;
  const gh = await projectGitHub(session.project_id);
  if (gh) {
    const opened = await openPullAsRequester(gh, session, {
      branch: String(approval.payload["branch"]),
      base: String(approval.payload["base"] ?? gh.config.default_branch),
      title: String(approval.payload["title"] ?? session.title),
      body: String(approval.payload["body"] ?? ""),
      requester_user_id: requesterOf(approval, session),
      todo_id: approval.payload["todo_id"],
    }).catch((error: Error) => ({ ok: false, detail: `Pushed, but GitHub refused the pull request: ${error.message}` }));
    return opened;
  }
  const { handle } = await sessionCheckout(session, ctx.environments);
  const remote = await handle.exec(["git", "remote", "get-url", "origin"]);
  const repo = remote.code === 0 ? githubRepo(remote.stdout) : null;
  if (!repo) return { ok: false, detail: "Pushed, but origin is not a GitHub repository; open the pull request by hand." };
  const token = await githubToken(session.project_id);
  if (!token) return { ok: false, detail: "Pushed, but no GitHub connection is configured for this project." };
  const response = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Konductor",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: approval.payload["title"],
      head: approval.payload["branch"],
      base: approval.payload["base"],
      body: approval.payload["body"],
    }),
  });
  const data = await response.json().catch(() => null) as { html_url?: string; message?: string } | null;
  if (!response.ok) return { ok: false, detail: `GitHub refused the pull request: ${data?.message ?? response.status}.` };
  return { ok: true, detail: `Opened ${data?.html_url ?? "the pull request"}.` };
}

async function toolCall(approval: ApprovalRequest, session: Session): Promise<ExecutionResult> {
  const name = String(approval.payload["tool"] ?? "");
  const tool = findTool(name);
  if (!tool) return { ok: false, detail: `Unknown tool ${name}.` };
  const entry = await getProject(session.project_id);
  if (!entry) return { ok: false, detail: "The project is no longer registered." };
  const identity = await ensureSessionToken({ project_id: session.project_id, profile_id: session.profile_id, session_id: session.id, on_behalf_of_user_id: session.owner_user_id });
  const backend = await LocalBackend.open({ cwd: entry.repo_path, projectId: session.project_id, token: identity.token, auditMetadata: { transport: "approval", approval_id: approval.id } });
  // Authority is rechecked now (R1), not taken from the time of the request.
  const ctx = await backend.authorize(toolAuthorization(tool));
  const args = (approval.payload["args"] ?? {}) as Record<string, unknown>;
  const result = await tool.handler(backend, args, ctx);
  const text = result.content.map((part) => part.text).join("\n");
  return { ok: !result.isError, detail: text.slice(0, 2000) };
}

export async function executeApproval(approval: ApprovalRequest, ctx: Context): Promise<ExecutionResult> {
  if (approval.origin === "launch") {
    const body = approval.payload["body"] as LaunchRunRequest;
    const { session } = await ctx.supervisor.launch(approval.project_id, body, { approved: true, actor: approval.requested_by });
    return { ok: true, detail: `Launched session ${session.id}.`, session_id: session.id };
  }
  const session = approval.session_id ? await getSession(approval.session_id) : null;
  if (!session) return { ok: false, detail: "The session no longer exists." };
  switch (approval.origin) {
    case "harness_prompt": {
      const scope = approval.grant_scope === "session" ? "for the rest of this session" : "once";
      await ctx.supervisor.send(session.id, `Approval ${approval.id} was approved: ${approval.summary}. Retry exactly that action now; it is allowed ${scope}.`, "konductor");
      return { ok: true, detail: "The session was told to retry." };
    }
    case "budget":
      await ctx.supervisor.send(session.id, `The budget overrun was approved (${approval.id}). Continue where you left off.`, "konductor");
      return { ok: true, detail: "The session continues past its budget." };
    case "tool_call":
      return toolCall(approval, session);
    case "request_action":
      if (approval.class === "git.push.branch") return push(approval, session, ctx);
      if (approval.class === "git.pull_request") return pullRequest(approval, session, ctx);
      if (approval.class === "review.publish") {
        const preview = await ctx.startPreview(session.project_id, String(approval.payload["branch"]));
        return { ok: true, detail: `Preview ${preview.id} is starting${preview.port ? ` on port ${preview.port}` : ""}.` };
      }
      if (approval.class === "external.write" && String(approval.payload["kind"] ?? "").startsWith("issue.")) return executeIssueWrite(approval, session);
      return { ok: false, detail: `Konductor does not run ${approval.class} itself.` };
  }
}
