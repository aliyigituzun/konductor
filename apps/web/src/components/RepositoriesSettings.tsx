import { useEffect, useState } from "react";
import {
  fetchProjectRepositories,
  formatApiError,
  removeProjectRepository,
  saveProjectRepository,
  type ProjectRepositoryListing,
} from "../lib/registry.js";

/**
 * Configuration › Repositories: the repositories a project spans. The project's
 * own is always first; agents can be launched into any of the others.
 */
export function RepositoriesSettings({ projectId, disabled, onChanged }: {
  projectId: string;
  disabled: boolean;
  /** After a change, so launch forms pick up the new list. */
  onChanged?: () => void;
}) {
  const [repositories, setRepositories] = useState<ProjectRepositoryListing[] | null>(null);
  const [draft, setDraft] = useState({ id: "", path: "", default_branch: "main", description: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setRepositories(null);
    void fetchProjectRepositories(projectId)
      .then((next) => { if (live) setRepositories(next); })
      .catch((next: unknown) => { if (live) setError(formatApiError(next)); });
    return () => { live = false; };
  }, [projectId]);

  async function apply(work: () => Promise<ProjectRepositoryListing[]>, after?: () => void) {
    setBusy(true);
    setError(null);
    try {
      setRepositories(await work());
      after?.();
      onChanged?.();
    } catch (next) {
      setError(formatApiError(next));
    } finally {
      setBusy(false);
    }
  }

  const locked = disabled || busy;
  return (
    <div className="cfg__stack">
      <div>
        <h2 className="cfg__heading">Repositories</h2>
        <p className="cfg__intro">Repositories this project spans. Agents can be started in any of them; status, to-dos and memory stay with the project.</p>
      </div>
      {error ? <p className="k-note k-error" role="alert">{error}</p> : null}
      <section className="cfg__panel cfg__panel--flush">
        <h3>In this project</h3>
        {!repositories ? <p className="k-loading cfg__empty">Loading repositories…</p> : (
          <table className="k-table k-table--static cfg__repos">
            <thead><tr><th>Repository</th><th>Branch</th><th>Path</th><th aria-label="Actions" /></tr></thead>
            <tbody>{repositories.map((repo) => (
              <tr key={repo.id}>
                <td><strong>{repo.primary ? "This project" : repo.id}</strong>{repo.description && !repo.primary ? <small>{repo.description}</small> : null}</td>
                <td>{repo.default_branch}</td>
                <td><code>{repo.resolved_path}</code>{repo.exists ? null : <small className="cfg__warn">Not found on this machine</small>}</td>
                <td>{repo.primary ? null : (
                  <button
                    type="button"
                    className="k-btn k-btn--ghost k-btn--sm k-btn--danger"
                    disabled={locked}
                    onClick={() => void apply(() => removeProjectRepository(projectId, repo.id))}
                  >Remove</button>
                )}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <section className="cfg__panel">
        <h3>Add a repository</h3>
        <div className="k-field-grid">
          <label className="k-field"><span className="k-label">Name</span><input className="k-input" value={draft.id} placeholder="backend" onChange={(event) => setDraft({ ...draft, id: event.target.value.toLowerCase() })} /></label>
          <label className="k-field"><span className="k-label">Path</span><input className="k-input" value={draft.path} placeholder="../backend" onChange={(event) => setDraft({ ...draft, path: event.target.value })} /></label>
          <label className="k-field"><span className="k-label">Default branch</span><input className="k-input" value={draft.default_branch} onChange={(event) => setDraft({ ...draft, default_branch: event.target.value })} /></label>
        </div>
        <label className="k-field"><span className="k-label">What it holds</span><input className="k-input" value={draft.description} placeholder="Game server and matchmaking" onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
        <div className="k-actions">
          <button
            type="button"
            className="k-btn k-btn--primary"
            disabled={locked || !draft.id.trim() || !draft.path.trim()}
            onClick={() => void apply(
              () => saveProjectRepository(projectId, { ...draft, id: draft.id.trim(), path: draft.path.trim() }),
              () => setDraft({ id: "", path: "", default_branch: "main", description: "" }),
            )}
          >Add repository</button>
        </div>
      </section>
    </div>
  );
}
