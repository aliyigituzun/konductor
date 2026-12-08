import type React from "react";
import { useMemo } from "react";
import type { EnvironmentKind, SessionVisibility, TransportKind } from "@konductor/schema";
import type { AdapterInfo } from "../../lib/registry.js";
import type { EnvironmentProviderInfo } from "../../lib/sessions.js";
import { ENVIRONMENT_KINDS, environmentLabel, transportLabel } from "../sessions/timeline.js";
import type { AgentProfile, FeatureItem, FeaturePhase, LaunchMode, PromptPack, TodoItem } from "../../lib/types.js";
import { linkedPhaseIds } from "../../lib/featureFilters.js";
import { describeModel } from "./AgentProfilesPanel.js";
import { PromptPackField } from "./PromptPackField.js";
import { ContextPickerField } from "./ContextPickerField.js";

export interface LaunchDraft {
  profileId: string;
  mode: LaunchMode;
  /** Orchestrator limits as typed; blank falls back to the profile's defaults at launch. */
  maxSubagents: string;
  subagentModel: string;
  slug: string;
  prompt: string;
  packIds: string[];
  /** Phase last used to pre-fill the to-do and feature selections; not sent to the host. */
  phaseId: string;
  todoIds: string[];
  featureItemIds: string[];
  /** "" keeps the host's default environment. */
  environmentKind: EnvironmentKind | "";
  transport: TransportKind | "auto";
  visibility: SessionVisibility;
}

export const MAX_SUBAGENTS_LIMIT = 32;

const MODES: Array<{ id: LaunchMode; label: string }> = [
  { id: "single", label: "Single agent" },
  { id: "orchestrator", label: "Orchestrator" },
];

/** The count as the host will read it, or null when the field is not a usable number. */
export function parseMaxSubagents(value: string): number | null {
  if (!value.trim()) return null;
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 && count <= MAX_SUBAGENTS_LIMIT ? count : null;
}

/** Launch-form values for the orchestrator tab, seeded from the profile's defaults. */
export function orchestrationDefaults(profile: AgentProfile | null): Pick<LaunchDraft, "maxSubagents" | "subagentModel"> {
  return {
    maxSubagents: String(profile?.orchestration?.max_subagents ?? 4),
    subagentModel: profile?.orchestration?.subagent_model ?? "",
  };
}

type LaunchFeature = FeatureItem & { categoryTitle: string };

/**
 * Everything a phase would hand to an agent: its open to-dos (linked through their
 * features) and its unfinished features. Done work is left out on both sides.
 */
export function phaseSelection(phaseId: string, todos: TodoItem[], features: LaunchFeature[]): { todoIds: string[]; featureItemIds: string[] } {
  const phaseIdsByFeature = new Map(features.map((feature) => [feature.id, feature.phase_ids ?? []]));
  return {
    todoIds: todos.filter((todo) => todo.status !== "done" && linkedPhaseIds(todo, phaseIdsByFeature).includes(phaseId)).map((todo) => todo.id),
    featureItemIds: features.filter((feature) => feature.status !== "done" && (feature.phase_ids ?? []).includes(phaseId)).map((feature) => feature.id),
  };
}

interface LaunchAgentFormProps {
  profiles: AgentProfile[];
  promptPacks: PromptPack[];
  phases: FeaturePhase[];
  todos: TodoItem[];
  features: LaunchFeature[];
  adapters: AdapterInfo[];
  draft: LaunchDraft;
  onChange: (draft: LaunchDraft) => void;
  onSubmit: () => void;
  submitting: boolean;
  settingUpAdapter: string | null;
  onSetupAdapter: (adapterId: string) => void;
  onOpenConfiguration: () => void;
  /** Rendered in the section header, next to the profiles shortcut. */
  status?: React.ReactNode;
  /** Session launch options; omitted when the host has no session API. */
  sessionOptions?: {
    providers: EnvironmentProviderInfo[] | null;
    defaultEnvironment: EnvironmentKind | null;
    /** Visibility only matters once people sign in. */
    showVisibility: boolean;
  };
}

/**
 * The one place an agent gets launched.
 *
 * Preflight for the selected profile is shown before the button rather than after
 * the failure: a profile whose binary is missing, or a pane profile with no tmux,
 * cannot start, and saying so up front beats a 400 from the host.
 */
export function LaunchAgentForm({
  profiles,
  promptPacks,
  phases,
  todos,
  features,
  adapters,
  draft,
  onChange,
  onSubmit,
  submitting,
  settingUpAdapter,
  onSetupAdapter,
  onOpenConfiguration,
  status,
  sessionOptions,
}: LaunchAgentFormProps) {
  const profile = profiles.find((item) => item.id === draft.profileId) ?? profiles[0] ?? null;
  const adapter = profile ? adapters.find((item) => item.id === profile.adapter) ?? null : null;
  const blocker = (() => {
    if (!profile) return "No agent profiles configured.";
    if (!adapter) return `Adapter "${profile.adapter}" is not installed.`;
    if (!adapter.installed) return `${adapter.binary} is not on PATH.`;
    if (profile.default_mcp !== false && adapter.setup.supported && !adapter.setup.configured) {
      return `${adapter.title} needs isolated Konductor MCP setup before launch.`;
    }
    if (profile.provider && !adapter.providers.some((item) => item.id === profile.provider)) {
      return `${adapter.title} cannot use provider "${profile.provider}"; edit the profile.`;
    }
    if (draft.mode === "orchestrator" && draft.maxSubagents.trim() && parseMaxSubagents(draft.maxSubagents) === null) {
      return `Max subagents must be 1–${MAX_SUBAGENTS_LIMIT}.`;
    }
    return null;
  })();

  const update = (patch: Partial<LaunchDraft>) => onChange({ ...draft, ...patch });
  // The profile's defaults are copied into the fields, not read through at launch,
  // so what the operator sees is exactly what is sent.
  const selectProfile = (profileId: string) => {
    const next = profiles.find((item) => item.id === profileId) ?? null;
    update({ profileId, ...(draft.mode === "orchestrator" ? orchestrationDefaults(next) : {}) });
  };
  const selectMode = (mode: LaunchMode) => {
    if (mode === draft.mode) return;
    update({ mode, ...(mode === "orchestrator" && !draft.maxSubagents && !draft.subagentModel ? orchestrationDefaults(profile) : {}) });
  };
  const subagentModels = (() => {
    const provider =
      adapter?.providers.find((item) => item.id === profile?.provider) ??
      (profile?.provider ? null : adapter?.providers[0] ?? null);
    return provider?.models ?? [];
  })();
  const selectPhase = (phaseId: string) => update({ phaseId, ...(phaseId ? phaseSelection(phaseId, todos, features) : { todoIds: [], featureItemIds: [] }) });
  const phaseCounts = useMemo(() => new Map(phases.map((phase) => {
    const selection = phaseSelection(phase.id, todos, features);
    return [phase.id, `${selection.todoIds.length} to-do${selection.todoIds.length === 1 ? "" : "s"} · ${selection.featureItemIds.length} feature${selection.featureItemIds.length === 1 ? "" : "s"}`];
  })), [phases, todos, features]);

  return (
    <section className="k-section">
      <div className="k-section__header launch__header">
        <span className="launch__header-start">Launch{status}</span>
        <div className="k-seg launch__mode" role="tablist" aria-label="Launch mode">
          {MODES.map((mode) => (
            <button
              key={mode.id}
              type="button"
              role="tab"
              aria-selected={draft.mode === mode.id}
              className={`k-seg__btn${draft.mode === mode.id ? " k-seg__btn--active" : ""}`}
              onClick={() => selectMode(mode.id)}
            >
              {mode.label}
            </button>
          ))}
        </div>
        <span className="launch__header-end">
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={onOpenConfiguration}>Profiles</button>
        </span>
      </div>
      <div className="k-section__body" style={{ display: "grid", gap: 12 }}>
        {profiles.length > 1 ? (
          <div className="k-field">
            <label className="k-label" htmlFor="launch-profile">Profile</label>
            <select id="launch-profile" className="k-select" value={profile?.id ?? ""} onChange={(event) => selectProfile(event.target.value)}>
              {profiles.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title} · {describeModel(item, adapter)}{item.worktree ? " · worktree" : ""}
                </option>
              ))}
            </select>
          </div>
        ) : profile ? (
          <div className="k-field">
            <span className="k-label">Profile</span>
            <div className="k-input launch__profile" title={`${profile.title} · ${describeModel(profile, adapter)}`}>
              <strong className="k-truncate">{profile.title}</strong>
              <span className="k-row__meta k-truncate">{describeModel(profile, adapter)}{profile.worktree ? " · worktree" : ""}</span>
            </div>
          </div>
        ) : null}

        {draft.mode === "orchestrator" ? (
          <div className="k-field">
            <div className="launch__orchestration">
              <div className="k-field">
                <label className="k-label" htmlFor="launch-max-subagents">Max subagents</label>
                <input
                  id="launch-max-subagents"
                  className="k-input"
                  type="number"
                  min={1}
                  max={MAX_SUBAGENTS_LIMIT}
                  step={1}
                  value={draft.maxSubagents}
                  onChange={(event) => update({ maxSubagents: event.target.value })}
                />
              </div>
              <div className="k-field">
                <label className="k-label" htmlFor="launch-subagent-model">Subagent model</label>
                <input
                  id="launch-subagent-model"
                  className="k-input"
                  list="launch-subagent-model-options"
                  placeholder="same as orchestrator"
                  value={draft.subagentModel}
                  onChange={(event) => update({ subagentModel: event.target.value })}
                  autoComplete="off"
                />
                <datalist id="launch-subagent-model-options">
                  {subagentModels.map((model) => (
                    <option key={model.id} value={model.id}>{model.title ?? model.id}</option>
                  ))}
                </datalist>
              </div>
            </div>
            {adapter ? (
              <span className="k-note">
                {adapter.subagents?.model_env
                  ? <>Sets <code>{adapter.subagents.model_env}</code> for {adapter.title}. The brief carries both limits.</>
                  : <>{adapter.title} declares no subagent model hook; the brief still carries both limits.</>}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="k-field">
          <label className="k-label" htmlFor="launch-slug">Name</label>
          <input id="launch-slug" className="k-input" placeholder="optional, e.g. login-fix" value={draft.slug} onChange={(event) => update({ slug: event.target.value })} />
        </div>

        {sessionOptions ? (
          <SessionLaunchFields
            draft={draft}
            adapter={adapter}
            options={sessionOptions}
            onChange={update}
          />
        ) : null}

        <PromptPackField packs={promptPacks} selected={draft.packIds} onChange={(packIds) => update({ packIds })} />

        {phases.length > 0 && (todos.length > 0 || features.length > 0) ? (
          <div className="k-field">
            <label className="k-label" htmlFor="launch-phase">Phase</label>
            <select id="launch-phase" className="k-select" value={draft.phaseId} onChange={(event) => selectPhase(event.target.value)}>
              <option value="">Select phase</option>
              {phases.map((phase) => (
                <option key={phase.id} value={phase.id}>{phase.title} · {phaseCounts.get(phase.id)}</option>
              ))}
            </select>
            <span className="k-note">Adds the phase’s open to-dos and features.</span>
          </div>
        ) : null}

        <ContextPickerField
          label="To-dos"
          addLabel="Add to-do"
          searchLabel="Search to-dos"
          options={todos.map((todo) => ({ id: todo.id, title: todo.title, detail: `${todo.kind === "asset_request" ? "asset request · " : ""}${todo.status}${todo.related_asset_ids.length ? ` · ${todo.related_asset_ids.length} asset${todo.related_asset_ids.length === 1 ? "" : "s"}` : ""}` }))}
          selected={draft.todoIds}
          onChange={(todoIds) => update({ todoIds })}
          hint="Linked features and assets are included."
        />
        <ContextPickerField
          label="Features"
          addLabel="Add feature"
          searchLabel="Search features"
          options={features.map((feature) => ({ id: feature.id, title: feature.title, detail: `${feature.categoryTitle} · ${feature.status}` }))}
          selected={draft.featureItemIds}
          onChange={(featureItemIds) => update({ featureItemIds })}
          hint="Shared as context, not as work."
        />

        <div className="k-field">
          <label className="k-label" htmlFor="launch-prompt">Task</label>
          <textarea
            id="launch-prompt"
            className="k-textarea"
            placeholder="What should this agent do?"
            value={draft.prompt}
            onChange={(event) => update({ prompt: event.target.value })}
          />
        </div>

        {blocker ? <div className="k-callout k-callout--warning">{blocker}</div> : null}

        {adapter?.setup.supported && !adapter.setup.configured ? (
          <div className="k-actions">
            <button
              type="button"
              className="k-btn k-btn--ghost"
              disabled={submitting || settingUpAdapter !== null}
              onClick={() => onSetupAdapter(adapter.id)}
            >
              {settingUpAdapter === adapter.id ? "Setting up…" : `Set up ${adapter.title}`}
            </button>
            <span className="k-note">
              Uses an isolated Konductor-owned configuration
              {adapter.setup.runtime_package ? ` and can install ${adapter.setup.runtime_package}` : ""}
              {adapter.setup.mcp_package ? ` with ${adapter.setup.mcp_package}` : ""}.
            </span>
          </div>
        ) : adapter?.setup.configured ? (
          <p className="k-note" style={{ margin: 0 }}>
            Konductor MCP setup: <span style={{ color: "var(--success)" }}>ready</span>
          </p>
        ) : null}

        <div className="k-actions">
          <button
            type="button"
            className="k-btn k-btn--primary"
            disabled={submitting || !!blocker || !draft.prompt.trim()}
            onClick={onSubmit}
          >
            {submitting ? "Starting…" : draft.mode === "orchestrator" ? "Start orchestrator" : "Start agent"}
          </button>
        </div>
      </div>
    </section>
  );
}

const TMUX_ONLY_NOTE = "Runs in a terminal";

function SessionLaunchFields({ draft, adapter, options, onChange }: {
  draft: LaunchDraft;
  adapter: AdapterInfo | null;
  options: NonNullable<LaunchAgentFormProps["sessionOptions"]>;
  onChange: (patch: Partial<LaunchDraft>) => void;
}) {
  const providers = new Map((options.providers ?? []).map((provider) => [provider.kind, provider]));
  // Without a provider list every kind is offered; the host validates on launch.
  const kinds = options.providers ? ENVIRONMENT_KINDS.filter((kind) => providers.has(kind)) : ENVIRONMENT_KINDS;
  const defaultKind = options.defaultEnvironment;
  const transports: TransportKind[] = [...(adapter?.transports ?? []).map((item) => item.kind), "tmux"];
  const selected = draft.environmentKind ? providers.get(draft.environmentKind) : undefined;
  return (
    <div className={`launch__session${options.showVisibility ? " launch__session--3" : ""}`}>
      <div className="k-field">
        <label className="k-label" htmlFor="launch-environment">Environment</label>
        <select
          id="launch-environment"
          className="k-select"
          value={draft.environmentKind}
          onChange={(event) => onChange({ environmentKind: event.target.value as EnvironmentKind | "" })}
        >
          <option value="">Default{defaultKind ? ` (${environmentLabel(defaultKind)})` : ""}</option>
          {kinds.map((kind) => {
            const provider = providers.get(kind);
            const unavailable = provider ? !provider.available : false;
            return (
              <option key={kind} value={kind} disabled={unavailable} title={unavailable ? provider?.reason ?? "Unavailable" : undefined}>
                {environmentLabel(kind)}{unavailable ? ` — ${provider?.reason ?? "unavailable"}` : ""}
              </option>
            );
          })}
        </select>
        {selected && !selected.available ? <span className="k-note k-error">{selected.reason ?? "Unavailable"}</span> : null}
      </div>
      <div className="k-field">
        <label className="k-label" htmlFor="launch-transport">Transport</label>
        <select
          id="launch-transport"
          className="k-select"
          value={draft.transport}
          onChange={(event) => onChange({ transport: event.target.value as TransportKind | "auto" })}
          title={transports.length === 1 ? TMUX_ONLY_NOTE : undefined}
        >
          <option value="auto">Auto</option>
          {transports.map((kind) => <option key={kind} value={kind}>{transportLabel(kind)}</option>)}
        </select>
      </div>
      {options.showVisibility ? (
        <div className="k-field">
          <label className="k-label" htmlFor="launch-visibility">Visibility</label>
          <select
            id="launch-visibility"
            className="k-select"
            value={draft.visibility}
            onChange={(event) => onChange({ visibility: event.target.value as SessionVisibility })}
          >
            <option value="project">Project</option>
            <option value="private">Private</option>
          </select>
        </div>
      ) : null}
    </div>
  );
}
