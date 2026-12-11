import { useEffect, useState } from "react";
import type { ProjectGitHubSettings } from "@konductor/schema";
import { formatApiError } from "../../lib/registry.js";
import {
  disconnectProjectGitHub,
  fetchGitHubInstance,
  fetchProjectGitHub,
  registerGitHubApp,
  removeGitHubApp,
  resyncProjectGitHub,
  saveProjectGitHub,
  type GitHubInstanceStatus,
  type ProjectGitHubStatus,
} from "../../lib/github.js";
import { ImportIssuesDialog } from "./ImportIssuesDialog.js";
import "./GitHub.css";
import { ErrorNotice } from "../ErrorNotice.js";

type Props = {
  /** Set for a project scope; the instance's App is shown either way. */
  projectId: string | null;
  isAdmin: boolean;
};

const CREDENTIAL_TEXT: Record<ProjectGitHubStatus["credential"], string> = {
  installation: "The App is installed on this repository.",
  not_installed: "The App is not installed on this repository yet.",
  local: "Uses your gh login on this machine.",
  none: "No GitHub login on this machine. Run gh auth login.",
};

export function GitHubSettings({ projectId, isAdmin }: Props) {
  const [instance, setInstance] = useState<GitHubInstanceStatus | null>(null);
  const [project, setProject] = useState<ProjectGitHubStatus | null>(null);
  const [draft, setDraft] = useState<ProjectGitHubSettings | null>(null);
  const [installUrl, setInstallUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const load = async () => {
    const [nextInstance, nextProject] = await Promise.all([
      fetchGitHubInstance().catch(() => null),
      projectId ? fetchProjectGitHub(projectId) : Promise.resolve(null),
    ]);
    setInstance(nextInstance);
    setProject(nextProject);
    setDraft(nextProject?.settings ?? null);
  };

  useEffect(() => {
    void load().catch((next: unknown) => setError(formatApiError(next)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setMessage(await work());
    } catch (next) {
      setError(formatApiError(next));
    } finally {
      setBusy(false);
    }
  };

  const save = () => run(async () => {
    if (!projectId || !draft) return null;
    const result = await saveProjectGitHub(projectId, draft);
    setInstallUrl(result.install_url);
    await load();
    return "Saved.";
  });

  const connected = Boolean(project?.settings.repo);

  return (
    <div className="gh-settings">
      {instance?.mode === "server" ? (
        <section className="cfg__panel">
          <h3>GitHub App</h3>
          {instance.app ? (
            <>
              <p>
                <a href={instance.app.html_url} target="_blank" rel="noreferrer">{instance.app.slug}</a>
                {instance.installations.length > 0 ? ` · installed on ${instance.installations.map((item) => item.account ?? item.id).join(", ")}` : " · not installed yet"}
              </p>
              <div className="k-actions">
                {instance.install_url ? <a className="k-btn" href={instance.install_url} target="_blank" rel="noreferrer">Install on repositories</a> : null}
                {isAdmin ? (
                  <button type="button" className="k-btn k-btn--danger" disabled={busy} onClick={() => {
                    if (!window.confirm("Remove this instance's GitHub App credentials? Webhooks stop until a new App is registered.")) return;
                    void run(async () => { await removeGitHubApp(); await load(); return "GitHub App removed."; });
                  }}>Remove</button>
                ) : null}
              </div>
              {instance.deliveries.length > 0 ? (
                <div className="gh-settings__deliveries">
                  {instance.deliveries.slice(0, 5).map((delivery) => (
                    <span key={delivery.id} className={`gh-settings__delivery${delivery.error ? " gh-settings__delivery--error" : ""}`}>
                      <strong>{delivery.event}</strong>
                      <span>{new Date(delivery.received_at).toLocaleString()}</span>
                      <span>{delivery.error ?? (delivery.processed ? "applied" : "pending")}</span>
                    </span>
                  ))}
                </div>
              ) : <p className="cfg__integration-help">No webhook deliveries yet.</p>}
            </>
          ) : (
            <>
              <p className="cfg__integration-help">Members push and open pull requests as themselves through this instance's own GitHub App.</p>
              {isAdmin ? (
                <div className="k-actions">
                  <button type="button" className="k-btn k-btn--primary" disabled={busy || !instance.public_url} onClick={() => void run(async () => {
                    const { url } = await registerGitHubApp(null);
                    window.location.assign(url);
                    return null;
                  })}>Register GitHub App</button>
                  {!instance.public_url ? <span className="cfg__integration-help">Needs a public URL.</span> : null}
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}

      {projectId && project && draft ? (
        <section className="cfg__panel">
          <h3>Repository</h3>
          {connected ? <p className="cfg__integration-help">{CREDENTIAL_TEXT[project.credential]}</p> : null}
          <label className="k-field">
            <span className="k-label">Primary repository</span>
            <input className="k-input" value={draft.repo ?? ""} placeholder="owner/name" onChange={(event) => setDraft({ ...draft, repo: event.target.value.trim() || null })} />
          </label>
          <label className="cfg__toggle-row">
            <span><strong>Link features to issues</strong><small>Each feature can link to one issue in this repository.</small></span>
            <input type="checkbox" checked={draft.link_features} onChange={(event) => setDraft({ ...draft, link_features: event.target.checked, ...(event.target.checked ? {} : { auto_create_issues: false }) })} />
          </label>
          <label className="cfg__toggle-row">
            <span><strong>Open an issue for every new feature</strong><small>Created as the member who adds the feature.</small></span>
            <input type="checkbox" checked={draft.auto_create_issues} disabled={!draft.link_features} onChange={(event) => setDraft({ ...draft, auto_create_issues: event.target.checked })} />
          </label>
          <label className="cfg__toggle-row">
            <span><strong>Label issues by category and phase</strong><small>Applies to issues Konductor opens.</small></span>
            <input type="checkbox" checked={draft.label_mapping} onChange={(event) => setDraft({ ...draft, label_mapping: event.target.checked })} />
          </label>
          <label className="k-field">
            <span className="k-label">Branch prefix</span>
            <input className="k-input" value={draft.branch_prefix} onChange={(event) => setDraft({ ...draft, branch_prefix: event.target.value })} />
          </label>
          {installUrl ? <p className="cfg__integration-help">Install the App on this repository: <a href={installUrl} target="_blank" rel="noreferrer">{installUrl}</a></p> : null}
          <div className="k-actions">
            <button type="button" className="k-btn k-btn--primary" disabled={busy || !isAdmin} onClick={() => void save()}>{connected ? "Save" : "Connect repository"}</button>
            {connected ? (
              <>
                <button type="button" className="k-btn" disabled={busy} onClick={() => void run(async () => {
                  const result = await resyncProjectGitHub(projectId);
                  return result.errors.length > 0 ? `Resynced with ${result.errors.length} error(s): ${result.errors[0]}` : `Resynced ${result.issues} issue(s) and ${result.todos} branch(es).`;
                })}>Resync with GitHub</button>
                {project.settings.link_features ? <button type="button" className="k-btn" disabled={busy} onClick={() => setImporting(true)}>Import issues</button> : null}
                {isAdmin ? (
                  <button type="button" className="k-btn k-btn--danger" disabled={busy} onClick={() => {
                    if (!window.confirm("Disconnect this project from GitHub? Existing links stay but stop syncing.")) return;
                    void run(async () => { await disconnectProjectGitHub(projectId); await load(); return "Disconnected."; });
                  }}>Disconnect</button>
                ) : null}
              </>
            ) : null}
          </div>
          {!project.member_linked && connected ? <p className="cfg__integration-help">Link GitHub in your profile so your pushes and pull requests show as you.</p> : null}
        </section>
      ) : null}

      {message ? <p className="cfg__integration-help" role="status">{message}</p> : null}
      <ErrorNotice error={error} />
      {importing && projectId ? <ImportIssuesDialog projectId={projectId} onClose={() => setImporting(false)} onImported={(count) => { setImporting(false); setMessage(`Imported ${count} issue(s).`); }} /> : null}
    </div>
  );
}
