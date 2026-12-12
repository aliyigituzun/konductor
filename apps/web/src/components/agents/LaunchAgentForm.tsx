import type React from "react";
import { useMemo } from "react";
import type { EnforcementLevel, EnvironmentKind, ReasoningEffort, SessionVisibility, TransportKind } from "@konductor/schema";
import { adapterLabel, effortLabel, enforcementLabel } from "../../lib/labels.js";
import { previewPolicy, profileCapabilities } from "./helpers.js";
import type { AdapterInfo } from "../../lib/registry.js";
import type { EnvironmentProviderInfo } from "../../lib/sessions.js";
import { ENVIRONMENT_KINDS, environmentLabel, transportLabel } from "../sessions/timeline.js";
import type { AgentProfile, FeatureItem, FeaturePhase, LaunchMode, PromptPack, ProviderConnection, TodoItem } from "../../lib/types.js";
import { linkedPhaseIds } from "../../lib/featureFilters.js";
import { activeConnection, describeModel, modelName, profileProvider } from "../../lib/models.js";
import { ModelField } from "./ModelField.js";
import { PromptPackField } from "./PromptPackField.js";
import { ContextPickerField } from "./ContextPickerField.js";
import { ChevronRightIcon } from "../icons.js";

export interface LaunchDraft {
  profileId: string;
  mode: LaunchMode;
  /** Orchestrator limits as typed; blank falls back to the profile's defaults at launch. */
  maxSubagents: string;
  subagentModel: string;
  /** Model for this run; blank keeps the profile's. */
  model: string;
  slug: string;
  prompt: string;
  packIds: string[];
  /** Phase last used to pre-fill the to-do and feature selections; not sent to the host. */
  phaseId: string;
  todoIds: string[];
  featureItemIds: string[];
  /** "" keeps the host's default environment. */
  environmentKind: EnvironmentKind | "";
  /** Project repository to work in; "" is the project's own. */
  repositoryId: string;
  transport: TransportKind | "auto";
  visibility: SessionVisibility;
  /** Run overrides; blank keeps the profile's own setting. */
  effort: ReasoningEffort | "";
  maxBudgetUsd: string;
  maxTurns: string;
}

/** Run-override numbers as the host will read them; undefined when blank, null when invalid. */
export function parseRunLimit(value: string, integer: boolean): number | undefined | null {
  if (!value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isInteger(parsed)) || parsed > 10_000) return null;
  return parsed;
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
  projectId: string;
  providerConnections: ProviderConnection[];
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
    /** The project's other repositories; the picker shows only when there are any. */
    repositories?: Array<{ id: string; description: string }>;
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
  projectId,
  providerConnections,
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
  const provider = profile ? profileProvider(profile, adapter) : null;
  const connection = activeConnection(providerConnections, adapter?.id, provider?.id, profile?.provider_connection_id);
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
    if (parseRunLimit(draft.maxBudgetUsd, false) === null) return "Spend limit must be a positive amount up to $10,000.";
    if (parseRunLimit(draft.maxTurns, true) === null) return "Turn limit must be a whole number from 1 to 10,000.";
    return null;
  })();

  // Limits labelled with what will hold them on the transport this launch expects.
  const caps = adapter && profile
    ? profileCapabilities(adapter, {
      transport: draft.transport !== "auto" ? draft.transport : profile.transport,
      environment: draft.environmentKind || profile.environment,
    })
    : null;
  const effectiveBudget = parseRunLimit(draft.maxBudgetUsd, false) ?? profile?.limits?.max_budget_usd ?? null;
  const effectiveTurns = parseRunLimit(draft.maxTurns, true) ?? profile?.limits?.max_turns ?? null;
  const policy = caps ? previewPolicy(caps, {
    max_budget_usd: effectiveBudget,
    max_turns: effectiveTurns,
    max_subagents: draft.mode === "orchestrator" ? parseMaxSubagents(draft.maxSubagents) ?? profile?.orchestration?.max_subagents ?? 4 : null,
  }) : null;

  const update = (patch: Partial<LaunchDraft>) => onChange({ ...draft, ...patch });
  // The profile's defaults are copied into the fields, not read through at launch,
  // so what the operator sees is exactly what is sent.
  const selectProfile = (profileId: string) => {
    const next = profiles.find((item) => item.id === profileId) ?? null;
    // A model picked for one profile means nothing to another provider.
    update({ profileId, model: "", ...(draft.mode === "orchestrator" ? orchestrationDefaults(next) : {}) });
  };
  const selectMode = (mode: LaunchMode) => {
    if (mode === draft.mode) return;
    update({ mode, ...(mode === "orchestrator" && !draft.maxSubagents && !draft.subagentModel ? orchestrationDefaults(profile) : {}) });
  };
  const selectPhase = (phaseId: string) => update({ phaseId, ...(phaseId ? phaseSelection(phaseId, todos, features) : { todoIds: [], featureItemIds: [] }) });
  const phaseCounts = useMemo(() => new Map(phases.map((phase) => {
    const selection = phaseSelection(phase.id, todos, features);
    return [phase.id, `${selection.todoIds.length} to-do${selection.todoIds.length === 1 ? "" : "s"} · ${selection.featureItemIds.length} feature${selection.featureItemIds.length === 1 ? "" : "s"}`];
  })), [phases, todos, features]);

  const optionsSummary = [
    draft.mode === "orchestrator" ? "Orchestrator" : "",
    draft.environmentKind ? environmentLabel(draft.environmentKind) : "",
    draft.transport !== "auto" ? transportLabel(draft.transport) : "",
    draft.packIds.length ? `${draft.packIds.length} prompt pack${draft.packIds.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(", ");

  return (
    <section className="k-section composer" aria-labelledby="composer-title">
      <div className="composer__head">
        <h2 id="composer-title" className="k-title">Start an agent</h2>
        {status}
      </div>
      <textarea
        id="launch-prompt"
        className="k-textarea composer__prompt"
        aria-label="What should an agent do?"
        placeholder="What should an agent do?"
        value={draft.prompt}
        onChange={(event) => update({ prompt: event.target.value })}
      />

      <div className="composer__attach">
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

      </div>

      {profile ? (
        <div className="composer__agent">
          <div className="k-field">
            <label className="k-label" htmlFor="launch-profile">Profile</label>
            <select id="launch-profile" className="k-select" value={profile.id} onChange={(event) => selectProfile(event.target.value)}>
              {profiles.map((item) => {
                const harness = adapters.find((candidate) => candidate.id === item.adapter) ?? null;
                return (
                  <option key={item.id} value={item.id}>
                    {item.title} · {describeModel(item, harness)}{item.worktree ? " · worktree" : ""}
                  </option>
                );
              })}
            </select>
            <span className="k-note">{[adapterLabel(profile.adapter), provider?.title ?? profile.provider, connection?.title].filter(Boolean).join(" · ")}</span>
          </div>
          <ModelField
            id="launch-model"
            label="Model"
            projectId={projectId}
            value={draft.model || profile.model || ""}
            onChange={(model) => update({ model: model === profile.model ? "" : model })}
            provider={provider}
            connection={connection}
            blankLabel={profile.model ? `Profile (${modelName(provider?.models ?? [], profile.model, provider?.id)})` : "Harness default"}
            disabled={caps?.model_selection === "unsupported"}
          />
        </div>
      ) : null}

      <details className="composer__options">
        <summary>
          <ChevronRightIcon className="k-chevron" />
          Options
          {optionsSummary ? <span className="composer__summary">{optionsSummary}</span> : null}
        </summary>
        <div className="composer__options-body">
          <div className="k-actions">
            <div className="k-seg" role="group" aria-label="Launch mode">
              {MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  aria-pressed={draft.mode === mode.id}
                  className={`k-seg__btn${draft.mode === mode.id ? " k-seg__btn--active" : ""}`}
                  onClick={() => selectMode(mode.id)}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={onOpenConfiguration}>Edit profiles</button>
          </div>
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
                  <ModelField
                    id="launch-subagent-model"
                    label="Subagent model"
                    projectId={projectId}
                    value={draft.subagentModel}
                    onChange={(subagentModel) => update({ subagentModel })}
                    provider={provider}
                    connection={connection}
                    blankLabel="Same as orchestrator"
                  />
                </div>
                <LimitTag level={policy?.subagent_enforcement ?? null} />
              </div>
            ) : null}

            <div className="launch__limits">
              <div className="k-field">
                <label className="k-label" htmlFor="launch-effort">Effort</label>
                <select
                  id="launch-effort"
                  className="k-select"
                  value={draft.effort}
                  onChange={(event) => update({ effort: event.target.value as ReasoningEffort | "" })}
                  disabled={!caps || caps.effort_levels.length === 0}
                >
                  <option value="">{profile?.effort ? `Profile (${effortLabel(profile.effort)})` : "Profile default"}</option>
                  {(caps?.effort_levels ?? []).map((level) => <option key={level} value={level}>{effortLabel(level)}</option>)}
                </select>
              </div>
              <div className="k-field">
                <label className="k-label" htmlFor="launch-budget">Spend limit (USD)</label>
                <input
                  id="launch-budget"
                  className="k-input"
                  type="number"
                  min={0.01}
                  step={0.5}
                  placeholder={profile?.limits?.max_budget_usd ? `Profile ($${profile.limits.max_budget_usd})` : "None"}
                  value={draft.maxBudgetUsd}
                  onChange={(event) => update({ maxBudgetUsd: event.target.value })}
                />
                <LimitTag level={policy?.budget_enforcement ?? null} />
              </div>
              <div className="k-field">
                <label className="k-label" htmlFor="launch-turns">Turns per message</label>
                <input
                  id="launch-turns"
                  className="k-input"
                  type="number"
                  min={1}
                  step={1}
                  placeholder={profile?.limits?.max_turns ? `Profile (${profile.limits.max_turns})` : "None"}
                  value={draft.maxTurns}
                  onChange={(event) => update({ maxTurns: event.target.value })}
                />
                <LimitTag level={policy?.turn_enforcement ?? null} />
              </div>
            </div>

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

        </div>
      </details>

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

        <div className="composer__foot">
          <button
            type="button"
            className="k-btn k-btn--primary k-btn--lg"
            disabled={submitting || !!blocker || !draft.prompt.trim()}
            onClick={onSubmit}
          >
            {submitting ? "Starting…" : draft.mode === "orchestrator" ? "Start an orchestrator" : "Start an agent"}
          </button>
        </div>
    </section>
  );
}

const TMUX_ONLY_NOTE = "Runs in a terminal";

function LimitTag({ level }: { level: EnforcementLevel | null }) {
  if (!level) return null;
  const tone = level === "native" || level === "konductor" ? "success" : level === "none" ? "danger" : "warning";
  return <span className={`k-tag k-tag--${tone}`}>{enforcementLabel(level)}</span>;
}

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
  const repositories = options.repositories ?? [];
  return (
    <div className={`launch__session${options.showVisibility ? " launch__session--3" : ""}`}>
      {repositories.length > 0 ? (
        <div className="k-field">
          <label className="k-label" htmlFor="launch-repository">Repository</label>
          <select
            id="launch-repository"
            className="k-select"
            value={draft.repositoryId}
            onChange={(event) => onChange({ repositoryId: event.target.value })}
          >
            <option value="">This project&apos;s repository</option>
            {repositories.map((repo) => (
              <option key={repo.id} value={repo.id} title={repo.description || undefined}>{repo.id}</option>
            ))}
          </select>
        </div>
      ) : null}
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
