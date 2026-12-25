import type { AdapterInfo } from "../../lib/registry.js";
import type { ProviderConnection } from "../../lib/types.js";
import { providerLabel } from "../../lib/models.js";
import { EnabledState, FormGroup } from "./ConfigLayout.js";

export type ProviderConnectionDraft = {
  title: string;
  endpoint: string;
  kind: "remote_api" | "local_endpoint";
  provider: string;
  compatibleAdapters: string[];
  authEnv: string;
  apiKey: string;
};

export function defaultProviderConnectionDraft(): ProviderConnectionDraft {
  return { title: "", endpoint: "", kind: "remote_api", provider: "", compatibleAdapters: [], authEnv: "", apiKey: "" };
}

interface Props {
  connections: ProviderConnection[];
  adapters: AdapterInfo[];
  draft: ProviderConnectionDraft;
  onDraftChange: (draft: ProviderConnectionDraft) => void;
  onAdd: () => void;
  onToggle: (id: string) => void;
  onDelete: (id: string) => void;
  busy: boolean;
}

/** Connections are configuration records, not a claim that every harness can use an API. */
export function ProviderConnectionsPanel({ connections, adapters, draft, onDraftChange, onAdd, onToggle, onDelete, busy }: Props) {
  const update = (patch: Partial<ProviderConnectionDraft>) => onDraftChange({ ...draft, ...patch });
  const toggleAdapter = (id: string) => update({
    compatibleAdapters: draft.compatibleAdapters.includes(id)
      ? draft.compatibleAdapters.filter((item) => item !== id)
      : [...draft.compatibleAdapters, id],
  });
  // Blank until the harness list arrives, so ids never flash in place of names.
  const harnessTitle = (id: string) => adapters.find((adapter) => adapter.id === id)?.title ?? (adapters.length > 0 ? id : "");
  const providerId = draft.provider.trim();
  const known = new Map(adapters.flatMap((adapter) => adapter.providers).map((provider) => [provider.id, provider]));
  /** Fill in the provider's usual address, unless another was typed. */
  const chooseProvider = (provider: string) => {
    const untouched = !draft.endpoint.trim() || draft.endpoint === known.get(providerId)?.endpoint;
    update({ provider, ...(untouched ? { endpoint: known.get(provider.trim())?.endpoint ?? "" } : {}) });
  };
  const canSave = !busy && Boolean(draft.title.trim() && draft.endpoint.trim() && providerId);
  return (
    <div className="acfg">
      <section className="k-section">
        <div className="k-section__header">Provider connections<span className="k-section__count">{connections.length}</span></div>
        {connections.length === 0 ? <p className="k-empty acfg__empty">No provider connections yet.</p> : (
          <div className="acfg__scroll">
            <table className="k-table k-table--static acfg__table acfg__table--providers">
              <thead><tr><th>Name</th><th>Provider</th><th>Harnesses</th><th>Credential</th><th>Status</th><th aria-label="Actions" /></tr></thead>
              <tbody>{connections.map((connection) => (
                <tr key={connection.id}>
                  <td>
                    <span className="acfg__name">{connection.title}</span>
                    <span className="acfg__sub k-truncate" title={connection.endpoint}>{connection.endpoint}</span>
                  </td>
                  <td>{providerLabel(connection.provider)}</td>
                  <td>{connection.compatible_adapters.length > 0 ? connection.compatible_adapters.map(harnessTitle).filter(Boolean).join(", ") : <span className="k-faint">None</span>}</td>
                  <td>{connection.auth_env ? <code className="acfg__code k-truncate" title={connection.auth_env}>{connection.auth_env}</code> : <span className="k-faint">None</span>}</td>
                  <td><EnabledState on={connection.enabled} /></td>
                  <td>
                    <div className="acfg__actions">
                      <button type="button" className="k-btn k-btn--ghost k-btn--sm acfg__toggle" disabled={busy} onClick={() => onToggle(connection.id)}>{connection.enabled ? "Disable" : "Enable"}</button>
                      <button type="button" className="k-btn k-btn--ghost k-btn--sm k-btn--danger" disabled={busy} onClick={() => onDelete(connection.id)}>Remove</button>
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="k-section">
        <div className="k-section__header">Add a provider connection</div>
        <div className="k-section__body acfg__form">
          <FormGroup title="Connection">
            <div className="k-field"><label className="k-label" htmlFor="provider-title">Name</label><input id="provider-title" className="k-input" value={draft.title} placeholder="Local Ollama" onChange={(event) => update({ title: event.target.value })} /></div>
            <div className="k-field"><label className="k-label" htmlFor="provider-kind">Type</label><select id="provider-kind" className="k-select" value={draft.kind} onChange={(event) => update({ kind: event.target.value as ProviderConnectionDraft["kind"] })}><option value="remote_api">Remote API</option><option value="local_endpoint">Service on this machine</option></select></div>
            <div className="k-field"><label className="k-label" htmlFor="provider-endpoint">Base URL</label><input id="provider-endpoint" className="k-input" value={draft.endpoint} placeholder={draft.kind === "local_endpoint" ? "http://127.0.0.1:11434" : "https://api.example.com/v1"} onChange={(event) => update({ endpoint: event.target.value })} /></div>
            <div className="k-field"><label className="k-label" htmlFor="provider-id">Provider ID</label><input id="provider-id" className="k-input" value={draft.provider} placeholder="ollama" list="provider-ids" onChange={(event) => chooseProvider(event.target.value)} /><datalist id="provider-ids">{[...known.values()].map((provider) => <option key={provider.id} value={provider.id}>{provider.title}</option>)}</datalist></div>
          </FormGroup>
          <FormGroup title="Credential" note="A pasted key is kept in protected storage on the host, not in the project.">
            <div className="k-field"><label className="k-label" htmlFor="provider-key">API key</label><input id="provider-key" className="k-input" type="password" autoComplete="new-password" value={draft.apiKey} placeholder="Paste a key" onChange={(event) => update({ apiKey: event.target.value, authEnv: "" })} /></div>
            <div className="k-field"><label className="k-label" htmlFor="provider-auth">Or an environment variable</label><input id="provider-auth" className="k-input" disabled={Boolean(draft.apiKey)} value={draft.authEnv} placeholder="OLLAMA_API_KEY" onChange={(event) => update({ authEnv: event.target.value })} /></div>
          </FormGroup>
          <FormGroup title="Harnesses" note="A harness works when it lists the provider ID above." layout="checks">
            {adapters.map((adapter) => {
              const supported = adapter.providers.some((provider) => provider.id === providerId);
              return (
                <label className="k-check acfg__harness" key={adapter.id}>
                  <input type="checkbox" checked={draft.compatibleAdapters.includes(adapter.id)} onChange={() => toggleAdapter(adapter.id)} />
                  <span>{adapter.title}</span>
                  {providerId && !supported ? <span className="k-faint">No {providerId}</span> : null}
                </label>
              );
            })}
          </FormGroup>
          <div className="k-actions acfg__submit"><button type="button" className="k-btn k-btn--primary" disabled={!canSave} onClick={onAdd}>Save connection</button></div>
        </div>
      </section>
    </div>
  );
}
