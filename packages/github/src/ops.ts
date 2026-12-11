import type { GitHubChecksState } from "@konductor/schema";
import { GitHubClient, splitRepo } from "./client.js";

/** The GitHub calls Konductor makes. Each takes the client whose identity GitHub should show. */

export type GitHubIssue = {
  number: number;
  node_id: string;
  html_url: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: "completed" | "not_planned" | "reopened" | null;
  pull_request?: unknown;
  labels?: Array<{ name: string } | string>;
};

export type GitHubPull = {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged?: boolean;
  merged_at: string | null;
  draft?: boolean;
  head: { ref: string; sha: string };
  base: { ref: string };
};

export type GitHubRepository = { node_id: string; default_branch: string; full_name: string; html_url: string };

export async function getRepository(client: GitHubClient, repo: string): Promise<GitHubRepository> {
  return (await client.rest<GitHubRepository>("GET", `/repos/${repo}`)).data;
}

export async function getIssue(client: GitHubClient, repo: string, number: number, etag?: string | null): Promise<{ issue: GitHubIssue | null; etag: string | null; notModified: boolean }> {
  const result = await client.rest<GitHubIssue>("GET", `/repos/${repo}/issues/${number}`, undefined, { etag: etag ?? null });
  return { issue: result.status === 304 ? null : result.data, etag: result.etag, notModified: result.status === 304 };
}

export async function createIssue(client: GitHubClient, repo: string, input: { title: string; body: string; labels?: string[] }): Promise<GitHubIssue> {
  return (await client.rest<GitHubIssue>("POST", `/repos/${repo}/issues`, input)).data;
}

export async function updateIssue(
  client: GitHubClient,
  repo: string,
  number: number,
  patch: { title?: string; state?: "open" | "closed"; state_reason?: "completed" | "not_planned" | "reopened" },
): Promise<GitHubIssue> {
  return (await client.rest<GitHubIssue>("PATCH", `/repos/${repo}/issues/${number}`, patch)).data;
}

export async function commentOnIssue(client: GitHubClient, repo: string, number: number, body: string): Promise<{ html_url: string }> {
  return (await client.rest<{ html_url: string }>("POST", `/repos/${repo}/issues/${number}/comments`, { body })).data;
}

/** Open issues, without pull requests (GitHub lists both under /issues). */
export async function listOpenIssues(client: GitHubClient, repo: string, limit = 200): Promise<GitHubIssue[]> {
  const issues: GitHubIssue[] = [];
  for (let page = 1; issues.length < limit && page <= 10; page += 1) {
    const { data } = await client.rest<GitHubIssue[]>("GET", `/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
    issues.push(...data.filter((issue) => !issue.pull_request));
    if (data.length < 100) break;
  }
  return issues.slice(0, limit);
}

export async function getBranchSha(client: GitHubClient, repo: string, branch: string): Promise<string | null> {
  const result = await client.rest<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch).replace(/%2F/g, "/")}`, undefined, { allow: [404] });
  return result.status === 404 ? null : result.data.object.sha;
}

export async function createBranch(client: GitHubClient, repo: string, branch: string, sha: string): Promise<void> {
  await client.rest("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha }, { allow: [422] });
}

/**
 * Create a branch linked to an issue (it then shows under the issue's
 * Development section). Falls back to a plain branch when GraphQL refuses.
 */
export async function createLinkedBranch(
  client: GitHubClient,
  input: { repo: string; repository_node_id: string; issue_node_id: string; branch: string; sha: string },
): Promise<{ linked: boolean }> {
  try {
    await client.graphql(
      `mutation($issueId: ID!, $repositoryId: ID!, $name: String!, $oid: GitObjectID!) {
        createLinkedBranch(input: { issueId: $issueId, repositoryId: $repositoryId, name: $name, oid: $oid }) { linkedBranch { id } }
      }`,
      { issueId: input.issue_node_id, repositoryId: input.repository_node_id, name: input.branch, oid: input.sha },
    );
    return { linked: true };
  } catch {
    await createBranch(client, input.repo, input.branch, input.sha);
    return { linked: false };
  }
}

export async function createPull(
  client: GitHubClient,
  repo: string,
  input: { title: string; head: string; base: string; body: string; draft?: boolean },
): Promise<GitHubPull> {
  return (await client.rest<GitHubPull>("POST", `/repos/${repo}/pulls`, input)).data;
}

/** The newest pull request whose head is `branch`, open or not. */
export async function findPullForBranch(client: GitHubClient, repo: string, branch: string): Promise<GitHubPull | null> {
  const { owner } = splitRepo(repo);
  const { data } = await client.rest<GitHubPull[]>("GET", `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=5`);
  return data[0] ?? null;
}

type CheckRun = { status: string; conclusion: string | null };

/** Rolls check runs up: any failure fails, anything unfinished is pending, else passing. Null with no checks. */
export function rollupChecks(runs: CheckRun[]): GitHubChecksState | null {
  if (runs.length === 0) return null;
  if (runs.some((run) => ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(run.conclusion ?? ""))) return "failing";
  if (runs.some((run) => run.status !== "completed")) return "pending";
  return "passing";
}

export async function checksForRef(client: GitHubClient, repo: string, ref: string): Promise<GitHubChecksState | null> {
  const { data } = await client.rest<{ check_runs: CheckRun[] }>("GET", `/repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`);
  return rollupChecks(data.check_runs);
}

export type GitHubAccount = { login: string; id: number; name: string | null; avatar_url: string | null; html_url: string | null };

export async function getViewer(client: GitHubClient): Promise<GitHubAccount> {
  return (await client.rest<GitHubAccount>("GET", "/user")).data;
}

/** Whether the default branch requires signed commits (needs admin on the repo; false when unreadable). */
export async function requiresSignedCommits(client: GitHubClient, repo: string, branch: string): Promise<boolean> {
  const result = await client.rest<{ enabled?: boolean }>("GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_signatures`, undefined, { allow: [403, 404] });
  if (result.status === 200 && result.data.enabled) return true;
  const rules = await client.rest<Array<{ type: string }>>("GET", `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`, undefined, { allow: [403, 404] });
  return rules.status === 200 && rules.data.some((rule) => rule.type === "required_signatures");
}

/**
 * Recreate a branch's new commits as one signed bot commit through GraphQL
 * `createCommitOnBranch` (GitHub signs commits made this way). Used for repos that
 * require signed commits, where Konductor cannot sign as the requester.
 */
export async function createCommitOnBranch(
  client: GitHubClient,
  input: {
    repo: string;
    branch: string;
    expected_head_oid: string;
    headline: string;
    body: string;
    additions: Array<{ path: string; contents_base64: string }>;
    deletions: string[];
  },
): Promise<{ oid: string; url: string }> {
  const data = await client.graphql<{ createCommitOnBranch: { commit: { oid: string; url: string } } }>(
    `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } } }`,
    {
      input: {
        branch: { repositoryNameWithOwner: input.repo, branchName: input.branch },
        expectedHeadOid: input.expected_head_oid,
        message: { headline: input.headline, body: input.body },
        fileChanges: {
          additions: input.additions.map((file) => ({ path: file.path, contents: file.contents_base64 })),
          deletions: input.deletions.map((path) => ({ path })),
        },
      },
    },
  );
  return data.createCommitOnBranch.commit;
}
