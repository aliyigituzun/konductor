import React, { useContext, useState } from "react";
import { Link, useLocation, useMatch, useNavigate, useSearchParams } from "react-router-dom";
import { AppContext } from "../AppContext.js";
import { useAuth } from "../AuthContext.js";
import { useFeatureFlags } from "../FeatureFlagsContext.js";
import { isTabEnabled, type DashboardTabId } from "../lib/tabs.js";
import { ProfileDialog } from "./ProfileDialog.js";
import { UserAvatar } from "./UserAvatar.js";
import "./Header.css";
import { GearIcon } from "./icons.js";

const TABS: Array<{ id: DashboardTabId; label: string }> = [
  { id: "status", label: "Status" },
  { id: "features", label: "Features" },
  { id: "todos", label: "To-dos" },
  { id: "agents", label: "Agents" },
  { id: "memory", label: "Memory" },
  { id: "assets", label: "Assets" },
  { id: "reviews", label: "Reviews" },
  { id: "docs", label: "Docs" },
  { id: "files", label: "Project Details" },
];

type TabId = DashboardTabId;

export function Header() {
  const { projectName, projectFeatures, projectProfileName } = useContext(AppContext);
  const { status } = useAuth();
  const [profileOpen, setProfileOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const match = useMatch("/project/:id");
  const deepMatch = useMatch("/project/:id/*");
  const [searchParams, setSearchParams] = useSearchParams();
  const features = useFeatureFlags();
  const projectId = match?.params.id ?? deepMatch?.params.id ?? null;
  const isFeatureCategoryPage = location.pathname.includes("/features/");
  const activeTab = (isFeatureCategoryPage ? "features" : (searchParams.get("tab") ?? "status")) as TabId;
  const isProjectPage = !!projectId;
  const tabs = TABS.filter((tab) => isTabEnabled(tab.id, features, projectFeatures));

  if (location.pathname.startsWith("/review/")) return null;

  function setTab(tab: TabId) {
    if (!projectId) return;
    if (isFeatureCategoryPage || location.pathname !== `/project/${projectId}`) {
      navigate(`/project/${projectId}?tab=${tab}`);
      return;
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("tab", tab);
      next.delete("agentConfig");
      next.delete("session");
      return next;
    });
  }

  function openProjectConfiguration() {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("config", "general");
      return next;
    });
  }

  return (
    <header className="hdr">
      <div className="hdr__crumbs">
        {isProjectPage ? (
          <>
            <Link to="/" className="hdr__crumb">{projectProfileName}</Link>
            <span className="hdr__sep" aria-hidden="true">/</span>
            <span className="hdr__crumb hdr__crumb--current">{projectName ?? "…"}</span>
          </>
        ) : null}
      </div>

      {isProjectPage ? (
        <nav className="hdr__tabs">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`hdr__tab${activeTab === tab.id ? " hdr__tab--active" : ""}`}
              onClick={() => setTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      ) : <span />}

      <div className="hdr__right">
        {status?.principal ? (
          <button
            type="button"
            className="hdr__me"
            onClick={() => setProfileOpen(true)}
            aria-label="Your profile"
            title={`Signed in as ${status.principal.user.email}`}
          >
            <UserAvatar user={status.principal.user} size={26} />
          </button>
        ) : null}
        {isProjectPage ? (
          <button
            type="button"
            className="k-btn k-btn--ghost k-btn--icon"
            onClick={openProjectConfiguration}
            aria-label="Project configuration"
            title="Project configuration"
          >
            <GearIcon />
          </button>
        ) : null}
      </div>
      {profileOpen ? <ProfileDialog onClose={() => setProfileOpen(false)} /> : null}
    </header>
  );
}
