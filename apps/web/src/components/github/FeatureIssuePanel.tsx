import { useState } from "react";
import type { GitHubIssueLink } from "@konductor/schema";
import { formatApiError } from "../../lib/registry.js";
import { createFeatureIssue, linkFeatureIssue, setFeatureIssueState, unlinkFeatureIssue } from "../../lib/github.js";
import { IssueBadge } from "./GitHubChips.js";
import "./GitHub.css";
import { ErrorNotice } from "../ErrorNotice.js";

type Props = {
  projectId: string;
  featureId: string;
  issue: GitHubIssueLink | null | undefined;
  suggestion: string | null;
  onChanged: () => void;
};

/** A feature's linked issue: create one, link an existing one, close or reopen it, or unlink. */
export function FeatureIssuePanel({ projectId, featureId, issue, suggestion, onChanged }: Props) {
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      setReference("");
      onChanged();
    } catch (next) {
      setError(formatApiError(next));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gh-issue">
      <span className="k-label">GitHub issue</span>
      {issue ? (
        <div className="gh-issue__row">
          <IssueBadge issue={issue} />
          {issue.title ? <span className="gh-issue__title">{issue.title}</span> : null}
          <span className="k-spacer" />
          {issue.state === "open" ? (
            <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void run(() => setFeatureIssueState(projectId, featureId, "closed", "completed"))}>Close issue</button>
          ) : (
            <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void run(() => setFeatureIssueState(projectId, featureId, "open"))}>Reopen</button>
          )}
          <button type="button" className="k-btn k-btn--sm k-btn--ghost" disabled={busy} onClick={() => void run(() => unlinkFeatureIssue(projectId, featureId))}>Unlink</button>
        </div>
      ) : (
        <div className="gh-issue__row">
          <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void run(() => createFeatureIssue(projectId, featureId))}>Create issue</button>
          <input className="k-input" value={reference} placeholder="#123 or issue URL" onChange={(event) => setReference(event.target.value)} />
          <button type="button" className="k-btn k-btn--sm" disabled={busy || !reference.trim()} onClick={() => void run(() => linkFeatureIssue(projectId, featureId, reference))}>Link</button>
        </div>
      )}
      {suggestion ? <p className="k-callout">{suggestion}</p> : null}
      <ErrorNotice error={error} />
    </div>
  );
}
