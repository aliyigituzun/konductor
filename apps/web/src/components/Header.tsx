import React, { useContext, useEffect, useRef, useState } from "react";
import { Link, useLocation, useMatch, useNavigate, useSearchParams } from "react-router-dom";
import { AppContext } from "../AppContext.js";
import { useAuth } from "../AuthContext.js";
import { useFeatureFlags } from "../FeatureFlagsContext.js";
import { fetchRegistry } from "../lib/registry.js";
import { DASHBOARD_TABS, isTabEnabled, migrateTabParams, type DashboardTabId } from "../lib/tabs.js";
import type { RegistryEntry } from "../lib/types.js";
import { ProfileDialog } from "./ProfileDialog.js";
import { StatusGlyph } from "./StatusGlyph.js";
import { UserAvatar } from "./UserAvatar.js";
import { ChevronDownIcon } from "./icons.js";
import "./Header.css";

export function Header() {
  const { projectName, projectFeatures, projectProfileName, needYouCount } = useContext(AppContext);
  const { status } = useAuth();
  // Connect GitHub returns here with ?github=<result>; reopen the profile to show it.
  const [profileOpen, setProfileOpen] = useState(() => new URLSearchParams(window.location.search).has("github"));
  const location = useLocation();
  const navigate = useNavigate();
  const match = useMatch("/project/:id");
  const deepMatch = useMatch("/project/:id/*");
  const [searchParams, setSearchParams] = useSearchParams();
  const features = useFeatureFlags();
  const projectId = match?.params.id ?? deepMatch?.params.id ?? null;
  const isFeatureCategoryPage = location.pathname.includes("/features/");
  const legacy = migrateTabParams(searchParams);
  const activeTab = (isFeatureCategoryPage ? "plan" : (legacy?.get("tab") ?? searchParams.get("tab") ?? "now")) as DashboardTabId;
  const isProjectPage = !!projectId;
  const tabs = DASHBOARD_TABS.filter((tab) => isTabEnabled(tab.id, features, projectFeatures));

  if (location.pathname.startsWith("/review/")) return null;

  function tabHref(tab: DashboardTabId): string {
    return `/project/${projectId}?tab=${tab}`;
  }

  function openTab(event: React.MouseEvent, tab: DashboardTabId) {
    if (!projectId || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    if (isFeatureCategoryPage || location.pathname !== `/project/${projectId}`) {
      navigate(tabHref(tab));
      return;
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("tab", tab);
      for (const key of ["view", "agentConfig", "session", "approval", "info"]) next.delete(key);
      return next;
    });
  }

  return (
    <header className="hdr">
      <div className="hdr__crumbs">
        <Link to="/" className="hdr__brand" title={projectProfileName}>Konductor</Link>
        {isProjectPage ? (
          <>
            <span className="hdr__sep" aria-hidden="true">/</span>
            <ProjectMenu projectId={projectId!} projectName={projectName} docsEnabled={features?.docs_manager_enabled ?? true} />
          </>
        ) : null}
      </div>

      {isProjectPage ? (
        <nav className="hdr__tabs" aria-label="Project">
          {tabs.map((tab) => (
            <a
              key={tab.id}
              href={tabHref(tab.id)}
              className={`hdr__tab${activeTab === tab.id ? " hdr__tab--active" : ""}`}
              aria-current={activeTab === tab.id ? "page" : undefined}
              onClick={(event) => openTab(event, tab.id)}
            >
              {tab.label}
            </a>
          ))}
        </nav>
      ) : null}

      <div className="hdr__right">
        {isProjectPage && needYouCount > 0 ? (
          <Link to={`/project/${projectId}?tab=now#needs`} className="hdr__need">
            <StatusGlyph kind="approval" size={12} />
            {needYouCount} need you
          </Link>
        ) : null}
        {status?.principal ? (
          <button
            type="button"
            className="hdr__me"
            onClick={() => setProfileOpen(true)}
            aria-label="Your profile"
            title={`Signed in as ${status.principal.user.email}`}
          >
            <UserAvatar user={status.principal.user} size={32} />
          </button>
        ) : null}
      </div>
      {profileOpen ? <ProfileDialog onClose={() => setProfileOpen(false)} /> : null}
    </header>
  );
}

/**
 * The project name opens a menu: other projects, Project details (behind the docs
 * manager, as the old tab was) and the project's configuration.
 */
function ProjectMenu({ projectId, projectName, docsEnabled }: { projectId: string; projectName: string | null; docsEnabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<RegistryEntry[] | null>(null);
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    if (projects === null) void fetchRegistry().then((registry) => setProjects(registry.projects)).catch(() => setProjects([]));
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open, projects]);

  function setParam(key: string, value: string) {
    setOpen(false);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set(key, value);
      return next;
    });
  }

  const others = (projects ?? []).filter((project) => project.id !== projectId);
  return (
    <div className="hdr__project" ref={root}>
      <button type="button" className="hdr__project-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <span className="k-truncate">{projectName ?? ""}</span>
        <ChevronDownIcon size={12} />
      </button>
      {open ? (
        <div className="hdr__menu" role="menu">
          {docsEnabled ? <button type="button" role="menuitem" className="hdr__menu-item" onClick={() => setParam("info", "1")}>Project details</button> : null}
          <button type="button" role="menuitem" className="hdr__menu-item" onClick={() => setParam("config", "general")}>Configuration</button>
          {others.length > 0 ? <div className="hdr__menu-sep" role="separator" /> : null}
          {others.slice(0, 12).map((project) => (
            <button key={project.id} type="button" role="menuitem" className="hdr__menu-item" onClick={() => { setOpen(false); navigate(`/project/${encodeURIComponent(project.id)}`); }}>
              {project.name}
            </button>
          ))}
          <div className="hdr__menu-sep" role="separator" />
          <button type="button" role="menuitem" className="hdr__menu-item" onClick={() => { setOpen(false); navigate("/"); }}>All projects</button>
        </div>
      ) : null}
    </div>
  );
}
