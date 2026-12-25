import { z } from "zod";

/**
 * GitHub integration contracts.
 *
 * One primary repository per project. Features link to at most one issue; to-dos
 * get a branch the first time work starts on them, and their delivery state (PR,
 * merge, CI) is read back from GitHub rather than taken from agent reports. GitHub
 * owns whether an issue is open; Konductor owns phase, category, and status, and
 * only suggests status changes from issue state.
 */

/** `owner/name`. */
export const GitHubRepoSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/name.");

export const GitHubIssueStateSchema = z.enum(["open", "closed"]);
export const GitHubIssueStateReasonSchema = z.enum(["completed", "not_planned", "reopened"]);

/** `FeatureItem.github_issue`. Stored beside the status snapshot, overlaid on read. */
export const GitHubIssueLinkSchema = z.object({
  repo: GitHubRepoSchema,
  number: z.number().int().positive(),
  node_id: z.string().nullable().default(null),
  url: z.string().url(),
  title: z.string().nullable().default(null),
  state: GitHubIssueStateSchema.default("open"),
  state_reason: GitHubIssueStateReasonSchema.nullable().default(null),
  synced_at: z.string().datetime(),
});

export const GitHubPullStateSchema = z.enum(["open", "merged", "closed"]);
export const GitHubChecksStateSchema = z.enum(["pending", "passing", "failing"]);

export const TodoPullRequestSchema = z.object({
  number: z.number().int().positive(),
  url: z.string().url(),
  state: GitHubPullStateSchema,
  draft: z.boolean().default(false),
});

/** `TodoItem.git`: the to-do's branch and what GitHub says about it. */
export const TodoGitSchema = z.object({
  repo: GitHubRepoSchema,
  branch: z.string().min(1),
  base: z.string().min(1),
  linked_issue_number: z.number().int().positive().nullable().default(null),
  pr: TodoPullRequestSchema.nullable().default(null),
  checks: GitHubChecksStateSchema.nullable().default(null),
  /** False once GitHub reports the branch deleted. */
  branch_exists: z.boolean().default(true),
  /** Use `Closes #N` instead of `Refs #N`: this to-do alone finishes the feature. */
  closes_issue: z.boolean().default(false),
  created_by_user_id: z.string().nullable().default(null),
  session_ids: z.array(z.string()).default([]),
});

/** `konductor.config.json` → `github`. */
export const ProjectGitHubSettingsSchema = z.object({
  repo: GitHubRepoSchema.nullable().default(null),
  /** The App installation that covers `repo` (server instances). */
  installation_id: z.number().int().positive().nullable().default(null),
  branch_prefix: z.string().regex(/^[A-Za-z0-9._/-]*$/).default("kd/"),
  /** Asked when GitHub is connected: features may link to issues at all. */
  link_features: z.boolean().default(false),
  /** Open an issue for every new feature. Only consulted with `link_features`. */
  auto_create_issues: z.boolean().default(false),
  /** Map category and phase to labels on issues Konductor opens. */
  label_mapping: z.boolean().default(false),
});

/**
 * The GitHub App a server instance registered for itself (manifest flow). Public
 * metadata only; the private key, client secret, and webhook secret are host secrets.
 */
export const GitHubAppSchema = z.object({
  app_id: z.number().int().positive(),
  slug: z.string().min(1),
  client_id: z.string().min(1),
  html_url: z.string().url(),
  owner: z.string().nullable().default(null),
  created_at: z.string().datetime(),
});

/** A member's GitHub App user token (secret), with its expiry bookkeeping. */
export const GitHubUserTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_at: z.string().datetime().nullable().default(null),
  refresh_token: z.string().nullable().default(null),
  refresh_token_expires_at: z.string().datetime().nullable().default(null),
});

export type GitHubIssueLink = z.infer<typeof GitHubIssueLinkSchema>;
export type GitHubIssueState = z.infer<typeof GitHubIssueStateSchema>;
export type GitHubIssueStateReason = z.infer<typeof GitHubIssueStateReasonSchema>;
export type TodoGit = z.infer<typeof TodoGitSchema>;
export type TodoPullRequest = z.infer<typeof TodoPullRequestSchema>;
export type GitHubChecksState = z.infer<typeof GitHubChecksStateSchema>;
export type ProjectGitHubSettings = z.infer<typeof ProjectGitHubSettingsSchema>;
export type GitHubApp = z.infer<typeof GitHubAppSchema>;
export type GitHubUserToken = z.infer<typeof GitHubUserTokenSchema>;

// ---- derived state ------------------------------------------------------------------

export type FeatureIssueBadge = "open" | "resolved" | "wont_do" | "reopened";

export function featureIssueBadge(issue: GitHubIssueLink): FeatureIssueBadge {
  if (issue.state === "open") return issue.state_reason === "reopened" ? "reopened" : "open";
  return issue.state_reason === "not_planned" ? "wont_do" : "resolved";
}

export type TodoGitLabel =
  | "in_progress"
  | "in_review"
  | "ci_failing"
  | "done_verified"
  | "done_reported"
  | "pr_closed"
  | "branch_removed";

/**
 * What GitHub says a to-do's status should be once its PR changed, or null when
 * there is no PR (a branch alone does not override what an agent reported). A
 * merged PR is the only thing that makes a to-do `done`.
 */
export function todoStatusFromGit(git: TodoGit): "todo" | "needs_revision" | "done" | null {
  if (!git.pr) return null;
  if (git.pr.state === "merged") return "done";
  if (git.pr.state === "closed") return "needs_revision";
  return git.checks === "failing" ? "needs_revision" : "todo";
}

/**
 * `todoStatusFromGit`, held back for a to-do that needs a manual check: a merge
 * moves it to `awaiting_check` rather than `done` until a human has closed it, and
 * an open PR does not pull it back out of `awaiting_check`.
 */
export function todoStatusAfterGit(
  todo: { status: string; requires_manual_check?: boolean },
  git: TodoGit,
): "todo" | "needs_revision" | "awaiting_check" | "done" | null {
  const derived = todoStatusFromGit(git);
  if (derived === "done" && todo.requires_manual_check && todo.status !== "done") return "awaiting_check";
  if (derived === "todo" && todo.status === "awaiting_check") return "awaiting_check";
  return derived;
}

/** The label shown on a to-do, from its own status and its git state. */
export function todoGitLabel(status: string, git: TodoGit | null | undefined): TodoGitLabel | null {
  if (!git) return status === "done" ? "done_reported" : null;
  if (git.pr?.state === "merged") return "done_verified";
  if (status === "done") return "done_reported";
  if (git.pr?.state === "closed") return "pr_closed";
  if (git.pr?.state === "open") return git.checks === "failing" ? "ci_failing" : "in_review";
  if (!git.branch_exists) return "branch_removed";
  return "in_progress";
}

/** `kd/<issue>-<todo slug>` with an issue, else `kd/<todo slug>-<short id>`. */
export function todoBranchName(prefix: string, todo: { id: string; title: string }, issueNumber: number | null): string {
  const slug = todo.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "todo";
  const shortId = todo.id.replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase() || "x";
  return issueNumber ? `${prefix}${issueNumber}-${slug}` : `${prefix}${slug}-${shortId}`;
}

/** `Refs #N` by default; `Closes #N` only when the to-do alone finishes the feature. */
export function issueReference(git: Pick<TodoGit, "linked_issue_number" | "closes_issue">): string | null {
  if (!git.linked_issue_number) return null;
  return `${git.closes_issue ? "Closes" : "Refs"} #${git.linked_issue_number}`;
}

/** Trailers Konductor puts on every agent commit. */
export function commitTrailers(input: { session_id: string; todo_id?: string | null; requested_by_login?: string | null }): string[] {
  return [
    `Konductor-Session: ${input.session_id}`,
    ...(input.todo_id ? [`Konductor-Todo: ${input.todo_id}`] : []),
    ...(input.requested_by_login ? [`Requested-by: @${input.requested_by_login}`] : []),
  ];
}

/** The `<id>+<login>@users.noreply.github.com` address GitHub attributes to a user. */
export function noReplyEmail(account: { id: number | null; login: string }): string {
  return account.id ? `${account.id}+${account.login}@users.noreply.github.com` : `${account.login}@users.noreply.github.com`;
}

/** Parse `#123`, `owner/name#123`, or an issue URL. */
export function parseIssueReference(input: string, defaultRepo: string | null): { repo: string; number: number } | null {
  const value = input.trim();
  const url = value.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)/);
  if (url) return { repo: url[1]!, number: Number(url[2]) };
  const qualified = value.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
  if (qualified) return { repo: qualified[1]!, number: Number(qualified[2]) };
  const bare = value.match(/^#?(\d+)$/);
  if (bare && defaultRepo) return { repo: defaultRepo, number: Number(bare[1]) };
  return null;
}
