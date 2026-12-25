import React, { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import {
  approvalIdOf,
  createProjectFeatureCategory,
  createProjectFeature,
  createProjectTodo,
  fetchProject,
  formatApiError,
  saveProjectFeaturePhases,
  reorderProjectFeaturePhases,
  resetProjectTelemetry,
  startProjectRun,
  updateProjectFeature,
  updateProjectTodo,
  type ProjectData,
  type StartRunPayload,
} from "../lib/registry.js";
import { AppContext } from "../AppContext.js";
import { useFeatureFlags } from "../FeatureFlagsContext.js";
import { agentView, agentViews, isDashboardTab, isModuleOn, isTabEnabled, migrateTabParams, planView, type AgentView, type DashboardTabId, type PlanView } from "../lib/tabs.js";
import { useAuth } from "../AuthContext.js";
import { NowPage } from "../components/now/NowPage.js";
import { PlanHeader } from "../components/PlanHeader.js";
import { TokenUsagePanel } from "../components/TokenUsagePanel.js";
import { ActivityPanel } from "../components/ActivityPanel.js";
import { FeaturesPanel } from "../components/FeaturesPanel.js";
import { ProjectFilesPanel } from "../components/project-files/ProjectFilesPanel.js";
import { AgentsPanel } from "../components/AgentsPanel.js";
import { ProjectInfoModal } from "../components/ProjectInfoModal.js";
import { AssetManagerPanel } from "../components/AssetManagerPanel.js";
import { ReviewsPanel } from "../components/ReviewsPanel.js";
import { TodosPanel } from "../components/TodosPanel.js";
import { ConfigurationDialog, type ConfigurationTab } from "../components/ConfigurationDialog.js";
import { MemoryPanel } from "../components/memory/MemoryPanel.js";
import { ApprovalsPanel } from "../components/approvals/ApprovalsPanel.js";
import { ChatAgentsPanel } from "../components/chat-agents/ChatAgentsPanel.js";
import { TasksPanel } from "../components/tasks/TasksPanel.js";
import { SessionDialog } from "../components/sessions/SessionDialog.js";
import { listEnvironments, listSessions } from "../lib/sessions.js";
import { listApprovals } from "../lib/approvals.js";
import { START_HOLD_MS, atLeast } from "../lib/launch.js";
import type { RunSummary } from "../lib/types.js";
import { LaunchApprovalDialog } from "../components/approvals/LaunchApprovalDialog.js";
import type { ApprovalRequest, EnvironmentKind, Session } from "@konductor/schema";
import "./ProjectDetail.css";
import { ErrorState, NotFoundState } from "../components/ErrorNotice.js";
import { describeError } from "../lib/errors.js";

// The visual Markdown editor includes optional code, math, and media tooling;
// loading it only for the Docs tab keeps the operational dashboard lean.
const DocsPanel = React.lazy(() => import("../components/docs/DocsPanel.js").then((module) => ({ default: module.DocsPanel })));

export function ProjectDetail() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { setProjectName, setProjectModules, projectModules, setNeedYouCount } = useContext(AppContext);
  const { status: authStatus } = useAuth();

  const [data, setData] = useState<ProjectData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [showInfo, setShowInfo] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  /** Null when the host has no session API; exact usage then falls back to telemetry. */
  const [sessions, setSessions] = useState<Session[] | null>(null);
  /** Pending approval requests for the Needs you list and the header pill. */
  const [approvals, setApprovals] = useState<ApprovalRequest[] | null>(null);
  const [environments, setEnvironments] = useState<Map<string, EnvironmentKind>>(new Map());
  const openSessionId = searchParams.get("session");
  /** The launch whose approval and start are being followed. */
  const [launchApprovalId, setLaunchApprovalId] = useState<string | null>(null);

  const features = useFeatureFlags();
  const rawTab = searchParams.get("tab");
  const requestedTab: DashboardTabId = isDashboardTab(rawTab) ? rawTab : "now";
  // A disabled feature's tab has no nav button, but its URL still works unless we
  // fall back here too — otherwise a stale/typed-in link renders a "removed" panel.
  const activeTab = isTabEnabled(requestedTab, features, projectModules) ? requestedTab : "now";
  const currentPlanView = planView(searchParams.get("view"));
  const requestedAgentView = agentView(searchParams.get("view"));
  // A switched-off module's view falls back to Sessions, as a tab falls back to Now.
  const currentAgentView = agentViews(projectModules).includes(requestedAgentView) ? requestedAgentView : "sessions";
  const showDetails = searchParams.get("info") === "1" && (features?.docs_manager_enabled ?? true);
  const configurationOpen = searchParams.has("config");

  // Links from the nine-tab dashboard (?tab=status, features, todos, memory, approvals, files).
  useEffect(() => {
    const migrated = migrateTabParams(searchParams);
    if (migrated) setSearchParams(migrated, { replace: true });
  }, [searchParams, setSearchParams]);

  // Each tab is its own page; carrying the previous tab's scroll offset over reads
  // as a glitch.
  useEffect(() => {
    document.querySelector(".k-main")?.scrollTo({ top: 0 });
  }, [activeTab]);

  useEffect(() => {
    if (activeTab === requestedTab || migrateTabParams(searchParams)) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("tab");
      return next;
    }, { replace: true });
  }, [activeTab, requestedTab]);

  // Without the docs manager, Project details is just the paths dialog.
  useEffect(() => {
    if (searchParams.get("info") === "1" && !(features?.docs_manager_enabled ?? true)) setShowInfo(true);
  }, [searchParams, features]);

  async function loadProject(projectId: string) {
    const project = await fetchProject(projectId);
    setData(project);
    setProjectName(project.entry.name);
    setProjectModules(project.config?.modules ?? null);
  }

  useEffect(() => {
    if (!id) return;
    loadProject(id)
      .catch((e: unknown) => setError(e))
      .finally(() => setLoading(false));
    return () => {
      setProjectName(null);
      setProjectModules(null);
    };
  }, [id]);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    listSessions(id).then((next) => { if (!cancelled) setSessions(next); }).catch(() => { if (!cancelled) setSessions(null); });
    return () => { cancelled = true; };
  }, [id, refreshToken, openSessionId]);

  const loadApprovals = useCallback(async () => {
    if (!id) return;
    try {
      setApprovals(await listApprovals({ project_id: id, status: "pending" }));
    } catch {
      setApprovals(null);
    }
  }, [id]);

  useEffect(() => {
    void loadApprovals();
    const timer = window.setInterval(() => void loadApprovals(), 10_000);
    return () => window.clearInterval(timer);
  }, [loadApprovals, openSessionId]);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    listEnvironments(id)
      .then((records) => { if (!cancelled) setEnvironments(new Map(records.map((record) => [record.id, record.kind]))); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [id, refreshToken]);

  // Sessions change on their own; the score re-reads the list while Now is open.
  useEffect(() => {
    if (!id || activeTab !== "now") return;
    const timer = window.setInterval(() => {
      listSessions(id).then(setSessions).catch(() => undefined);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [id, activeTab]);

  const needYouCount = (approvals?.length ?? 0)
    + (data?.decisions ?? []).filter((decision) => decision.status === "open").length
    + (data?.status?.issues.blockers.length ?? 0);
  useEffect(() => {
    setNeedYouCount(needYouCount);
  }, [needYouCount, setNeedYouCount]);
  useEffect(() => () => setNeedYouCount(0), [setNeedYouCount]);

  function setParams(patch: Record<string, string | null>) {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) next.delete(key);
        else next.set(key, value);
      }
      return next;
    });
  }

  function setSessionParam(sessionId: string | null) {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (sessionId) next.set("session", sessionId);
      else next.delete("session");
      return next;
    });
  }

  async function refreshProject() {
    if (!id) return;
    await loadProject(id);
    setRefreshToken((current) => current + 1);
  }

  function showLaunchApproval(approvalId: string) {
    setLaunchApprovalId(approvalId);
    void loadApprovals();
  }

  /** Null when the launch waits for approval; its dialog opens instead. */
  async function startRun(payload: Omit<StartRunPayload, "source">): Promise<RunSummary | null> {
    try {
      const run = await atLeast(START_HOLD_MS, startProjectRun(id!, { ...payload, source: "dashboard" }));
      await refreshProject();
      return run;
    } catch (err) {
      const approvalId = approvalIdOf(err);
      if (!approvalId) throw err;
      showLaunchApproval(approvalId);
      return null;
    }
  }


  function retryLoad() {
    if (!id) return;
    setError(null);
    setLoading(true);
    loadProject(id)
      .catch((event: unknown) => setError(event))
      .finally(() => setLoading(false));
  }

  if (loading) return <p className="k-loading">Loading…</p>;
  if (error) {
    return describeError(error).category === "not_found"
      ? <NotFoundState what="project" />
      : <ErrorState error={error} onRetry={retryLoad} />;
  }
  if (!data) return <NotFoundState what="project" />;

  const { entry, status: snap, telemetry, updates = [] } = data;
  const planHeader = (view: PlanView) => (actions: React.ReactNode) => (
    <PlanHeader view={view} onView={(next) => setParams({ view: next })} actions={view === "features" ? actions : undefined}>
      {view === "todos" ? actions : null}
    </PlanHeader>
  );
  const startAgent = (attach: { features?: string[]; todos?: string[] } = {}) => setParams({
    tab: "agents",
    view: null,
    features: attach.features?.length ? attach.features.join(",") : null,
    todos: attach.todos?.length ? attach.todos.join(",") : null,
  });

  let content: React.ReactNode;
  if (showDetails) {
    content = <ProjectFilesPanel projectId={entry.id} />;
  } else if (activeTab === "docs") {
    content = <React.Suspense fallback={<p className="k-loading">Loading docs…</p>}><DocsPanel projectId={entry.id} /></React.Suspense>;
  } else if (activeTab === "plan" && currentPlanView === "features") {
    content = (
      <FeaturesPanel
        projectId={entry.id}
        renderHeader={planHeader("features")}
        onStartAgent={(featureIds) => startAgent({ features: featureIds })}
        snap={snap}
        config={data.config}
        runs={data.runs}
        decisions={data.decisions}
        onDecisionsChanged={refreshProject}
        onCreateFeature={async (payload) => {
          const created = await createProjectFeature(entry.id, payload);
          await refreshProject();
          return created;
        }}
        onCreateCategory={async (title) => {
          const created = await createProjectFeatureCategory(entry.id, title);
          await refreshProject();
          return created;
        }}
        onUpdateFeature={async (featureId, payload) => {
          await updateProjectFeature(entry.id, featureId, payload);
          await refreshProject();
        }}
        onUpdateTodo={async (todoId, payload) => {
          await updateProjectTodo(entry.id, todoId, payload);
          await refreshProject();
        }}
        onSavePhases={async (phases) => {
          await saveProjectFeaturePhases(entry.id, phases);
          await refreshProject();
        }}
        onReorderPhases={async (phaseIds) => {
          await reorderProjectFeaturePhases(entry.id, phaseIds);
          await refreshProject();
        }}
        onStartRun={startRun}
      />
    );
  } else if (activeTab === "plan") {
    content = (
      <TodosPanel
        projectId={entry.id}
        renderHeader={planHeader("todos")}
        snap={snap}
        config={data.config}
        onCreate={async (payload) => {
          const created = await createProjectTodo(entry.id, payload);
          await refreshProject();
          return created;
        }}
        onUpdate={async (todoId, payload) => {
          await updateProjectTodo(entry.id, todoId, payload);
          await refreshProject();
        }}
        onStartRun={startRun}
      />
    );
  } else if (activeTab === "agents") {
    const agentViewSwitch = (
      <AgentsViewSwitch
        view={currentAgentView}
        views={agentViews(projectModules)}
        waiting={approvals?.length ?? 0}
        onView={(view: AgentView) => setParams({ view: view === "sessions" ? null : view, approval: null, agent: null, run: null })}
      />
    );
    if (currentAgentView === "chat") {
      content = (
        <div className="k-sheetpage">
          {agentViewSwitch}
          <ChatAgentsPanel
            projectId={entry.id}
            profiles={data.config?.agents?.profiles ?? []}
            defaultProfileId={data.config?.agents?.default_profile ?? null}
            agentId={searchParams.get("agent")}
            onOpenAgent={(agentId) => setParams({ agent: agentId })}
            onOpenSession={(sessionId) => setSessionParam(sessionId)}
          />
        </div>
      );
    } else if (currentAgentView === "tasks") {
      content = (
        <div className="k-sheetpage">
          {agentViewSwitch}
          <TasksPanel
            projectId={entry.id}
            openRunId={searchParams.get("run")}
            onOpenRun={(runId) => setParams({ run: runId })}
            onOpenSession={(sessionId) => setSessionParam(sessionId)}
          />
        </div>
      );
    } else if (currentAgentView === "approvals") {
      content = <div className="k-sheetpage">{agentViewSwitch}<ApprovalsPanel projectId={entry.id} focusId={searchParams.get("approval")} onOpenSession={(sessionId) => setSessionParam(sessionId)} /></div>;
    } else if (currentAgentView === "memory") {
      content = <div className="k-sheetpage">{agentViewSwitch}<MemoryPanel projectId={entry.id} onOpenSession={(sessionId) => setSessionParam(sessionId)} /></div>;
    } else {
      content = (
        <AgentsPanel
          projectId={entry.id}
          config={data.config}
          status={snap}
          initialRuns={data.runs}
          onApprovalRequired={showLaunchApproval}
          refreshToken={refreshToken}
          onDataChange={refreshProject}
          renderConfiguration={false}
          header={agentViewSwitch}
          footer={(
            <>
              <TokenUsagePanel
                telemetry={telemetry}
                sessions={sessions}
                onReset={async () => {
                  await resetProjectTelemetry(entry.id);
                  await refreshProject();
                }}
              />
              <ActivityPanel telemetry={telemetry} />
            </>
          )}
        />
      );
    }
  } else if (activeTab === "assets") {
    content = <div className="k-sheetpage"><AssetManagerPanel projectId={entry.id} profiles={data.config?.agents?.profiles ?? []} phases={snap?.feature_phases ?? []} /></div>;
  } else if (activeTab === "reviews") {
    content = <div className="k-sheetpage"><h1 className="k-display-sm">Reviews</h1><ReviewsPanel projectId={entry.id} refreshToken={refreshToken} /></div>;
  } else {
    content = (
      <NowPage
        projectId={entry.id}
        snap={snap}
        config={data.config}
        decisions={data.decisions}
        updates={updates}
        sessions={sessions}
        approvals={approvals}
        environments={environments}
        currentUser={authStatus?.principal?.user ?? null}
        assetsEnabled={isTabEnabled("assets", features, projectModules)}
        usageEnabled={isModuleOn(projectModules, "usage")}
        onOpenSession={(sessionId) => setSessionParam(sessionId)}
        onReviewApproval={(approvalId) => {
          if (approvals?.find((approval) => approval.id === approvalId)?.origin === "launch") showLaunchApproval(approvalId);
          else setParams({ tab: "agents", view: "approvals", approval: approvalId });
        }}
        onStartAgent={() => startAgent()}
        onChanged={refreshProject}
        onApprovalsChanged={() => void loadApprovals()}
      />
    );
  }

  return (
    <div className="k-page--fill">
      <AgentsPanel
        projectId={entry.id}
        config={data.config}
        status={snap}
        initialRuns={data.runs}
        refreshToken={refreshToken}
        onDataChange={refreshProject}
        configurationOnly
      />
      {content}

      {showInfo && (
        <ProjectInfoModal
          paths={data.important_paths}
          onClose={() => {
            setShowInfo(false);
            if (searchParams.get("info") === "1") {
              const next = new URLSearchParams(searchParams);
              next.delete("info");
              setSearchParams(next);
            }
          }}
        />
      )}
      {openSessionId ? (
        <SessionDialog
          key={openSessionId}
          sessionId={openSessionId}
          profiles={data.config?.agents?.profiles ?? []}
          knownSessions={sessions ?? []}
          onClose={() => setSessionParam(null)}
          onOpenSession={(sessionId) => setSessionParam(sessionId)}
          onChanged={() => {
            if (id) listSessions(id).then(setSessions).catch(() => undefined);
            void loadApprovals();
          }}
        />
      ) : null}
      {launchApprovalId ? (
        <LaunchApprovalDialog
          key={launchApprovalId}
          approvalId={launchApprovalId}
          profiles={data.config?.agents?.profiles ?? []}
          defaultProfileId={data.config?.agents?.default_profile ?? null}
          onClose={() => setLaunchApprovalId(null)}
          onOpenSession={(sessionId) => {
            setLaunchApprovalId(null);
            setSessionParam(sessionId);
          }}
          onChanged={() => {
            void loadApprovals();
            void refreshProject();
          }}
        />
      ) : null}
      <ConfigurationDialog
        open={configurationOpen}
        initialTab={(searchParams.get("config") || "general") as ConfigurationTab}
        scope={{ type: "project", id: entry.id, label: entry.name, projectIds: [entry.id] }}
        onClose={() => {
          const next = new URLSearchParams(searchParams);
          next.delete("config");
          setSearchParams(next);
        }}
      />
    </div>
  );
}

const AGENT_VIEW_LABELS: Array<{ id: AgentView; label: string }> = [
  { id: "sessions", label: "Sessions" },
  { id: "chat", label: "Chat agents" },
  { id: "tasks", label: "Tasks" },
  { id: "approvals", label: "Approvals" },
  { id: "memory", label: "Memory" },
];

/** Agents holds sessions, chat agents, tasks, approvals and memory; the switch sits under its heading. */
function AgentsViewSwitch({ view, views, waiting, onView }: { view: AgentView; views: AgentView[]; waiting: number; onView: (view: AgentView) => void }) {
  return (
    <div className="k-pagehead">
      <div className="k-pagehead__text">
        <h1 className="k-display-sm">Agents</h1>
        <div className="plan__switch">
          <div className="k-seg" role="group" aria-label="Agents view">
            {AGENT_VIEW_LABELS.filter((item) => views.includes(item.id)).map((item) => (
              <button key={item.id} type="button" className={`k-seg__btn${view === item.id ? " k-seg__btn--active" : ""}`} aria-pressed={view === item.id} onClick={() => onView(item.id)}>
                {item.label}{item.id === "approvals" && waiting > 0 ? ` ${waiting}` : ""}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
