import { featureIssueBadge, todoGitLabel, type GitHubIssueLink, type TodoGit } from "@konductor/schema";
import "./GitHub.css";

const ISSUE_LABEL = { open: "Open", resolved: "Resolved", wont_do: "Won't do", reopened: "Reopened" } as const;

export function IssueBadge({ issue }: { issue: GitHubIssueLink }) {
  const badge = featureIssueBadge(issue);
  return (
    <a className={`gh-chip gh-chip--issue-${badge}`} href={issue.url} target="_blank" rel="noreferrer" title={issue.title ?? undefined} onClick={(event) => event.stopPropagation()}>
      #{issue.number} {ISSUE_LABEL[badge]}
    </a>
  );
}

const TODO_LABEL = {
  in_progress: "In progress",
  in_review: "In review",
  ci_failing: "CI failing",
  done_verified: "Done (verified)",
  done_reported: "Done (reported)",
  pr_closed: "PR closed",
  branch_removed: "Branch removed",
} as const;

/** Branch, PR, and CI state for a to-do; "Done (reported)" until a merged PR verifies it. */
export function TodoGitChips({ status, git }: { status: string; git: TodoGit | null | undefined }) {
  const label = todoGitLabel(status, git);
  if (!label) return null;
  return (
    <span className="gh-chips">
      <span className={`gh-chip gh-chip--${label}`}>{TODO_LABEL[label]}</span>
      {git?.pr ? (
        <a className="gh-chip gh-chip--ref" href={git.pr.url} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
          PR #{git.pr.number}{git.pr.draft ? " draft" : ""}
        </a>
      ) : git ? <span className="gh-chip gh-chip--ref" title={`Base ${git.base}`}>{git.branch}</span> : null}
      {git?.checks && git.pr?.state === "open" && label !== "ci_failing" ? <span className={`gh-chip gh-chip--checks-${git.checks}`}>CI {git.checks}</span> : null}
    </span>
  );
}

/**
 * What the dashboard suggests from an issue's state; Konductor never applies it.
 * Resolved: done when every linked to-do merged, else a mismatch. Won't do: remove.
 * Still open after the last to-do merged: offer to close it.
 */
export function issueSuggestion(issue: GitHubIssueLink | null | undefined, featureStatus: string, todos: Array<{ status: string; git: TodoGit | null }>): string | null {
  if (!issue) return null;
  const badge = featureIssueBadge(issue);
  if (badge === "resolved" && featureStatus !== "done") {
    const allMerged = todos.length > 0 && todos.every((todo) => todo.git?.pr?.state === "merged");
    return allMerged ? "The issue is resolved and every to-do merged. Mark this feature done?" : "The issue is closed as completed, but not every to-do has merged.";
  }
  if (badge === "wont_do" && featureStatus !== "done") return "The issue was closed as not planned. Consider removing this feature.";
  // Offer only: closing stays a person's choice.
  if (issue.state === "open" && todos.length > 0 && todos.every((todo) => todo.git?.pr?.state === "merged")) return "Every to-do has merged. Close the issue?";
  return null;
}
