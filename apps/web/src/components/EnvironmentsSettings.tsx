import { useEffect, useState, type ReactNode } from "react";
import type { EnvironmentKind, EnvironmentProviderSettings, InstanceInfo } from "@konductor/schema";
import { HOST_SCOPE, fetchConfiguration, formatApiError } from "../lib/registry.js";
import {
  fetchEnvironmentProviders,
  saveEnvironmentSettings,
  withEnvironmentDefaults,
  type EnvironmentCredentials,
  type EnvironmentProviderInfo,
} from "../lib/sessions.js";
import { ENVIRONMENT_KINDS, environmentLabel } from "./sessions/timeline.js";
import { CopyButton } from "./agents/CopyButton.js";

/**
 * Configuration › Environments. Always reads and writes the host scope: providers
 * and their credentials belong to the machine that runs the agents, whichever
 * scope the dialog was opened from.
 */
export function EnvironmentsSettings() {
  const [settings, setSettings] = useState<EnvironmentProviderSettings | null>(null);
  const [providers, setProviders] = useState<EnvironmentProviderInfo[] | null>(null);
  const [credentials, setCredentials] = useState<EnvironmentCredentials>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchConfiguration(HOST_SCOPE)
      .then((state) => { if (!cancelled) setSettings(withEnvironmentDefaults(state.settings.environments)); })
      .catch((err: unknown) => { if (!cancelled) setError(formatApiError(err)); });
    fetchEnvironmentProviders()
      .then((next) => { if (!cancelled) setProviders(next); })
      .catch(() => { if (!cancelled) setProviders(null); });
    return () => { cancelled = true; };
  }, []);

  if (!settings) return error ? <div className="k-callout k-callout--danger">{error}</div> : <p className="k-loading">Loading environments…</p>;

  const availability = new Map((providers ?? []).map((provider) => [provider.kind, provider]));
  const patch = <K extends keyof EnvironmentProviderSettings>(key: K, value: Partial<EnvironmentProviderSettings[K]>) =>
    setSettings((current) => current ? { ...current, [key]: { ...(current[key] as object), ...value } } : current);
  const setCredential = (key: keyof EnvironmentCredentials, value: string) =>
    setCredentials((current) => ({ ...current, [key]: value }));

  async function save() {
    if (!settings) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const entered = Object.fromEntries(Object.entries(credentials).filter(([, value]) => value?.trim())) as EnvironmentCredentials;
      const state = await saveEnvironmentSettings(settings, entered);
      setSettings(withEnvironmentDefaults(state.settings.environments));
      setCredentials({});
      setMessage("Environment settings saved.");
      setProviders(await fetchEnvironmentProviders().catch(() => providers));
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cfg__stack">
      <div>
        <h2 className="cfg__heading">Environments</h2>
        <p className="cfg__intro">Where agents run on this host.</p>
      </div>
      {error ? <div className="k-callout k-callout--danger">{error}</div> : null}
      {message ? <div className="k-callout k-callout--success">{message}</div> : null}

      <label className="k-field">
        <span className="k-label">Default environment</span>
        <select
          className="k-select"
          value={settings.default_kind}
          onChange={(event) => setSettings({ ...settings, default_kind: event.target.value as EnvironmentKind })}
        >
          {ENVIRONMENT_KINDS.map((kind) => {
            const provider = availability.get(kind);
            const unavailable = provider ? !provider.available : false;
            return <option key={kind} value={kind} disabled={unavailable}>{environmentLabel(kind)}{unavailable ? ` — ${provider?.reason ?? "unavailable"}` : ""}</option>;
          })}
        </select>
      </label>

      {providers ? (
        <section className="cfg__panel cfg__panel--flush">
          <h3>Availability</h3>
          <div className="cfg__env-list">
            {providers.map((provider) => (
              <div key={provider.kind} className="cfg__env-row">
                <strong>{environmentLabel(provider.kind)}</strong>
                <span className={provider.available ? "cfg__connected" : "k-faint"}>{provider.available ? "Available" : provider.reason ?? "Unavailable"}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <ProviderPanel title="Docker" enabled={settings.docker.enabled} onToggle={(enabled) => patch("docker", { enabled })}>
        <label className="k-field"><span className="k-label">Image</span><input className="k-input k-mono" value={settings.docker.image} onChange={(event) => patch("docker", { image: event.target.value })} /></label>
        <label className="k-field"><span className="k-label">Network</span><input className="k-input k-mono" placeholder="default" value={settings.docker.network ?? ""} onChange={(event) => patch("docker", { network: event.target.value || null })} /></label>
      </ProviderPanel>

      <ProviderPanel title="E2B" enabled={settings.e2b.enabled} onToggle={(enabled) => patch("e2b", { enabled })}>
        <label className="k-field"><span className="k-label">Template</span><input className="k-input k-mono" value={settings.e2b.template ?? ""} onChange={(event) => patch("e2b", { template: event.target.value || null })} /></label>
        <SecretField label="API key" saved={Boolean(settings.e2b.api_key_secret_ref)} value={credentials.e2b ?? ""} onChange={(value) => setCredential("e2b", value)} />
      </ProviderPanel>

      <ProviderPanel title="Daytona" enabled={settings.daytona.enabled} onToggle={(enabled) => patch("daytona", { enabled })}>
        <label className="k-field"><span className="k-label">API URL</span><input className="k-input k-mono" type="url" placeholder="https://app.daytona.io/api" value={settings.daytona.api_url ?? ""} onChange={(event) => patch("daytona", { api_url: event.target.value || null })} /></label>
        <label className="k-field"><span className="k-label">Image</span><input className="k-input k-mono" value={settings.daytona.image ?? ""} onChange={(event) => patch("daytona", { image: event.target.value || null })} /></label>
        <SecretField label="API key" saved={Boolean(settings.daytona.api_key_secret_ref)} value={credentials.daytona ?? ""} onChange={(value) => setCredential("daytona", value)} />
      </ProviderPanel>

      <ProviderPanel title="Modal" enabled={settings.modal.enabled} onToggle={(enabled) => patch("modal", { enabled })}>
        <label className="k-field"><span className="k-label">App name</span><input className="k-input k-mono" value={settings.modal.app_name} onChange={(event) => patch("modal", { app_name: event.target.value })} /></label>
        <label className="k-field"><span className="k-label">Image</span><input className="k-input k-mono" value={settings.modal.image ?? ""} onChange={(event) => patch("modal", { image: event.target.value || null })} /></label>
        <SecretField label="Token" saved={Boolean(settings.modal.token_secret_ref)} value={credentials.modal ?? ""} onChange={(value) => setCredential("modal", value)} />
      </ProviderPanel>

      <ProviderPanel title="Claude Managed Agents" enabled={settings.managed.enabled} onToggle={(enabled) => patch("managed", { enabled })}>
        <SecretField label="Anthropic API key" saved={Boolean(settings.managed.api_key_secret_ref)} value={credentials.managed ?? ""} onChange={(value) => setCredential("managed", value)} />
      </ProviderPanel>

      <ProviderPanel title="Fleet" enabled={settings.fleet.enabled} onToggle={(enabled) => patch("fleet", { enabled })}>
        <label className="k-field"><span className="k-label">Ruler URL</span><input className="k-input k-mono" type="url" placeholder="https://ruler.tailnet.ts.net:7443" value={settings.fleet.ruler_url ?? ""} onChange={(event) => patch("fleet", { ruler_url: event.target.value || null })} /></label>
        <label className="k-field"><span className="k-label">Certificate folder</span><input className="k-input k-mono" placeholder="~/.konductor/fleet" value={settings.fleet.certs_dir ?? ""} onChange={(event) => patch("fleet", { certs_dir: event.target.value || null })} /></label>
        <label className="k-field"><span className="k-label">Machines must have</span><input className="k-input k-mono" placeholder="claude-code, docker" value={settings.fleet.needs.join(", ")} onChange={(event) => patch("fleet", { needs: event.target.value.split(",").map((tag) => tag.trim()).filter(Boolean) })} /></label>
        <label className="k-field"><span className="k-label">Expected session length (minutes)</span><input className="k-input" type="number" min={1} value={settings.fleet.expected_minutes} onChange={(event) => patch("fleet", { expected_minutes: Math.max(1, Number(event.target.value) || 1) })} /></label>
        <label className="k-field"><span className="k-label">Shared machines</span><select className="k-select" value={settings.fleet.allow_shared ? "idle" : "never"} onChange={(event) => patch("fleet", { allow_shared: event.target.value === "idle" })}><option value="idle">Use while idle</option><option value="never">Never</option></select></label>
      </ProviderPanel>

      <section className="cfg__panel">
        <h3>Git access</h3>
        <SecretField label="Deploy token for remote environments" saved={Boolean(settings.git_token_secret_ref)} value={credentials.git_token ?? ""} onChange={(value) => setCredential("git_token", value)} />
      </section>

      <div className="k-actions">
        <span className="k-spacer" />
        <button type="button" className="k-btn k-btn--primary" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save environments"}</button>
      </div>
    </div>
  );
}

function ProviderPanel({ title, enabled, onToggle, children }: {
  title: string;
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  children: ReactNode;
}) {
  return (
    <section className="cfg__panel">
      <label className="cfg__toggle-row cfg__toggle-row--bare">
        <span><strong>{title}</strong></span>
        <input type="checkbox" checked={enabled} onChange={(event) => onToggle(event.target.checked)} />
      </label>
      {enabled ? <div className="k-field-grid">{children}</div> : null}
    </section>
  );
}

/** Write-only: the value is never read back, only whether one is stored. */
function SecretField({ label, saved, value, onChange }: { label: string; saved: boolean; value: string; onChange: (value: string) => void }) {
  return (
    <label className="k-field">
      <span className="k-label">{label}{saved ? <span className="cfg__connected cfg__saved">Saved</span> : null}</span>
      <input
        className="k-input"
        type="password"
        autoComplete="off"
        placeholder={saved ? "Enter a new value to replace" : ""}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

/** Configuration › Remote on a server instance: how members connect. */
export function ServerConnectInfo({ instance, onSetUpAuthentication }: { instance: InstanceInfo; onSetUpAuthentication: () => void }) {
  if (instance.mode !== "server" || !instance.public_url) return null;
  const connect = `konductor connect ${instance.public_url}`;
  const mcp = instance.mcp_url ?? `${instance.public_url.replace(/\/+$/, "")}/mcp`;
  return (
    <section className="cfg__panel">
      <h3>Team server</h3>
      <div className="cfg__command">
        <span>Connect the CLI</span>
        <div className="cfg__copy-line"><code>{connect}</code><CopyButton text={connect} className="k-btn k-btn--sm" /></div>
      </div>
      <div className="cfg__command">
        <span>MCP endpoint</span>
        <div className="cfg__copy-line"><code>{mcp}</code><CopyButton text={mcp} className="k-btn k-btn--sm" /></div>
      </div>
      {!instance.authentication_enabled ? (
        <div className="k-callout">
          Members reach this server without signing in.{" "}
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={onSetUpAuthentication}>Set up authentication</button>
        </div>
      ) : null}
    </section>
  );
}
