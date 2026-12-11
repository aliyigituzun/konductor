import { useEffect, useState } from "react";
import type { FeatureCategory, FeaturePhase } from "@konductor/schema";
import { fetchProject, formatApiError } from "../../lib/registry.js";
import { fetchOpenIssues, importIssues, type GitHubOpenIssue } from "../../lib/github.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { XIcon } from "../icons.js";
import "./GitHub.css";
import { ErrorNotice } from "../ErrorNotice.js";

type Props = { projectId: string; onClose: () => void; onImported: (count: number) => void };

/** Import open issues as features, in one category and optionally one phase. */
export function ImportIssuesDialog({ projectId, onClose, onImported }: Props) {
  const [issues, setIssues] = useState<GitHubOpenIssue[] | null>(null);
  const [categories, setCategories] = useState<FeatureCategory[]>([]);
  const [phases, setPhases] = useState<FeaturePhase[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [categoryId, setCategoryId] = useState("");
  const [phaseId, setPhaseId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([fetchOpenIssues(projectId), fetchProject(projectId)]).then(([open, project]) => {
      if (cancelled) return;
      setIssues(open.issues);
      const nextCategories = project.status?.features ?? [];
      setCategories(nextCategories);
      setCategoryId(nextCategories[0]?.id ?? "");
      setPhases(project.status?.feature_phases ?? []);
    }).catch((next: unknown) => { if (!cancelled) setError(formatApiError(next)); });
    return () => { cancelled = true; };
  }, [projectId]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await importIssues(projectId, { numbers: selected, category_id: categoryId, phase_ids: phaseId ? [phaseId] : [] });
      onImported(result.imported.length);
    } catch (next) {
      setError(formatApiError(next));
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop locked={busy} onClose={onClose}>
      <div className="k-dialog gh-import-dialog" role="dialog" aria-modal="true" aria-label="Import issues">
        <div className="k-dialog__header">
          Import issues
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" aria-label="Close" disabled={busy} onClick={onClose}><XIcon /></button>
        </div>
        <div className="k-dialog__body gh-import">
          {issues === null && !error ? <p className="cfg__integration-help">Loading open issues…</p> : null}
          {issues && issues.length === 0 ? <p className="cfg__integration-help">Every open issue is already linked.</p> : null}
          {issues && issues.length > 0 ? (
            <div className="gh-import__list">
              {issues.map((issue) => (
                <label key={issue.number} className="k-check">
                  <input type="checkbox" checked={selected.includes(issue.number)} onChange={() => setSelected((current) => current.includes(issue.number) ? current.filter((n) => n !== issue.number) : [...current, issue.number])} />
                  <span>#{issue.number} {issue.title}</span>
                </label>
              ))}
            </div>
          ) : null}
          <div className="k-field-grid">
            <label className="k-field">
              <span className="k-label">Category</span>
              <select className="k-select" value={categoryId} onChange={(event) => setCategoryId(event.target.value)}>
                {categories.length === 0 ? <option value="">No categories</option> : null}
                {categories.map((category) => <option key={category.id} value={category.id}>{category.title}</option>)}
              </select>
            </label>
            <label className="k-field">
              <span className="k-label">Phase</span>
              <select className="k-select" value={phaseId} disabled={phases.length === 0} onChange={(event) => setPhaseId(event.target.value)}>
                <option value="">No phase</option>
                {phases.map((phase) => <option key={phase.id} value={phase.id}>{phase.title}</option>)}
              </select>
            </label>
          </div>
          <ErrorNotice error={error} />
          <div className="k-actions">
            <button type="button" className="k-btn k-btn--primary" disabled={busy || selected.length === 0 || !categoryId} onClick={() => void submit()}>
              {busy ? "Importing…" : `Import ${selected.length || ""}`.trim()}
            </button>
            <button type="button" className="k-btn k-btn--ghost" disabled={busy} onClick={onClose}>Cancel</button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}
