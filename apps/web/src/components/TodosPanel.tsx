import React, { useContext, useEffect, useMemo, useState } from "react";
import { TodoGitChips } from "./github/GitHubChips.js";
import { TodoGitPanel } from "./github/TodoGitPanel.js";
import { AppContext } from "../AppContext.js";
import { fetchAssetWorkspace, fetchConfiguration, formatApiError, saveConfigurationUserTodoPins, saveMyTodoPins, type CreateTodoPayload } from "../lib/registry.js";
import { isAssetRequest, linkedPhaseIds } from "../lib/featureFilters.js";
import { useAuth } from "../AuthContext.js";
import type { AgentProfile, AssetBucket, AuthUser, TodoStatus, KonductorConfig, ManagedAsset, RunSummary, StatusSnapshot, TodoItem } from "../lib/types.js";
import { ContextPickerField } from "./agents/ContextPickerField.js";
import { EditTodoDialog } from "./EditTodoDialog.js";
import "./Todos.css";
import { ItemStatusOptions } from "./ItemStatusOptions.js";
import { ChevronRightIcon, ItemStatusIcon } from "./icons.js";
import { ErrorNotice } from "./ErrorNotice.js";

type TodoGroup = { id: string; title: string; todos: TodoItem[]; phaseId?: string };
/** Asset requests are hidden to-dos; the queue shows either plain work or the requests, never mixed. */
type TodoView = "work" | "asset_requests";

export function TodosPanel({ projectId, snap, config, onCreate, onUpdate, onStartRun, renderHeader }: {
  projectId: string;
  /** The Plan tab's header; receives this view's own switch. */
  renderHeader?: (controls: React.ReactNode) => React.ReactNode;
  snap: StatusSnapshot | null;
  config: KonductorConfig | null;
  onCreate: (payload: CreateTodoPayload) => Promise<{ todo_id: string; feature_item_id: string | null }>;
  onUpdate: (todoId: string, payload: { title?: string; description?: string; status?: TodoStatus; related_feature_item_ids?: string[]; related_phase_ids?: string[]; related_asset_ids?: string[]; imminent?: boolean; requires_manual_check?: boolean; check_notes?: string }) => Promise<void>;
  /** Null when the launch waits for approval first. */
  onStartRun: (payload: { todo_id: string; profile_id: string; prompt_packs: string[]; prompt: string }) => Promise<RunSummary | null>;
}) {
  const features = useMemo(
    () => (snap?.features ?? []).flatMap((category) => category.items.map((item) => ({ ...item, category: category.title }))),
    [snap],
  );
  const phases = snap?.feature_phases ?? [];
  const allTodos = snap?.todos ?? [];
  const [view, setView] = useState<TodoView>("work");
  const todos = useMemo(() => allTodos.filter((todo) => isAssetRequest(todo) === (view === "asset_requests")), [allTodos, view]);
  const openRequestCount = allTodos.filter((todo) => isAssetRequest(todo) && todo.status !== "done").length;
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<TodoStatus>("todo");
  const [relatedFeatureIds, setRelatedFeatureIds] = useState<string[]>([]);
  const [relatedAssetIds, setRelatedAssetIds] = useState<string[]>([]);
  const [assets, setAssets] = useState<ManagedAsset[]>([]);
  const [buckets, setBuckets] = useState<AssetBucket[]>([]);
  const [imminent, setImminent] = useState(false);
  const [requiresCheck, setRequiresCheck] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTodoId, setSelectedTodoId] = useState<string | null>(null);
  const [editingTodoId, setEditingTodoId] = useState<string | null>(null);
  const [agentProfileId, setAgentProfileId] = useState(config?.agents?.default_profile ?? "");
  const [agentPrompt, setAgentPrompt] = useState("");
  const [agentStarting, setAgentStarting] = useState(false);
  const [agentMessage, setAgentMessage] = useState<string | null>(null);
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [userId, setUserId] = useState("");
  const [savingPins, setSavingPins] = useState(false);
  const { status: authStatus, refresh: refreshAuth } = useAuth();
  const { activeProfile } = useContext(AppContext);
  const userScope = useMemo(
    () => ({ type: "project_space" as const, id: activeProfile.id, label: "project space", projectIds: [projectId] }),
    [projectId, activeProfile.id],
  );
  const sessionUser = authStatus?.principal?.user ?? null;
  const activeUser = sessionUser ?? users.find((user) => user.id === userId) ?? null;
  const pinnedPhaseIds = activeUser?.pinned_todo_phase_ids ?? [];
  const profiles: AgentProfile[] = config?.agents?.profiles ?? [];
  const packs = config?.agents?.prompt_packs ?? [];
  const selectedTodo = allTodos.find((todo) => todo.id === selectedTodoId) ?? null;
  const editingTodo = allTodos.find((todo) => todo.id === editingTodoId) ?? null;
  const phaseIdsByFeature = useMemo(
    () => new Map(features.map((feature) => [feature.id, feature.phase_ids ?? []])),
    [features],
  );
  const groups = useMemo<TodoGroup[]>(() => {
    const imminentTodos = todos.filter((todo) => todo.imminent);
    const normalTodos = todos.filter((todo) => !todo.imminent);
    const orderedPhases = [...phases].sort((a, b) => Number(pinnedPhaseIds.includes(b.id)) - Number(pinnedPhaseIds.includes(a.id)));
    const phaseGroups = orderedPhases.map((phase) => ({
      id: `phase-${phase.id}`,
      title: phase.title,
      phaseId: phase.id,
      todos: normalTodos.filter((todo) => linkedPhaseIds(todo, phaseIdsByFeature).includes(phase.id)),
    }));
    const assigned = new Set(phaseGroups.flatMap((group) => group.todos.map((todo) => todo.id)));
    return [
      { id: "imminent", title: "Imminent", todos: imminentTodos },
      ...phaseGroups,
      { id: "unscheduled", title: "Unscheduled", todos: normalTodos.filter((todo) => !assigned.has(todo.id)) },
    ];
  }, [pinnedPhaseIds, phaseIdsByFeature, phases, todos]);

  useEffect(() => {
    setAgentProfileId(config?.agents?.default_profile ?? profiles[0]?.id ?? "");
  }, [config, profiles]);
  useEffect(() => {
    if (selectedTodoId && !todos.some((todo) => todo.id === selectedTodoId)) setSelectedTodoId(null);
  }, [selectedTodoId, todos]);
  useEffect(() => {
    if (editingTodoId && !todos.some((todo) => todo.id === editingTodoId)) setEditingTodoId(null);
  }, [editingTodoId, todos]);
  useEffect(() => {
    let cancelled = false;
    void fetchAssetWorkspace(projectId)
      .then(({ library }) => { if (!cancelled) { setAssets(library.assets); setBuckets(library.buckets); } })
      .catch(() => { if (!cancelled) { setAssets([]); setBuckets([]); } });
    return () => { cancelled = true; };
  }, [projectId]);
  useEffect(() => {
    let cancelled = false;
    void fetchConfiguration(userScope)
      .then((state) => {
        if (cancelled) return;
        const active = state.users.filter((user) => user.status === "active");
        setUsers(active);
        const saved = localStorage.getItem(`konductor-todos-user:${projectId}`);
        setUserId(active.some((user) => user.id === saved) ? saved! : (active.find((user) => user.role === "admin")?.id ?? active[0]?.id ?? ""));
      })
      .catch(() => { if (!cancelled) setUsers([]); });
    return () => { cancelled = true; };
  }, [projectId, userScope]);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await onCreate({
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        status,
        imminent,
        requires_manual_check: requiresCheck,
        related_feature_item_ids: relatedFeatureIds,
        related_asset_ids: relatedAssetIds,
        creates_feature: false,
      });
      setTitle("");
      setDescription("");
      setStatus("todo");
      setImminent(false);
      setRequiresCheck(false);
      setRelatedFeatureIds([]);
      setRelatedAssetIds([]);
    } catch (caught) {
      setError(formatApiError(caught));
    } finally {
      setSaving(false);
    }
  }

  async function togglePin(phase: string) {
    if (!activeUser) return;
    const next = pinnedPhaseIds.includes(phase) ? pinnedPhaseIds.filter((id) => id !== phase) : [...pinnedPhaseIds, phase];
    setSavingPins(true);
    try {
      if (sessionUser) {
        await saveMyTodoPins(next);
        await refreshAuth();
      } else {
        const state = await saveConfigurationUserTodoPins(userScope, activeUser.id, next);
        setUsers(state.users.filter((user) => user.status === "active"));
      }
    } catch (caught) {
      setError(formatApiError(caught));
    } finally {
      setSavingPins(false);
    }
  }

  async function startAgent() {
    if (!selectedTodo || !agentPrompt.trim() || !agentProfileId) return;
    setAgentStarting(true);
    setError(null);
    setAgentMessage(null);
    try {
      const run = await onStartRun({
        todo_id: selectedTodo.id,
        profile_id: agentProfileId,
        prompt_packs: packs.slice(0, 1).map((pack) => pack.id),
        prompt: agentPrompt,
      });
      setAgentPrompt("");
      setAgentMessage(run ? `Started ${run.slug}` : "Waiting for approval");
    } catch (caught) {
      setError(formatApiError(caught));
    } finally {
      setAgentStarting(false);
    }
  }

  return (
    <div className="td k-page">
      {renderHeader ? renderHeader(
        <div className="k-seg td__view" aria-label="View">
          <button type="button" className={`k-seg__btn${view === "work" ? " k-seg__btn--active" : ""}`} aria-pressed={view === "work"} onClick={() => setView("work")}>Work</button>
          <button type="button" className={`k-seg__btn${view === "asset_requests" ? " k-seg__btn--active" : ""}`} aria-pressed={view === "asset_requests"} onClick={() => setView("asset_requests")}>Asset requests{openRequestCount ? <span className="k-count">{openRequestCount}</span> : null}</button>
        </div>
      ) : (
        <div className="td__intro">
          <h1>To-dos</h1>
        <div className="k-seg td__view" aria-label="View">
          <button type="button" className={`k-seg__btn${view === "work" ? " k-seg__btn--active" : ""}`} aria-pressed={view === "work"} onClick={() => setView("work")}>To-dos</button>
          <button type="button" className={`k-seg__btn${view === "asset_requests" ? " k-seg__btn--active" : ""}`} aria-pressed={view === "asset_requests"} onClick={() => setView("asset_requests")}>Asset requests{openRequestCount ? <span className="k-count">{openRequestCount}</span> : null}</button>
        </div>
        </div>
      )}
      <div className="td__layout">
        <div className="td__groups">
          {groups.map((group) => (
            <details key={group.id} className="k-section td__group" open>
              <summary className="k-section__header td__group-summary">
                <ChevronRightIcon className="td__chevron" /><span>{group.title}</span><span className="k-count">{group.todos.length}</span><span className="k-spacer" />
                {group.phaseId ? <button type="button" className={`k-btn k-btn--ghost k-btn--sm td__pin${pinnedPhaseIds.includes(group.phaseId) ? " td__pin--active" : ""}`} disabled={!activeUser || savingPins} onClick={(event) => { event.preventDefault(); void togglePin(group.phaseId!); }}>{pinnedPhaseIds.includes(group.phaseId) ? "Pinned" : "Pin"}</button> : null}
              </summary>
              <div className="td__group-list">
                {group.todos.length ? group.todos.map((todo) => (
                  <article key={todo.id} className={`td__todo${selectedTodoId === todo.id ? " td__todo--active" : ""}`}>
                    <button type="button" className="td__todo-select" onClick={() => setSelectedTodoId(todo.id)}>
                      <ItemStatusIcon status={todo.status} />
                      <span><strong>{todo.title}</strong>{todo.description ? <small>{todo.description}</small> : null}{config?.github?.repo ? <TodoGitChips status={todo.status} git={todo.git} /> : null}</span>
                    </button>
                    <div className="td__todo-actions">
                      <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setEditingTodoId(todo.id)}>Edit</button>
                      <select aria-label={`${todo.title} status`} className="k-select td__status" value={todo.status} onChange={(event) => { void onUpdate(todo.id, { status: event.target.value as TodoStatus }); }}>
                        <ItemStatusOptions todo />
                      </select>
                    </div>
                  </article>
                )) : <p className="k-empty td__empty">{view === "work" ? "No to-dos here." : "No asset requests here."}</p>}
              </div>
            </details>
          ))}
        </div>
        <aside className="td__side">
          <section className="k-section"><div className="k-section__header">Start agent</div><div className="k-section__body td__form">
            {!selectedTodo ? <p className="k-empty" style={{ padding: 0 }}>Select a to-do on the left.</p> : <>
              <div className="td__selected"><ItemStatusIcon status={selectedTodo.status} /><strong>{selectedTodo.title}</strong></div>
              {selectedTodo.requires_manual_check ? <p className="k-note">{selectedTodo.check_notes ? `To check: ${selectedTodo.check_notes}` : "Needs a manual check before it is done."}</p> : null}
              {/* An empty update reloads the project, picking up the branch the panel just started. */}
              {config?.github?.repo ? <TodoGitPanel projectId={projectId} todo={selectedTodo} onChanged={() => void onUpdate(selectedTodo.id, {})} /> : null}
              <div className="k-field"><label className="k-label" htmlFor="td-agent-profile">Profile</label><select id="td-agent-profile" className="k-select" value={agentProfileId} onChange={(event) => setAgentProfileId(event.target.value)}>{profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.title}</option>)}</select></div>
              <div className="k-field"><label className="k-label" htmlFor="td-agent-prompt">Task</label><textarea id="td-agent-prompt" className="k-textarea" value={agentPrompt} onChange={(event) => setAgentPrompt(event.target.value)} placeholder="What should the agent do?" /></div>
              <button type="button" className="k-btn k-btn--primary k-btn--block" disabled={agentStarting || !agentPrompt.trim() || !agentProfileId} onClick={() => void startAgent()}>{agentStarting ? "Starting…" : "Start agent"}</button>
              {agentMessage ? <p className="k-note">{agentMessage}</p> : null}
            </>}
          </div></section>
          {!sessionUser && activeUser?.role === "admin" ? <section className="k-section"><div className="k-section__header">To-do view</div><div className="k-section__body td__form"><div className="k-field"><label className="k-label" htmlFor="td-user">To-dos for</label><select id="td-user" className="k-select" value={userId} disabled={!users.length} onChange={(event) => { setUserId(event.target.value); localStorage.setItem(`konductor-todos-user:${projectId}`, event.target.value); }}><option value="">{users.length ? "Choose user" : "No project users"}</option>{users.map((user) => <option key={user.id} value={user.id}>{user.display_name}</option>)}</select></div></div></section> : null}
          {view === "asset_requests" ? <section className="k-section"><div className="k-section__header">New request</div><div className="k-section__body"><p className="k-note" style={{ margin: 0 }}>Raise requests from the Assets tab.</p></div></section> : <details className="k-section td__new">
            <summary className="k-section__header td__group-summary"><ChevronRightIcon className="td__chevron" />New to-do</summary>
            <form className="k-section__body td__form" onSubmit={(event) => { void create(event); }}>
              <div className="k-field"><label className="k-label" htmlFor="td-title">Title</label><input id="td-title" className="k-input" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What needs attention?" /></div>
              <div className="k-field"><label className="k-label" htmlFor="td-description">Description</label><textarea id="td-description" className="k-textarea" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Optional context" /></div>
              <div className="td__form-grid"><div className="k-field"><label className="k-label" htmlFor="td-status">Status</label><select id="td-status" className="k-select" value={status} onChange={(event) => setStatus(event.target.value as TodoStatus)}><ItemStatusOptions todo /></select></div><label className="td__check"><input type="checkbox" checked={imminent} onChange={(event) => setImminent(event.target.checked)} /> Imminent</label><label className="td__check"><input type="checkbox" checked={requiresCheck} onChange={(event) => setRequiresCheck(event.target.checked)} /> Needs a manual check</label></div>
              <ContextPickerField label="Related features" addLabel="Add feature" searchLabel="Search features" options={features.map((feature) => ({ id: feature.id, title: feature.title, detail: `${feature.category} · ${feature.status}` }))} selected={relatedFeatureIds} onChange={setRelatedFeatureIds} />
              <ContextPickerField label="Related assets" addLabel="Add asset" searchLabel="Search assets" options={assets.map((asset) => { const bucket = buckets.find((entry) => entry.id === asset.bucket_id); return { id: asset.id, title: asset.name, ...(bucket ? { detail: bucket.title } : {}) }; })} selected={relatedAssetIds} onChange={setRelatedAssetIds} />
              <ErrorNotice error={error} />
              <button className="k-btn k-btn--primary" disabled={saving || !title.trim()}>{saving ? "Adding…" : "Add to-do"}</button>
            </form>
          </details>}
        </aside>
      </div>
      {editingTodo ? <EditTodoDialog todo={editingTodo} features={features} phases={phases} assets={assets} buckets={buckets} onClose={() => setEditingTodoId(null)} onSave={async (payload) => { await onUpdate(editingTodo.id, payload); setEditingTodoId(null); }} /> : null}
    </div>
  );
}
