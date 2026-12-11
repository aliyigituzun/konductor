import { useState } from "react";
import type { TodoItem } from "@konductor/schema";
import { formatApiError } from "../../lib/registry.js";
import { setTodoClosesIssue, startTodoBranch } from "../../lib/github.js";
import { TodoGitChips } from "./GitHubChips.js";
import "./GitHub.css";
import { ErrorNotice } from "../ErrorNotice.js";

/** A to-do's branch, PR, and CI state, with Start branch and the Closes #N option. */
export function TodoGitPanel({ projectId, todo, onChanged }: { projectId: string; todo: TodoItem; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      onChanged();
    } catch (next) {
      setError(formatApiError(next));
    } finally {
      setBusy(false);
    }
  };
  const git = todo.git;
  return (
    <div className="gh-issue">
      <span className="k-label">GitHub</span>
      {git ? (
        <>
          <TodoGitChips status={todo.status} git={git} />
          {git.linked_issue_number ? (
            <label className="k-check">
              <input type="checkbox" checked={git.closes_issue} disabled={busy} onChange={(event) => void run(() => setTodoClosesIssue(projectId, todo.id, event.target.checked))} />
              Merging closes #{git.linked_issue_number}
            </label>
          ) : null}
        </>
      ) : (
        <div className="gh-issue__row">
          {todo.status === "done" ? <TodoGitChips status={todo.status} git={null} /> : null}
          <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void run(() => startTodoBranch(projectId, todo.id))}>Start branch</button>
        </div>
      )}
      <ErrorNotice error={error} />
    </div>
  );
}
