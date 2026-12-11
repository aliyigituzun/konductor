import React, { useContext, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchRegistry, fetchProject, deleteProject, type ProjectData } from "../lib/registry.js";
import type { Registry } from "../lib/types.js";
import { AppContext } from "../AppContext.js";
import { listApprovals } from "../lib/approvals.js";
import { currentPhaseTitle, plural, stateLabel, syncTimeLabel } from "../lib/labels.js";
import { phaseSegments } from "../components/now/score.js";
import { StatusGlyph } from "../components/StatusGlyph.js";
import {
  ProjectProfileSwitcher,
  type ProjectProfilePreview,
} from "../components/ProjectProfileSwitcher.js";
import "./Portfolio.css";
import { ConfigurationDialog } from "../components/ConfigurationDialog.js";
import { InfoIcon, TrashIcon } from "../components/icons.js";

export function Portfolio() {
  const { setProjectProfileName, setProjectProfileId } = useContext(AppContext);
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [projects, setProjects] = useState<Map<string, ProjectData>>(new Map());
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [activeProfileId, setActiveProfileId] = useState("personal");
  const [profiles, setProfiles] = useState<ProjectProfilePreview[]>([
    { id: "personal", name: "Personal", color: "#2563eb", projectIds: [] },
  ]);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  /** Pending approvals per project, for the need-you count. */
  const [pendingByProject, setPendingByProject] = useState<Map<string, number>>(new Map());

  useEffect(() => {
    listApprovals({ status: "pending" })
      .then((approvals) => {
        const counts = new Map<string, number>();
        for (const approval of approvals) counts.set(approval.project_id, (counts.get(approval.project_id) ?? 0) + 1);
        setPendingByProject(counts);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetchRegistry()
      .then(async (reg) => {
        setRegistry(reg);
        setProfiles((current) => current.map((profile) =>
          profile.id === "personal"
            ? { ...profile, projectIds: reg.projects.map((project) => project.id) }
            : profile,
        ));
        const entries = await Promise.all(
          reg.projects.map(async (p) => {
            try {
              const data = await fetchProject(p.id);
              return [p.id, data] as [string, ProjectData];
            } catch {
              return null;
            }
          })
        );
        setProjects(new Map(entries.filter((e): e is [string, ProjectData] => e !== null)));
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  async function handleDelete(id: string, name: string) {
    if (!window.confirm(`Delete "${name}" from Konductor?\n\nRemoves the registry entry, .konductor/ and konductor.config.json.`)) return;
    setDeleting(id);
    try {
      await deleteProject(id);
      setRegistry((prev) => prev ? { ...prev, projects: prev.projects.filter((p) => p.id !== id) } : prev);
      setProjects((prev) => { const next = new Map(prev); next.delete(id); return next; });
    } catch (e) {
      alert(`Delete failed: ${String(e)}`);
    } finally {
      setDeleting(null);
    }
  }

  const activeProfile = profiles.find((profile) => profile.id === activeProfileId) ?? profiles[0]!;
  const profileEntries = (registry?.projects ?? []).filter((entry) => activeProfile.projectIds.includes(entry.id));

  useEffect(() => {
    setProjectProfileName(activeProfile.name);
    setProjectProfileId(activeProfile.id);
  }, [activeProfile.id, activeProfile.name, setProjectProfileId, setProjectProfileName]);

  function createProfile(name: string) {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
    let id = base;
    let suffix = 2;
    while (profiles.some((profile) => profile.id === id)) id = `${base}-${suffix++}`;
    const next: ProjectProfilePreview = {
      id,
      name,
      color: ["#7c3aed", "#c2410c", "#047857", "#be185d"][profiles.length % 4]!,
      projectIds: [],
    };
    setProfiles((current) => [...current, next]);
    setActiveProfileId(id);
  }

  return (
    <>
      <div className="k-sheetpage">
        <div className="k-pagehead">
          <div className="k-pagehead__text">
            <h1 className="k-display-sm">Projects</h1>
            {!loading ? <p className="k-lede">{plural(profileEntries.length, "project")} in {activeProfile.name}.</p> : null}
          </div>
        </div>

        {loading && <p className="k-loading">Loading…</p>}

        {!loading && profileEntries.length === 0 && (
          <p className="k-section-empty">No projects in {activeProfile.name} yet. Run <code>konductor init</code> in a repository to add one.</p>
        )}

        {!loading && profileEntries.length > 0 && (
          <ul className="pf__list">
            {profileEntries.map((entry) => {
              const pd = projects.get(entry.id);
              const snap = pd?.status ?? null;
              const activeRuns = pd?.runs.filter((run) => run.status === "running" || run.status === "queued").length ?? entry.active_run_count;
              const moved = entry.reachable === false;
              const openDecisions = pd?.decisions.filter((decision) => decision.status === "open").length ?? 0;
              const needYou = (snap?.issues.blockers.length ?? 0) + openDecisions + (pendingByProject.get(entry.id) ?? 0);
              const phase = currentPhaseTitle(snap);
              const state = snap ? stateLabel(snap.status.state) : "";
              const segments = phaseSegments(snap);
              return (
                <li key={entry.id} className={`pf__row${moved ? " pf__row--moved" : ""}`}>
                  <div className="pf__main">
                    <Link to={`/project/${entry.id}`} className="pf__name">{entry.name}</Link>
                    <span className="k-small">
                      {[phase, state].filter(Boolean).join(", ") || "Nothing reported yet"}
                      {moved ? <span className="pf__moved" title={entry.repo_path}>Folder moved</span> : null}
                    </span>
                  </div>
                  <div className="pf__phases" role="img" aria-label={segments.length ? `Phases: ${segments.map((segment) => `${segment.title} ${segment.caption.toLowerCase()}`).join(", ")}` : "No phases"}>
                    {segments.map((segment) => (
                      <span key={segment.id} className={`pf__seg pf__seg--${segment.tone}`} style={{ flex: segment.weight }}>
                        <span style={{ width: `${Math.round(segment.fill * 100)}%` }} />
                      </span>
                    ))}
                  </div>
                  <div className="pf__need">
                    {needYou > 0 ? <Link to={`/project/${entry.id}?tab=now#needs`} className="pf__need-link"><StatusGlyph kind="approval" size={12} />{needYou} need you</Link> : null}
                  </div>
                  <div className="pf__agents" aria-label={activeRuns > 0 ? `${plural(activeRuns, "agent")} running` : "No agents running"} title={activeRuns > 0 ? `${plural(activeRuns, "agent")} running` : undefined}>
                    {Array.from({ length: Math.min(activeRuns, 6) }, (_, index) => <StatusGlyph key={index} kind="working" size={10} />)}
                    {activeRuns > 6 ? <span className="k-small">+{activeRuns - 6}</span> : null}
                  </div>
                  <span className="k-small pf__sync">{syncTimeLabel(entry.last_sync)}</span>
                  <div className="pf__actions">
                    <Link to={`/project/${entry.id}?info=1`} className="k-btn k-btn--ghost k-btn--icon k-btn--sm" title="Project details" aria-label={`${entry.name} details`}><InfoIcon /></Link>
                    <button
                      type="button"
                      className="k-btn k-btn--ghost k-btn--icon k-btn--sm pf__delete"
                      disabled={deleting === entry.id}
                      title={`Remove ${entry.name}`}
                      aria-label={`Remove ${entry.name}`}
                      onClick={() => handleDelete(entry.id, entry.name)}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <ProjectProfileSwitcher
        activeProfileId={activeProfileId}
        profiles={profiles}
        onSelect={setActiveProfileId}
        onCreate={createProfile}
        onConfigure={() => setConfigurationOpen(true)}
      />
      <ConfigurationDialog
        open={configurationOpen}
        scope={{
          type: "project_space",
          id: activeProfile.id,
          label: activeProfile.name,
          projectIds: activeProfile.projectIds,
        }}
        onClose={() => setConfigurationOpen(false)}
      />
    </>
  );
}
