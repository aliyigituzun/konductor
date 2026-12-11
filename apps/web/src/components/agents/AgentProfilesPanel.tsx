import { useEffect, useState } from "react";
import { HARNESS_CAPABILITY_KEYS, pinnableTransports, type EnforcementLevel, type EnvironmentKind, type ReasoningEffort, type TransportKind } from "@konductor/schema";
import type { AdapterInfo } from "../../lib/registry.js";
import type { AgentProfile, ProviderConnection } from "../../lib/types.js";
import { activeConnection, automaticConnectionLabel, describeModel } from "../../lib/models.js";
import { ModelField } from "./ModelField.js";
import { FormGroup } from "./ConfigLayout.js";
import {
  capabilityLabel,
  effortLabel,
  enforcementLabel,
  permissionModeLabel,
  supportLabel,
} from "../../lib/labels.js";
import { ENVIRONMENT_KINDS, environmentLabel, transportLabel } from "../sessions/timeline.js";
import {
  MAX_SUBAGENTS_LIMIT,
  adapterManifest,
  draftPreview,
  previewPolicy,
  profileCapabilities,
  profileIssues,
  type ProfileDraft,
} from "./helpers.js";

interface AgentProfilesPanelProps {
  projectId: string;
  profiles: AgentProfile[];
  defaultProfile: string;
  adapters: AdapterInfo[];
  adaptersLoading: boolean;
  adaptersError: string | null;
  draft: ProfileDraft;
  onDraftChange: (draft: ProfileDraft) => void;
  /** Saves the draft: adds a new profile or replaces the one being edited. */
  onAdd: () => void;
  onEdit: (id: string) => void;
  onDuplicate: (id: string) => void;
  onCancelEdit: () => void;
  onDelete: (id: string) => void;
  onSetDefault: (id: string) => void;
  maxConcurrentSessions: number | null;
  onSetMaxConcurrentSessions: (value: number | null) => void;
  busy: boolean;
  providerConnections: ProviderConnection[];
}

const PERMISSION_MODES = ["ask", "accept_edits", "bypass"] as const;

function enforcementTone(level: EnforcementLevel | null): string {
  if (level === "native" || level === "konductor") return "k-tag k-tag--success";
  if (level === "none") return "k-tag k-tag--danger";
  return "k-tag k-tag--warning";
}

function EnforcementTag({ level }: { level: EnforcementLevel | null }) {
  if (!level) return null;
  return <span className={enforcementTone(level)}>{enforcementLabel(level)}</span>;
}

/**
 * Agent profiles: a harness, its provider and model, and the execution policy its
 * runs start with.
 *
 * The harness manifest decides what the pickers offer, and the capability table
 * decides what a limit is worth: every limit carries the level that holds it.
 * The model picker offers the provider's current list and still takes any id, so a
 * model newer than the list can be named.
 */
export function AgentProfilesPanel({
  projectId,
  profiles,
  defaultProfile,
  adapters,
  adaptersLoading,
  adaptersError,
  draft,
  onDraftChange,
  onAdd,
  onEdit,
  onDuplicate,
  onCancelEdit,
  onDelete,
  onSetDefault,
  maxConcurrentSessions,
  onSetMaxConcurrentSessions,
  busy,
  providerConnections,
}: AgentProfilesPanelProps) {
  const update = (patch: Partial<ProfileDraft>) => onDraftChange({ ...draft, ...patch });
  const selectedAdapter = adapters.find((item) => item.id === draft.adapter) ?? null;
  const providers = selectedAdapter?.providers ?? [];
  const boundToOne = providers.length === 1;
  const selectedProvider =
    providers.find((item) => item.id === draft.provider) ?? providers[0] ?? null;
  const compatible = (connection: ProviderConnection, adapterId: string, providerId: string | undefined) =>
    connection.enabled && connection.provider === providerId && connection.compatible_adapters.includes(adapterId);
  const compatibleConnections = providerConnections.filter((connection) =>
    compatible(connection, selectedAdapter?.id ?? "", selectedProvider?.id));

  const connection = activeConnection(providerConnections, selectedAdapter?.id, selectedProvider?.id, draft.provider_connection_id || undefined);

  const pinned = draft.provider_connection_id;
  const pinnedUnavailable = pinned && !compatibleConnections.some((item) => item.id === pinned)
    ? providerConnections.find((item) => item.id === pinned)?.title ?? pinned
    : null;

  const editing = draft.editingId ? profiles.find((item) => item.id === draft.editingId) ?? null : null;
  const preview = draftPreview(draft, profiles);
  const caps = selectedAdapter ? profileCapabilities(selectedAdapter, { transport: draft.transport || undefined, environment: draft.environment || undefined }) : null;
  const issues = preview ? profileIssues(preview, selectedAdapter, providerConnections) : [];
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  const policy = caps ? previewPolicy(caps, {
    max_budget_usd: preview?.limits?.max_budget_usd ?? null,
    max_turns: preview?.limits?.max_turns ?? null,
    max_subagents: preview?.orchestration?.max_subagents ?? null,
  }) : null;
  const mcpSupported = caps ? caps.mcp !== "unsupported" : true;
  const transports: TransportKind[] = selectedAdapter ? pinnableTransports(adapterManifest(selectedAdapter)) : [];

  // A harness or provider change invalidates choices that only made sense for the
  // old one: the connection, the effort level, and a pinned transport.
  const chooseAdapter = (adapterId: string) => {
    const next = adapters.find((item) => item.id === adapterId) ?? null;
    const provider = next?.providers[0]?.id ?? "";
    const nextTransports = next ? pinnableTransports(adapterManifest(next)) : [];
    const keepConnection = providerConnections.some((connection) => connection.id === draft.provider_connection_id && compatible(connection, adapterId, provider));
    update({
      adapter: adapterId,
      provider,
      model: "",
      effort: "",
      provider_connection_id: keepConnection ? draft.provider_connection_id : "",
      transport: draft.transport && nextTransports.includes(draft.transport) ? draft.transport : "",
    });
  };
  const chooseProvider = (providerId: string) => {
    const keepConnection = providerConnections.some((connection) => connection.id === draft.provider_connection_id && compatible(connection, draft.adapter, providerId));
    update({ provider: providerId, model: "", provider_connection_id: keepConnection ? draft.provider_connection_id : "" });
  };
  const chooseTransport = (value: TransportKind | "") => {
    const nextCaps = selectedAdapter ? profileCapabilities(selectedAdapter, { transport: value || undefined, environment: draft.environment || undefined }) : null;
    update({
      transport: value,
      effort: draft.effort && nextCaps?.effort_levels.includes(draft.effort) ? draft.effort : "",
      default_mcp: nextCaps?.mcp === "unsupported" ? false : draft.default_mcp,
    });
  };

  // MCP cannot stay checked on a transport that has none.
  useEffect(() => {
    if (!mcpSupported && draft.default_mcp) onDraftChange({ ...draft, default_mcp: false });
  }, [mcpSupported, draft, onDraftChange]);

  return (
    <div className="acfg">
      <section className="k-section">
        <div className="k-section__header">
          Profiles<span className="k-section__count">{profiles.length}</span>
        </div>
        {profiles.length === 0 ? <p className="k-empty acfg__empty">No profiles yet.</p> : (
          <div className="acfg__scroll">
            <table className="k-table k-table--static acfg__table acfg__table--profiles">
              <thead><tr><th>Name</th><th>Harness</th><th>Model</th><th>Runs in</th><th aria-label="Default" /><th aria-label="Actions" /></tr></thead>
              <tbody>{profiles.map((profile) => {
                const adapter = adapters.find((item) => item.id === profile.adapter) ?? null;
                const rowErrors = adapters.length > 0
                  ? profileIssues(profile, adapter, providerConnections).filter((issue) => issue.severity === "error")
                  : [];
                const problem = adapter && !adapter.installed ? `${adapter.binary} is not installed` : rowErrors[0]?.message;
                const extras = [
                  profile.effort ? effortLabel(profile.effort) : "",
                  profile.limits?.max_budget_usd ? `$${profile.limits.max_budget_usd} per run` : "",
                ].filter(Boolean).join(" · ");
                return (
                  <tr key={profile.id} className={profile.id === draft.editingId ? "acfg__row--editing" : undefined}>
                    <td>
                      <span className="acfg__name">{profile.title}</span>
                      {problem ? <span className="acfg__sub acfg__sub--error">{problem}</span> : null}
                    </td>
                    <td>{adapter ? adapter.title : profile.adapter}</td>
                    <td>
                      {describeModel(profile, adapter)}
                      {extras ? <span className="acfg__sub">{extras}</span> : null}
                    </td>
                    <td>{profile.environment ? environmentLabel(profile.environment) : profile.worktree ? "Own worktree" : "Instance default"}</td>
                    <td>
                      {profile.id === defaultProfile ? <span className="k-tag k-tag--accent">Default</span> : (
                        <button type="button" className="k-btn k-btn--ghost k-btn--sm acfg__cell-btn" disabled={busy} onClick={() => onSetDefault(profile.id)}>Make default</button>
                      )}
                    </td>
                    <td>
                      <div className="acfg__actions">
                        <button type="button" className="k-btn k-btn--ghost k-btn--sm" disabled={busy} onClick={() => onEdit(profile.id)}>Edit</button>
                        <button type="button" className="k-btn k-btn--ghost k-btn--sm" disabled={busy} onClick={() => onDuplicate(profile.id)}>Duplicate</button>
                        <button
                          type="button"
                          className="k-btn k-btn--ghost k-btn--sm k-btn--danger"
                          disabled={busy || profiles.length === 1}
                          onClick={() => onDelete(profile.id)}
                          title={profiles.length === 1 ? "A project needs at least one profile" : undefined}
                        >
                          Remove
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="k-section">
        <div className="k-section__header">{editing ? `Edit ${editing.title}` : "New profile"}</div>
        <div className="k-section__body acfg__form">
          {adaptersLoading ? <p className="k-note prof__flush">Loading harnesses…</p> : null}
          {!adaptersLoading && adapters.length === 0 ? (
            <div className="k-callout k-callout--warning">
              {adaptersError ? "Harnesses could not be loaded. Retry above." : "No agent harnesses are available."}
            </div>
          ) : null}

          <FormGroup title="Harness">
            <div className="k-field">
              <label className="k-label" htmlFor="profile-title">Title</label>
              <input id="profile-title" className="k-input" placeholder="Claude Code (worktree)" value={draft.title} onChange={(event) => update({ title: event.target.value })} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-adapter">Harness</label>
              <select id="profile-adapter" className="k-select" value={draft.adapter} onChange={(event) => chooseAdapter(event.target.value)}>
                {adapters.map((adapter) => (
                  <option key={adapter.id} value={adapter.id}>{adapter.title}{adapter.installed ? "" : " (not installed)"}</option>
                ))}
              </select>
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-provider">Provider</label>
              {boundToOne ? (
                <div className="k-input prof__fixed" title={`${selectedAdapter?.title} only talks to ${providers[0]!.title}`}>
                  {providers[0]!.title}
                  <span className="k-faint">only</span>
                </div>
              ) : (
                <select id="profile-provider" className="k-select" value={selectedProvider?.id ?? ""} onChange={(event) => chooseProvider(event.target.value)}>
                  {providers.map((provider) => (
                    <option key={provider.id} value={provider.id}>{provider.title}</option>
                  ))}
                </select>
              )}
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-provider-connection">Provider connection</label>
              <select
                id="profile-provider-connection"
                className="k-select"
                value={draft.provider_connection_id}
                disabled={compatibleConnections.length === 0 && !draft.provider_connection_id}
                onChange={(event) => update({ provider_connection_id: event.target.value })}
              >
                <option value="">{automaticConnectionLabel(compatibleConnections)}</option>
                {pinnedUnavailable ? <option value={draft.provider_connection_id}>{pinnedUnavailable} (unavailable)</option> : null}
                {compatibleConnections.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
              </select>
            </div>
          </FormGroup>

          <FormGroup title="Model">
            <ModelField
              id="profile-model"
              label="Model"
              projectId={projectId}
              value={draft.model}
              onChange={(model) => update({ model })}
              provider={selectedProvider}
              connection={connection}
              blankLabel="Harness default"
              disabled={caps?.model_selection === "unsupported"}
            />
            <div className="k-field">
              <label className="k-label" htmlFor="profile-effort">Effort</label>
              <select
                id="profile-effort"
                className="k-select"
                value={draft.effort}
                onChange={(event) => update({ effort: event.target.value as ReasoningEffort | "" })}
                disabled={!caps || caps.effort_levels.length === 0}
              >
                <option value="">Harness default</option>
                {(caps?.effort_levels ?? []).map((level) => <option key={level} value={level}>{effortLabel(level)}</option>)}
              </select>
              {caps?.reasoning_effort === "unverified" ? <span className="k-note">Unverified</span> : null}
            </div>
            <ModelField
              id="profile-subagent-model"
              label="Subagent model"
              projectId={projectId}
              value={draft.subagent_model}
              onChange={(subagent_model) => update({ subagent_model })}
              provider={selectedProvider}
              connection={connection}
              blankLabel="Same as orchestrator"
            />
          </FormGroup>

          <FormGroup title="Run">
            <div className="k-field">
              <label className="k-label" htmlFor="profile-environment">Environment</label>
              <select id="profile-environment" className="k-select" value={draft.environment} onChange={(event) => update({ environment: event.target.value as EnvironmentKind | "" })}>
                <option value="">Instance default</option>
                {ENVIRONMENT_KINDS.map((kind) => <option key={kind} value={kind}>{environmentLabel(kind)}</option>)}
              </select>
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-transport">Transport</label>
              <select id="profile-transport" className="k-select" value={draft.transport} onChange={(event) => chooseTransport(event.target.value as TransportKind | "")}>
                <option value="">Automatic{caps ? ` (${transportLabel(caps.transport as TransportKind)})` : ""}</option>
                {transports.map((kind) => <option key={kind} value={kind}>{transportLabel(kind)}</option>)}
              </select>
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-permissions">Tool permissions</label>
              <select
                id="profile-permissions"
                className="k-select"
                value={draft.permission_mode}
                onChange={(event) => update({ permission_mode: event.target.value as ProfileDraft["permission_mode"] })}
                disabled={caps?.permission_prompts === "unsupported"}
              >
                <option value="">Ask</option>
                {PERMISSION_MODES.filter((mode) => mode !== "ask").map((mode) => <option key={mode} value={mode}>{permissionModeLabel(mode)}</option>)}
              </select>
            </div>
          <div className="k-checks acfg__wide">
            <label className="k-check">
              <input type="checkbox" checked={draft.worktree} onChange={(event) => update({ worktree: event.target.checked })} />
              Own git worktree per run
            </label>
            <label className="k-check">
              <input type="checkbox" checked={draft.default_mcp && mcpSupported} disabled={!mcpSupported} onChange={(event) => update({ default_mcp: event.target.checked })} />
              Konductor MCP
              {!mcpSupported ? <span className="k-faint">Not supported</span> : null}
            </label>
          </div>

          </FormGroup>

          <FormGroup title="Limits">
            <div className="k-field">
              <label className="k-label" htmlFor="profile-budget">Spend per run (USD)</label>
              <input id="profile-budget" className="k-input" type="number" min={0.01} step={0.5} placeholder="None" value={draft.max_budget_usd} onChange={(event) => update({ max_budget_usd: event.target.value })} />
              <EnforcementTag level={policy?.budget_enforcement ?? null} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-turns">Turns per message</label>
              <input id="profile-turns" className="k-input" type="number" min={1} step={1} placeholder="None" value={draft.max_turns} onChange={(event) => update({ max_turns: event.target.value })} />
              <EnforcementTag level={policy?.turn_enforcement ?? null} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-max-subagents">Max subagents</label>
              <input
                id="profile-max-subagents"
                className="k-input"
                type="number"
                min={1}
                max={MAX_SUBAGENTS_LIMIT}
                step={1}
                value={draft.max_subagents}
                onChange={(event) => update({ max_subagents: event.target.value })}
              />
              <EnforcementTag level={policy?.subagent_enforcement ?? null} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-brief-tokens">Kickoff brief (tokens)</label>
              <input id="profile-brief-tokens" className="k-input" type="number" min={2000} step={1000} placeholder="32000" value={draft.max_brief_tokens} onChange={(event) => update({ max_brief_tokens: event.target.value })} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="profile-file-tokens">Each attached file (tokens)</label>
              <input id="profile-file-tokens" className="k-input" type="number" min={200} step={500} placeholder="8000" value={draft.max_file_ref_tokens} onChange={(event) => update({ max_file_ref_tokens: event.target.value })} />
            </div>
          </FormGroup>

          <details className="acfg__details">
            <summary>Advanced</summary>
            <div className="k-field-grid">
              <div className="k-field">
                <label className="k-label" htmlFor="profile-binary">Binary</label>
                <input id="profile-binary" className="k-input" placeholder={selectedAdapter?.binary ?? ""} value={draft.binary} onChange={(event) => update({ binary: event.target.value })} />
              </div>
              <div className="k-field">
                <label className="k-label" htmlFor="profile-args">Extra args</label>
                <input id="profile-args" className="k-input" placeholder={`--verbose --name "two words"`} value={draft.args} onChange={(event) => update({ args: event.target.value })} />
              </div>
            </div>
            {selectedAdapter ? (
              <p className="k-note prof__flush">
                <code>{selectedAdapter.launch}</code>
                {selectedAdapter.model_format === "provider/id" && selectedProvider && draft.model.trim()
                  ? <> · <code>--model {selectedProvider.id}/{draft.model.trim()}</code></>
                  : null}
                {!selectedAdapter.verified ? " · flags unverified" : null}
              </p>
            ) : null}
          </details>

          {caps ? (
            <details className="acfg__details">
              <summary>Capabilities · {transportLabel(caps.transport as TransportKind)}</summary>
              <dl className="prof__caps-grid">
                {HARNESS_CAPABILITY_KEYS.map((key) => (
                  <div key={key} className="prof__cap">
                    <dt>{capabilityLabel(key)}</dt>
                    <dd className={`prof__cap--${caps[key]}`}>{supportLabel(caps[key])}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ) : null}

          {errors.length > 0 ? (
            <div className="k-callout k-callout--danger">{errors.map((issue) => issue.message).join("\n")}</div>
          ) : null}
          {warnings.length > 0 ? (
            <div className="k-callout k-callout--warning">{warnings.map((issue) => issue.message).join("\n")}</div>
          ) : null}

          <div className="k-actions acfg__submit">
            <button
              type="button"
              className="k-btn k-btn--primary"
              disabled={busy || adaptersLoading || !draft.title.trim() || !selectedAdapter || errors.length > 0}
              onClick={onAdd}
            >
              {editing ? "Save changes" : "Add profile"}
            </button>
            {draft.editingId ? <button type="button" className="k-btn k-btn--ghost" disabled={busy} onClick={onCancelEdit}>Cancel</button> : null}
          </div>
        </div>
      </section>

      <ConcurrencySection value={maxConcurrentSessions} onSave={onSetMaxConcurrentSessions} busy={busy} />
    </div>
  );
}

/** Project-wide cap on running sessions, held by the host at launch and resume. */
function ConcurrencySection({ value, onSave, busy }: { value: number | null; onSave: (value: number | null) => void; busy: boolean }) {
  const [text, setText] = useState(value ? String(value) : "");
  useEffect(() => setText(value ? String(value) : ""), [value]);
  const parsed = text.trim() ? Number(text) : null;
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= 256);
  const changed = parsed !== value;
  return (
    <section className="k-section">
      <div className="k-section__header">Project limit</div>
      <div className="k-section__body acfg__form">
        <FormGroup title="Running sessions">
          <div className="k-field">
            <label className="k-label" htmlFor="profile-concurrency">At most</label>
            <input id="profile-concurrency" className="k-input" type="number" min={1} max={256} step={1} placeholder="No limit" value={text} onChange={(event) => setText(event.target.value)} />
          </div>
        </FormGroup>
        <div className="k-actions acfg__submit">
          <button type="button" className="k-btn" disabled={busy || !valid || !changed} onClick={() => onSave(parsed)}>Save limit</button>
        </div>
      </div>
    </section>
  );
}
