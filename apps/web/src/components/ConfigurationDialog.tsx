import { useContext, useEffect, useMemo, useState } from "react";
import {
  createConfigurationToken,
  createConfigurationUser,
  connectGitHub,
  disconnectGitHub,
  fetchConfiguration,
  fetchConfigurationTokens,
  fetchHostPortSettings,
  fetchProjectModules,
  fetchRegistry,
  formatApiError,
  saveHostFeatureFlags,
  saveHostPortSettings,
  setProjectModuleEnabled,
  type ProjectModuleEntry,
  revokeConfigurationToken,
  saveAuthenticationEnabled,
  saveConfigurationUserPermissionSets,
  setConfigurationUserStatus,
  removeConfigurationUser,
  saveGeneralConfiguration,
  saveRemoteConfiguration,
  type ConfigurationScope,
} from "../lib/registry.js";
import type {
  AccessTokenSummary,
  ConfigurationScopeType,
  ConfigurationState,
  FeatureFlags,
  PortSettings,
  Registry,
  RemoteAccessSettings,
  ThemePreference,
  TokenRole,
  UserPermissionSet,
} from "../lib/types.js";
import { useAuth } from "../AuthContext.js";
import { GitHubSettings } from "./github/GitHubSettings.js";
import { PermissionSetsEditor, permissionSetErrors, summarizePermissionSets } from "./PermissionSetsEditor.js";
import { UserAvatar } from "./UserAvatar.js";
import "./ConfigurationDialog.css";
import { ModalBackdrop } from "./ModalBackdrop.js";
import { XIcon } from "./icons.js";
import { SshAccessSettings } from "./SshAccessSettings.js";
import { EnvironmentsSettings, ServerConnectInfo } from "./EnvironmentsSettings.js";
import { fetchInstanceInfo } from "../lib/instance.js";
import { authUserRemovalBlock, type AuthUser, type InstanceInfo, type ModuleId } from "@konductor/schema";
import { AppContext } from "../AppContext.js";
import { RepositoriesSettings } from "./RepositoriesSettings.js";

export type ConfigurationTab = "general" | "integrations" | "remote" | "ports" | "environments" | "features" | "modules" | "repositories" | "tokens" | "auth";

/** Remote access, ports, features, and authentication are Project Space concerns; a project only sees its own settings. */
const TABS: Array<{ id: ConfigurationTab; label: string; note: string; scopes: ConfigurationScopeType[] }> = [
  { id: "general", label: "General", note: "Appearance", scopes: ["project", "project_space", "host"] },
  { id: "integrations", label: "Integrations", note: "Connected services", scopes: ["project", "project_space", "host"] },
  { id: "remote", label: "Remote", note: "SSH and forwarding", scopes: ["project_space", "host"] },
  { id: "ports", label: "Ports", note: "Host machine", scopes: ["project_space", "host"] },
  { id: "environments", label: "Environments", note: "Host machine", scopes: ["project_space", "host"] },
  { id: "features", label: "Features", note: "Dashboard tabs", scopes: ["host"] },
  { id: "modules", label: "Modules", note: "Optional areas", scopes: ["project"] },
  { id: "repositories", label: "Repositories", note: "Code this project spans", scopes: ["project"] },
  { id: "tokens", label: "Access tokens", note: "Agent credentials", scopes: ["project", "project_space", "host"] },
  { id: "auth", label: "Authentication", note: "Users and access", scopes: ["project_space", "host"] },
];

const FEATURE_TOGGLES: Array<{ key: keyof FeatureFlags; title: string; help: string }> = [
  { key: "asset_manager_enabled", title: "Asset manager", help: "Shows the Assets tab on every project." },
  { key: "docs_manager_enabled", title: "Docs / wiki manager", help: "Shows the Project Details tab on every project." },
  { key: "customer_endpoint_enabled", title: "Customer endpoint", help: "Shows the Reviews tab and enables customer review links." },
];


const TOKEN_ROLE_HELP: Record<Exclude<TokenRole, "custom">, string> = {
  observer: "Read project state, runs, assets, and files.",
  contributor: "Observer access plus status, update, and asset writes.",
  operator: "Contributor access plus run control, file writes, configuration, audit, and token visibility.",
  administrator: "Every capability, including creating and revoking tokens.",
};

function applyTheme(theme: ThemePreference): void {
  if (theme === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = theme;
  localStorage.setItem("konductor-theme", theme);
}

function tokenState(token: AccessTokenSummary): "active" | "expired" | "revoked" {
  if (token.revoked_at) return "revoked";
  if (token.expires_at && Date.parse(token.expires_at) <= Date.now()) return "expired";
  return "active";
}

const TOKEN_STATE_LABEL = { active: "Active", expired: "Expired", revoked: "Revoked" } as const;

function formatDate(value: string | null): string {
  if (!value) return "Never";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));
}

function defaultRemote(): RemoteAccessSettings {
  return {
    enabled: false,
    transport: "ssh_reverse_tunnel",
    ssh_host: "",
    ssh_user: "",
    local_host: "127.0.0.1",
    local_port: 4096,
    remote_port: 4096,
  };
}

interface Props {
  open: boolean;
  scope: ConfigurationScope;
  initialTab?: ConfigurationTab;
  onClose: () => void;
}

export function ConfigurationDialog({ open, scope, initialTab = "general", onClose }: Props) {
  const tabs = useMemo(() => TABS.filter((item) => item.scopes.includes(scope.type)), [scope.type]);
  const [tab, setTab] = useState<ConfigurationTab>(initialTab);
  const [state, setState] = useState<ConfigurationState | null>(null);
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [tokens, setTokens] = useState<AccessTokenSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const { refresh: refreshAuth, status: auth } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);

  const [remote, setRemote] = useState<RemoteAccessSettings>(defaultRemote);
  const [tokenName, setTokenName] = useState("");
  const [tokenRole, setTokenRole] = useState<TokenRole>("contributor");
  const [tokenProjects, setTokenProjects] = useState<string[]>(scope.projectIds);
  const [tokenLifetime, setTokenLifetime] = useState("30");
  const [userName, setUserName] = useState("");
  const [userEmail, setUserEmail] = useState("");
  const [userPassword, setUserPassword] = useState("");
  const [userRole, setUserRole] = useState<"admin" | "member">("member");
  const [userSets, setUserSets] = useState<UserPermissionSet[]>([]);
  // Which member's sets are being edited in the user list, and the draft for them.
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editingSets, setEditingSets] = useState<UserPermissionSet[]>([]);
  // Why the user last asked to be removed has to stay, shown under their row.
  const [removalNotice, setRemovalNotice] = useState<{ userId: string; message: string } | null>(null);
  const [githubToken, setGithubToken] = useState("");
  // Port reservations belong to the machine, not the scope, so they load and save separately.
  const [ports, setPorts] = useState<PortSettings | null>(null);
  // Modules live in that project's konductor.config.json, not the scope's ConfigurationState.
  const [projectModules, setProjectModuleList] = useState<ProjectModuleEntry[] | null>(null);
  const { setProjectModules } = useContext(AppContext);
  const [instance, setInstance] = useState<InstanceInfo | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(tabs.some((item) => item.id === initialTab) ? initialTab : "general");
    setError(null);
    setMessage(null);
    setIssuedToken(null);
    setTokenProjects(scope.projectIds);
    setEditingUserId(null);
    setRemovalNotice(null);
    setProjectModuleList(null);
    let cancelled = false;
    void Promise.all([
      fetchConfiguration(scope),
      fetchRegistry(),
      fetchConfigurationTokens(scope),
      fetchHostPortSettings(),
    ]).then(([nextState, nextRegistry, nextTokens, nextPorts]) => {
      if (cancelled) return;
      setState(nextState);
      setRemote(nextState.settings.remote);
      setRegistry(nextRegistry);
      setTokens(nextTokens);
      setPorts(nextPorts);
    }).catch((nextError: unknown) => {
      if (!cancelled) setError(formatApiError(nextError));
    });
    void fetchInstanceInfo().then((next) => { if (!cancelled) setInstance(next); });
    if (scope.type === "project") {
      void fetchProjectModules(scope.id).then((next) => {
        if (!cancelled) setProjectModuleList(next);
      }).catch((nextError: unknown) => {
        if (!cancelled) setError(formatApiError(nextError));
      });
    }
    return () => { cancelled = true; };
  }, [open, scope.type, scope.id, scope.projectIds.join(","), initialTab]);

  const tunnelCommand = useMemo(() => {
    const destination = `${remote.ssh_user ? `${remote.ssh_user}@` : ""}${remote.ssh_host || "your-server"}`;
    return `ssh -N -R ${remote.remote_port}:${remote.local_host}:${remote.local_port} ${destination}`;
  }, [remote]);

  if (!open) return null;

  async function mutate(work: () => Promise<ConfigurationState>, success: string) {
    setBusy(true);
    setRemovalNotice(null);
    setError(null);
    setMessage(null);
    try {
      const next = await work();
      setState(next);
      setRemote(next.settings.remote);
      setMessage(success);
    } catch (nextError) {
      setError(formatApiError(nextError));
    } finally {
      setBusy(false);
    }
  }

  async function savePorts() {
    if (!ports) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setPorts(await saveHostPortSettings(ports));
      setMessage("Port settings saved for this machine.");
    } catch (nextError) {
      setError(formatApiError(nextError));
    } finally {
      setBusy(false);
    }
  }

  function updateReserved(index: number, patch: Partial<PortSettings["reserved"][number]>) {
    setPorts((current) => current ? {
      ...current,
      reserved: current.reserved.map((range, i) => i === index ? { ...range, ...patch } : range),
    } : current);
  }

  async function saveFeatureFlag(key: keyof FeatureFlags, checked: boolean) {
    if (!state) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await saveHostFeatureFlags({ ...state.settings.features, [key]: checked });
      setState({ ...state, settings: { ...state.settings, features: saved } });
      setMessage("Feature settings saved.");
    } catch (nextError) {
      setError(formatApiError(nextError));
    } finally {
      setBusy(false);
    }
  }

  async function switchModule(id: ModuleId, enabled: boolean) {
    if (!projectModules || scope.type !== "project") return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await setProjectModuleEnabled(scope.id, id, enabled);
      const next = projectModules.map((entry) => (entry.id === id ? saved : entry));
      setProjectModuleList(next);
      // The header's tabs and the Now page follow at once.
      setProjectModules(Object.fromEntries(next.map((entry) => [entry.id, { enabled: entry.enabled, settings: entry.settings }])));
      setMessage(`${saved.name} is ${enabled ? "on" : "off"}.`);
    } catch (nextError) {
      setError(formatApiError(nextError));
    } finally {
      setBusy(false);
    }
  }

  async function saveTheme(theme: ThemePreference) {
    applyTheme(theme);
    await mutate(() => saveGeneralConfiguration(scope, theme), "Appearance updated.");
  }

  async function createToken() {
    if (!tokenName.trim() || tokenProjects.length === 0) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const expiresAt = tokenLifetime === "never"
        ? null
        : new Date(Date.now() + Number(tokenLifetime) * 86_400_000).toISOString();
      const issued = await createConfigurationToken(scope, {
        name: tokenName.trim(),
        project_ids: tokenProjects,
        role: tokenRole,
        expires_at: expiresAt,
      });
      setTokens((current) => [issued.record, ...current.filter((item) => item.id !== issued.record.id)]);
      setIssuedToken(issued.token);
      setTokenName("");
      setMessage("Access token created. Copy it before leaving this tab.");
    } catch (nextError) {
      setError(formatApiError(nextError));
    } finally {
      setBusy(false);
    }
  }

  async function revokeToken(token: AccessTokenSummary) {
    if (!window.confirm(`Revoke "${token.name}"? Agents using it will lose access immediately.`)) return;
    setBusy(true);
    setError(null);
    try {
      const revoked = await revokeConfigurationToken(token.id);
      setTokens((current) => current.map((item) => item.id === revoked.id ? revoked : item));
      setMessage(`Revoked ${token.name}.`);
    } catch (nextError) {
      setError(formatApiError(nextError));
    } finally {
      setBusy(false);
    }
  }

  async function createUser() {
    if (!userName.trim() || !userEmail.trim() || userPassword.length < 12 || userSetErrors.length > 0) return;
    const role = state?.users.length ? userRole : "admin";
    await mutate(() => createConfigurationUser(scope, {
      display_name: userName.trim(),
      email: userEmail.trim(),
      password: userPassword,
      role,
      permission_sets: role === "member" ? userSets : [],
    }), state?.users.length ? "User created." : "Administrator created.");
    setUserName("");
    setUserEmail("");
    setUserPassword("");
    setUserSets([]);
  }

  function startEditingSets(userId: string, sets: UserPermissionSet[]) {
    setEditingUserId(userId);
    setEditingSets(sets);
  }

  async function saveEditedSets() {
    if (!editingUserId || editingSetErrors.length > 0) return;
    const userId = editingUserId;
    await mutate(() => saveConfigurationUserPermissionSets(scope, userId, editingSets), "Permissions saved.");
    setEditingUserId(null);
  }

  async function setUserStatus(userId: string, name: string, status: "active" | "disabled") {
    if (status === "disabled" && !window.confirm(`Disable ${name}? Their tokens are revoked, live sessions paused, and sessions handed to you.`)) return;
    await mutate(() => setConfigurationUserStatus(scope, userId, status), status === "disabled" ? `${name} disabled.` : `${name} enabled.`);
  }

  async function removeUser(user: AuthUser) {
    if (!state) return;
    const block = authUserRemovalBlock(user, state.users, state.settings.auth.enabled);
    if (block) {
      setRemovalNotice({ userId: user.id, message: block.message });
      return;
    }
    const isSelf = user.id === auth?.principal?.user.id;
    const isLast = state.users.length === 1;
    const question = isSelf
      ? `Remove your own account? Your tokens are revoked${isLast ? "." : ", your sessions go to another administrator, and you are signed out."}`
      : `Remove ${user.display_name}? Their tokens are revoked${isLast ? "." : auth?.principal ? " and sessions handed to you." : " and sessions handed to an administrator."}`;
    if (!window.confirm(question)) return;
    await mutate(() => removeConfigurationUser(scope, user.id), `${user.display_name} removed.`);
    if (isSelf) await refreshAuth();
  }

  async function setAuthentication(enabled: boolean) {
    if (!window.confirm(enabled
      ? "Turn on authentication? Everyone, including you, will have to sign in to use the dashboard."
      : "Turn off authentication? Anyone who can reach this dashboard will have full access without signing in.")) return;
    await mutate(() => saveAuthenticationEnabled(scope, enabled), enabled ? "Authentication enabled." : "Authentication disabled.");
    await refreshAuth();
  }

  async function connectGithubAccount() {
    if (!githubToken.trim()) return;
    await mutate(() => connectGitHub(scope, githubToken), "GitHub connected.");
    setGithubToken("");
  }

  async function disconnectGithubAccount() {
    if (!window.confirm("Disconnect GitHub? Konductor will remove the stored token.")) return;
    await mutate(() => disconnectGitHub(scope), "GitHub disconnected.");
  }

  const theme = state?.settings.general.theme ?? "system";
  const hasAdmin = state?.users.some((user) => user.role === "admin" && user.status === "active") ?? false;
  const projects = registry?.projects ?? [];
  const userSetErrors = userRole === "member" ? permissionSetErrors(userSets, projects) : [];
  const editingSetErrors = permissionSetErrors(editingSets, projects);

  return (
    <ModalBackdrop locked={busy} onClose={onClose}>
      <section className="k-dialog cfg" role="dialog" aria-modal="true" aria-labelledby="configuration-title">
        <header className="k-dialog__header cfg__header">
          <div className="cfg__title">
            <span id="configuration-title">Configuration</span>
            <span className="cfg__scope">{scope.type === "project" ? "Project" : "Project space"}: {scope.label}</span>
          </div>
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" onClick={onClose} aria-label="Close"><XIcon /></button>
        </header>

        <div className="cfg__body">
          <nav className="cfg__nav" aria-label="Configuration sections">
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`cfg__nav-item${tab === item.id ? " cfg__nav-item--active" : ""}`}
                onClick={() => { setTab(item.id); setMessage(null); setError(null); }}
              >
                <span>{item.label}</span>
                <small>{item.note}</small>
              </button>
            ))}
          </nav>

          <main className="cfg__content">
            {error ? <div className="k-callout k-callout--danger">{error}</div> : null}
            {message ? <div className="k-callout k-callout--success">{message}</div> : null}
            {!state ? <p className="k-loading">Loading configuration…</p> : null}

            {state && tab === "general" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Appearance</h2>
                  <p className="cfg__intro">Theme for this device.</p>
                </div>
                <div className="cfg__theme-grid" role="radiogroup" aria-label="Theme">
                  {(["system", "light", "dark"] as ThemePreference[]).map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={theme === option}
                      className={`cfg__theme${theme === option ? " cfg__theme--active" : ""}`}
                      onClick={() => void saveTheme(option)}
                      disabled={busy}
                    >
                      <span className={`cfg__theme-preview cfg__theme-preview--${option}`} aria-hidden="true"><i /><i /></span>
                      <strong>{option === "system" ? "Use system" : option[0]!.toUpperCase() + option.slice(1)}</strong>
                      <small>{option === "system" ? "Follow the operating system" : `Always use ${option} mode`}</small>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {state && tab === "integrations" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Integrations</h2>
                  <p className="cfg__intro">Services available to this {scope.type === "project" ? "project" : "project space"}.</p>
                </div>
                <GitHubSettings
                  projectId={scope.type === "project" ? scope.id : null}
                  isAdmin={!auth?.principal || auth.principal.user.role === "admin"}
                />
                {instance?.mode !== "server" ? (<>
                <section className="cfg__integration">
                  <div className="cfg__integration-mark" aria-hidden="true">GH</div>
                  <div className="cfg__integration-copy">
                    <h3>GitHub</h3>
                    {state.settings.integrations.github ? (
                      <p>Connected as <strong>@{state.settings.integrations.github.login}</strong>{state.settings.integrations.github.name ? ` (${state.settings.integrations.github.name})` : ""}.</p>
                    ) : <p>A token for this machine's GitHub access when no gh login is available.</p>}
                  </div>
                  {state.settings.integrations.github ? <span className="cfg__connected">Connected</span> : null}
                </section>
                {state.settings.integrations.github ? (
                  <div className="k-actions"><button type="button" className="k-btn k-btn--danger" disabled={busy} onClick={() => void disconnectGithubAccount()}>Disconnect GitHub</button></div>
                ) : (
                  <section className="cfg__panel">
                    <h3>Connect your account</h3>
                    <p className="cfg__integration-help">Paste a GitHub fine-grained personal access token. Konductor verifies it, stores it only in host-protected secret storage, and never shows it again.</p>
                    <label className="k-field"><span className="k-label">Personal access token</span><input className="k-input" type="password" autoComplete="off" value={githubToken} placeholder="github_pat_…" onChange={(event) => setGithubToken(event.target.value)} /></label>
                    <div className="k-actions"><button type="button" className="k-btn k-btn--primary" disabled={busy || !githubToken.trim()} onClick={() => void connectGithubAccount()}>Connect GitHub</button></div>
                  </section>
                )}
                </>) : null}
              </div>
            ) : null}

            {state && tab === "remote" && instance?.mode === "server" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Remote access</h2>
                  <p className="cfg__intro">{instance.public_url ?? "No public URL set"}</p>
                </div>
                <ServerConnectInfo instance={instance} onSetUpAuthentication={() => { setTab("auth"); setMessage(null); setError(null); }} />
                <SshAccessSettings canEdit={!auth?.principal || auth.principal.user.role === "admin"} />
              </div>
            ) : null}

            {tab === "environments" ? <EnvironmentsSettings /> : null}

            {state && tab === "remote" && instance?.mode !== "server" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Remote access</h2>
                  <p className="cfg__intro">SSH reverse tunnel. Konductor stays off the public network.</p>
                </div>
                <div className="k-callout k-callout--warning">
                  Scaffold only. Konductor stores this plan but does not start or supervise the tunnel yet.
                </div>
                {!state.settings.auth.enabled ? (
                  <div className="k-callout">
                    Sharing this dashboard with other people? Turn on authentication first so everyone signs in with their own account.{" "}
                    <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => { setTab("auth"); setMessage(null); setError(null); }}>Set up authentication</button>
                  </div>
                ) : null}
                <label className="cfg__toggle-row">
                  <span><strong>Prepare remote access</strong><small>Marks this scope ready for a managed forwarding flow.</small></span>
                  <input
                    type="checkbox"
                    checked={remote.enabled}
                    disabled={!state.settings.auth.enabled}
                    onChange={(event) => setRemote({ ...remote, enabled: event.target.checked })}
                  />
                </label>
                <div className="k-field-grid">
                  <label className="k-field"><span className="k-label">SSH host</span><input className="k-input" value={remote.ssh_host} placeholder="host.example.com" onChange={(event) => setRemote({ ...remote, ssh_host: event.target.value })} /></label>
                  <label className="k-field"><span className="k-label">SSH user</span><input className="k-input" value={remote.ssh_user} placeholder="deploy" onChange={(event) => setRemote({ ...remote, ssh_user: event.target.value })} /></label>
                  <label className="k-field"><span className="k-label">Local Konductor port</span><input className="k-input" type="number" min="1" max="65535" value={remote.local_port} onChange={(event) => setRemote({ ...remote, local_port: Number(event.target.value) })} /></label>
                  <label className="k-field"><span className="k-label">Remote forwarded port</span><input className="k-input" type="number" min="1" max="65535" value={remote.remote_port} onChange={(event) => setRemote({ ...remote, remote_port: Number(event.target.value) })} /></label>
                </div>
                <div className="cfg__command"><span>Planned command</span><code>{tunnelCommand}</code></div>
                <div className="k-actions"><button type="button" className="k-btn k-btn--primary" disabled={busy || (remote.enabled && (!remote.ssh_host || !state.settings.auth.enabled))} onClick={() => void mutate(() => saveRemoteConfiguration(scope, remote), "Remote plan saved.")}>Save remote plan</button></div>
                <SshAccessSettings canEdit={!auth?.principal || auth.principal.user.role === "admin"} />
              </div>
            ) : null}

            {state && tab === "ports" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Ports</h2>
                  <p className="cfg__intro">
                    Shared by every project on this host. Previews use the first free port in range and skip reserved ports.
                  </p>
                </div>
                {!ports ? <p className="k-loading">Loading port settings…</p> : (
                  <>
                    <div className="k-field-grid">
                      <label className="k-field"><span className="k-label">Preview range start</span><input className="k-input" type="number" min="1" max="65535" value={ports.preview_range.start} onChange={(event) => setPorts({ ...ports, preview_range: { ...ports.preview_range, start: Number(event.target.value) } })} /></label>
                      <label className="k-field"><span className="k-label">Preview range end</span><input className="k-input" type="number" min="1" max="65535" value={ports.preview_range.end} onChange={(event) => setPorts({ ...ports, preview_range: { ...ports.preview_range, end: Number(event.target.value) } })} /></label>
                    </div>
                    {ports.preview_range.end - ports.preview_range.start + 1 < 5 && (
                      <div className="k-callout k-callout--warning">Fewer than five ports in the preview range; parallel previews will run out quickly.</div>
                    )}
                    <div>
                      <h3>Reserved ports</h3>
                      <p className="cfg__integration-help">Write down ports other services on this machine occupy. A single port has the same start and end.</p>
                    </div>
                    {ports.reserved.length === 0 ? <p className="k-empty">No reserved ports</p> : (
                      <div className="k-table-scroll">
                        <table className="k-table k-table--static">
                          <thead><tr><th>Start</th><th>End</th><th>Label</th><th /></tr></thead>
                          <tbody>
                            {ports.reserved.map((range, index) => (
                              <tr key={index}>
                                <td><input className="k-input" type="number" min="1" max="65535" value={range.start} onChange={(event) => updateReserved(index, { start: Number(event.target.value) })} /></td>
                                <td><input className="k-input" type="number" min="1" max="65535" value={range.end} onChange={(event) => updateReserved(index, { end: Number(event.target.value) })} /></td>
                                <td><input className="k-input" value={range.label} placeholder="What uses it" onChange={(event) => updateReserved(index, { label: event.target.value })} /></td>
                                <td style={{ textAlign: "right" }}>
                                  <button type="button" className="k-btn k-btn--ghost k-btn--sm k-btn--danger" onClick={() => setPorts({ ...ports, reserved: ports.reserved.filter((_, i) => i !== index) })}>Remove</button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <div className="k-actions">
                      <button type="button" className="k-btn" onClick={() => setPorts({ ...ports, reserved: [...ports.reserved, { start: 3000, end: 3000, label: "" }] })}>Add reservation</button>
                      <span className="k-spacer" />
                      <button type="button" className="k-btn k-btn--primary" disabled={busy} onClick={() => void savePorts()}>Save port settings</button>
                    </div>
                  </>
                )}
              </div>
            ) : null}

            {state && tab === "features" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Features</h2>
                  <p className="cfg__intro">Turned-off features are hidden across the dashboard.</p>
                </div>
                {FEATURE_TOGGLES.map((toggle) => (
                  <label className="cfg__toggle-row" key={toggle.key}>
                    <span><strong>{toggle.title}</strong><small>{toggle.help}</small></span>
                    <input
                      type="checkbox"
                      checked={state.settings.features[toggle.key]}
                      disabled={busy}
                      onChange={(event) => void saveFeatureFlag(toggle.key, event.target.checked)}
                    />
                  </label>
                ))}
              </div>
            ) : null}

            {state && tab === "modules" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Modules</h2>
                  <p className="cfg__intro">
                    Optional areas for this project. Switching one off hides its tabs and its agent tools; its data is kept.
                  </p>
                </div>
                {!projectModules ? <p className="k-loading">Loading modules…</p> : projectModules.map((entry) => (
                  <label className="cfg__toggle-row" key={entry.id}>
                    <span>
                      <strong>{entry.name}</strong>
                      <small>{entry.description}</small>
                      {!entry.compatible ? <small className="cfg__warn">Needs a different Konductor version.</small> : null}
                    </span>
                    <input
                      type="checkbox"
                      checked={entry.enabled}
                      disabled={busy || (!entry.compatible && !entry.enabled)}
                      aria-label={`${entry.name} module`}
                      onChange={(event) => void switchModule(entry.id, event.target.checked)}
                    />
                  </label>
                ))}
              </div>
            ) : null}

            {state && tab === "repositories" && scope.type === "project" ? (
              <RepositoriesSettings projectId={scope.id} disabled={busy} />
            ) : null}

            {state && tab === "tokens" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Access tokens</h2>
                  <p className="cfg__intro">Credentials for external agents, scoped to the projects you choose.</p>
                </div>
                {issuedToken ? (
                  <div className="cfg__issued">
                    <strong>Copy this token now</strong>
                    <p>Konductor stores only its hash. It cannot show this value again.</p>
                    <div><code>{issuedToken}</code><button type="button" className="k-btn k-btn--sm" onClick={() => void navigator.clipboard.writeText(issuedToken)}>Copy</button></div>
                  </div>
                ) : null}
                <section className="cfg__panel">
                  <h3>Create external token</h3>
                  <div className="k-field-grid">
                    <label className="k-field"><span className="k-label">Token name</span><input className="k-input" value={tokenName} placeholder="Release reviewer" onChange={(event) => setTokenName(event.target.value)} /></label>
                    <label className="k-field"><span className="k-label">Role</span><select className="k-select" value={tokenRole} onChange={(event) => setTokenRole(event.target.value as TokenRole)}><option value="observer">Observer</option><option value="contributor">Contributor</option><option value="operator">Operator</option><option value="administrator">Administrator</option></select><small className="cfg__role-help">{TOKEN_ROLE_HELP[tokenRole as Exclude<TokenRole, "custom">]}</small></label>
                    <label className="k-field"><span className="k-label">Lifetime</span><select className="k-select" value={tokenLifetime} onChange={(event) => setTokenLifetime(event.target.value)}><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option><option value="never">No expiry</option></select></label>
                  </div>
                  <fieldset className="cfg__projects">
                    <legend>Valid in</legend>
                    {projects.map((project) => (
                      <label key={project.id} className="cfg__project-choice">
                        <input type="checkbox" checked={tokenProjects.includes(project.id)} onChange={() => setTokenProjects((current) => current.includes(project.id) ? current.filter((id) => id !== project.id) : [...current, project.id])} />
                        <span><strong>{project.name}</strong><small>{project.id}</small></span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="k-actions"><button type="button" className="k-btn k-btn--primary" disabled={busy || !tokenName.trim() || tokenProjects.length === 0} onClick={() => void createToken()}>Create token</button></div>
                </section>
                <section className="cfg__panel cfg__panel--flush">
                  <h3>Tokens in this scope</h3>
                  {tokens.length === 0 ? <p className="k-empty cfg__empty">No access tokens yet.</p> : (
                    <div className="cfg__token-scroll">
                      <table className="k-table k-table--static cfg__tokens">
                        <thead><tr><th>Name</th><th>Type</th><th>Projects</th><th>Expires</th><th>Status</th><th aria-label="Actions" /></tr></thead>
                        <tbody>{tokens.map((token) => {
                          const status = tokenState(token);
                          const managed = token.kind === "internal";
                          return (
                            <tr key={token.id}>
                              <td><strong>{token.name}</strong><code>{token.prefix}…</code></td>
                              <td>{managed ? "Managed" : "External"}{managed && token.agent_profile_id ? <small>{token.agent_profile_id}</small> : null}</td>
                              <td>{token.grants.map((grant) => projects.find((project) => project.id === grant.project_id)?.name ?? grant.project_id).join(", ")}</td>
                              <td>{managed ? "Never" : formatDate(token.expires_at)}</td>
                              <td><span className={`cfg__state cfg__state--${status}`}><span className="k-dot" />{TOKEN_STATE_LABEL[status]}</span></td>
                              <td>{!managed && status === "active" ? <button type="button" className="k-btn k-btn--ghost k-btn--sm k-btn--danger" disabled={busy} onClick={() => void revokeToken(token)}>Revoke</button> : null}</td>
                            </tr>
                          );
                        })}</tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>
            ) : null}

            {state && tab === "auth" ? (
              <div className="cfg__stack">
                <div>
                  <h2 className="cfg__heading">Authentication</h2>
                  <p className="cfg__intro">Create the first administrator, then require sign-in for the dashboard.</p>
                </div>
                <label className="cfg__toggle-row">
                  <span><strong>Require authentication</strong><small>{hasAdmin ? "Everyone must sign in once enabled." : "Create an administrator before enabling."}</small></span>
                  <input type="checkbox" checked={state.settings.auth.enabled} disabled={busy || !hasAdmin} onChange={(event) => void setAuthentication(event.target.checked)} />
                </label>
                <section className="cfg__panel">
                  <h3>{state.users.length === 0 ? "Create administrator" : "Add user"}</h3>
                  <div className="k-field-grid">
                    <label className="k-field"><span className="k-label">Name</span><input className="k-input" value={userName} onChange={(event) => setUserName(event.target.value)} /></label>
                    <label className="k-field"><span className="k-label">Email</span><input className="k-input" type="email" value={userEmail} onChange={(event) => setUserEmail(event.target.value)} /></label>
                    <label className="k-field"><span className="k-label">Password</span><input className="k-input" type="password" minLength={12} value={userPassword} placeholder="At least 12 characters" onChange={(event) => setUserPassword(event.target.value)} /></label>
                    {state.users.length > 0 ? <label className="k-field"><span className="k-label">Role</span><select className="k-select" value={userRole} onChange={(event) => setUserRole(event.target.value as "admin" | "member")}><option value="member">Member</option><option value="admin">Administrator</option></select></label> : null}
                  </div>
                  {state.users.length > 0 ? (
                    <div className="perm__section">
                      <h4>Permissions</h4>
                      {userRole === "admin"
                        ? <p className="k-note">Administrators have full access to every project.</p>
                        : <PermissionSetsEditor sets={userSets} projects={projects} disabled={busy} onChange={setUserSets} />}
                    </div>
                  ) : null}
                  <div className="k-actions"><button type="button" className="k-btn k-btn--primary" disabled={busy || !userName.trim() || !userEmail.trim() || userPassword.length < 12 || userSetErrors.length > 0} onClick={() => void createUser()}>{state.users.length === 0 ? "Create administrator" : "Add user"}</button></div>
                </section>
                <section className="cfg__panel cfg__panel--flush">
                  <h3>Users</h3>
                  {state.users.length === 0 ? <p className="k-empty cfg__empty">No users yet. The first user becomes the administrator.</p> : (
                    <div className="cfg__user-list">
                      {state.users.map((user) => (
                        <div key={user.id}>
                          <div className="cfg__user-row">
                            <UserAvatar user={user} size={30} />
                            <span><strong>{user.display_name}</strong><small>{[user.email, user.profile.username ? `@${user.profile.username}` : null, user.github ? `GitHub @${user.github.login}` : null].filter(Boolean).join(" · ")}</small></span>
                            <span className="k-tag">{user.status === "disabled" ? "disabled" : user.role}</span>
                            <span className="cfg__permissions">{user.role === "admin" ? "Full access" : summarizePermissionSets(user.permission_sets)}</span>
                            {user.role === "member" ? (
                              editingUserId === user.id
                                ? <button type="button" className="k-btn k-btn--sm k-btn--ghost" disabled={busy} onClick={() => setEditingUserId(null)}>Cancel</button>
                                : <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => startEditingSets(user.id, user.permission_sets)}>Edit</button>
                            ) : <span />}
                            <span className="cfg__user-actions">
                              {user.id !== auth?.principal?.user.id ? (
                                <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void setUserStatus(user.id, user.display_name, user.status === "disabled" ? "active" : "disabled")}>{user.status === "disabled" ? "Enable" : "Disable"}</button>
                              ) : null}
                              <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => void removeUser(user)}>Remove</button>
                            </span>
                          </div>
                          {removalNotice?.userId === user.id ? (
                            <div className="perm__inline"><div className="k-callout k-callout--warning" role="alert">{removalNotice.message}</div></div>
                          ) : null}
                          {editingUserId === user.id ? (
                            <div className="perm__inline">
                              <PermissionSetsEditor sets={editingSets} projects={projects} disabled={busy} onChange={setEditingSets} />
                              <div className="k-actions"><button type="button" className="k-btn k-btn--primary k-btn--sm" disabled={busy || editingSetErrors.length > 0} onClick={() => void saveEditedSets()}>Save permissions</button></div>
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            ) : null}
          </main>
        </div>
      </section>
    </ModalBackdrop>
  );
}
