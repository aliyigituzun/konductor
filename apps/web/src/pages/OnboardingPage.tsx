import { useEffect, useMemo, useState } from "react";
import type { EnvironmentKind, InstanceInfo } from "@konductor/schema";
import { saveHostFeatureFlags } from "../lib/registry.js";
import { fetchInstanceInfo, submitInstanceSetup } from "../lib/instance.js";
import { useAuth } from "../AuthContext.js";
import "./OnboardingPage.css";
import { ErrorNotice } from "../components/ErrorNotice.js";
import { formatApiError } from "../lib/errors.js";

export const ONBOARDING_COMPLETE_KEY = "konductor-onboarding-complete";
export const ONBOARDING_PREFERENCES_KEY = "konductor-onboarding-preferences";

type InstanceType = "home" | "extension";
type Location = "local" | "server";

const ENVIRONMENTS: { id: EnvironmentKind; title: string }[] = [
  { id: "worktree", title: "Git worktree on this server" },
  { id: "docker", title: "Docker container" },
  { id: "e2b", title: "E2B sandbox" },
  { id: "daytona", title: "Daytona sandbox" },
  { id: "modal", title: "Modal sandbox" },
  { id: "managed", title: "Claude Managed Agents" },
  { id: "local", title: "Project folder on this server" },
];

const CREDENTIALS = [
  { id: "e2b", title: "E2B API key" },
  { id: "daytona", title: "Daytona API key" },
  { id: "modal", title: "Modal token" },
  { id: "anthropic", title: "Anthropic API key" },
] as const;
type CredentialId = (typeof CREDENTIALS)[number]["id"];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const HARNESSES = [
  { id: "claude_code", title: "Claude Code" },
  { id: "codex", title: "OpenAI Codex CLI" },
  { id: "gemini_cli", title: "Gemini CLI" },
  { id: "pi", title: "Pi" },
  { id: "opencode", title: "OpenCode" },
] as const;

interface OnboardingPreferences {
  instance_type: InstanceType;
  remote_enabled: boolean;
  auth_required: boolean;
  agent_harnesses: string[];
  customer_endpoint_enabled: boolean;
  asset_manager_enabled: boolean;
  docs_manager_enabled: boolean;
}

type StepId =
  | "where"
  | "server-address"
  | "server-admin"
  | "server-environment"
  | "instance"
  | "remote"
  | "integrations"
  | "harnesses"
  | "customer-endpoint"
  | "assets"
  | "docs";

export function OnboardingPage({ onProceed }: { onProceed: () => void }) {
  const [instanceType, setInstanceType] = useState<InstanceType>("home");
  const [remoteEnabled, setRemoteEnabled] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [harnesses, setHarnesses] = useState<Set<string>>(new Set(["claude_code"]));
  const [customerEndpointEnabled, setCustomerEndpointEnabled] = useState(false);
  const [assetManagerEnabled, setAssetManagerEnabled] = useState(false);
  const [docsManagerEnabled, setDocsManagerEnabled] = useState(false);

  const { refresh } = useAuth();
  // undefined while loading; null when the host could not be reached.
  const [instance, setInstance] = useState<InstanceInfo | null | undefined>(undefined);
  const [location, setLocation] = useState<Location>("local");
  const [publicUrl, setPublicUrl] = useState("");
  const [bindHost, setBindHost] = useState("0.0.0.0");
  const [bindPort, setBindPort] = useState("4096");
  const [tlsUpstream, setTlsUpstream] = useState(true);
  const [requireSignIn, setRequireSignIn] = useState(true);
  const [adminName, setAdminName] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [defaultEnvironment, setDefaultEnvironment] = useState<EnvironmentKind>("worktree");
  const [addCredentials, setAddCredentials] = useState(false);
  const [credentials, setCredentials] = useState<Record<CredentialId, string>>({ e2b: "", daytona: "", modal: "", anthropic: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void fetchInstanceInfo().then((info) => { if (live) setInstance(info); });
    return () => { live = false; };
  }, []);

  // The server path is only offered while the instance is unconfigured; the setup
  // endpoint itself also refuses anyone who did not reach this host directly.
  const serverOffered = instance != null && !instance.configured;
  const isServer = serverOffered && location === "server";

  const steps = useMemo<StepId[]>(() => [
    ...(serverOffered ? (["where"] as const) : []),
    ...(isServer
      ? (["server-address", "server-admin", "server-environment"] as const)
      : (["instance", ...(instanceType === "home" ? (["remote"] as const) : [])] as const)),
    "integrations",
    "harnesses",
    "customer-endpoint",
    "assets",
    "docs",
  ], [instanceType, serverOffered, isServer]);

  const [stepIndex, setStepIndex] = useState(0);
  const stepId = steps[Math.min(stepIndex, steps.length - 1)]!;
  const isLast = stepIndex === steps.length - 1;

  const portValid = bindPort.trim() === "" || (/^\d+$/.test(bindPort.trim()) && Number(bindPort) >= 1 && Number(bindPort) <= 65535);
  const urlValid = publicUrl.trim() === "" || /^https?:\/\/[^\s/]+/.test(publicUrl.trim());
  const adminValid = !requireSignIn
    || (adminName.trim() !== "" && EMAIL_PATTERN.test(adminEmail.trim()) && adminPassword.length >= 12);
  const canContinue = !busy
    && (stepId !== "server-address" || (portValid && urlValid && bindHost.trim() !== ""))
    && (stepId !== "server-admin" || adminValid);

  function toggleHarness(id: string) {
    setHarnesses((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function finishServer() {
    setBusy(true);
    setError(null);
    try {
      await submitInstanceSetup({
        public_url: publicUrl.trim() || null,
        bind_host: requireSignIn ? bindHost.trim() : "127.0.0.1",
        bind_port: bindPort.trim() ? Number(bindPort) : null,
        tls: tlsUpstream ? "terminated_upstream" : "none",
        admin: requireSignIn
          ? { email: adminEmail.trim(), display_name: adminName.trim(), password: adminPassword }
          : null,
        default_environment: defaultEnvironment,
        credentials: addCredentials
          ? Object.fromEntries(CREDENTIALS.map(({ id }) => [id, credentials[id].trim()]).filter(([, value]) => value))
          : {},
        features: {
          asset_manager_enabled: assetManagerEnabled,
          docs_manager_enabled: docsManagerEnabled,
          customer_endpoint_enabled: customerEndpointEnabled,
        },
      });
    } catch (cause) {
      setError(formatApiError(cause));
      setBusy(false);
      return;
    }
    await refresh();
    onProceed();
  }

  async function finish() {
    if (isServer) { await finishServer(); return; }
    const preferences: OnboardingPreferences = {
      instance_type: instanceType,
      remote_enabled: instanceType === "home" ? remoteEnabled : false,
      auth_required: instanceType === "home" ? authRequired : false,
      agent_harnesses: [...harnesses],
      customer_endpoint_enabled: customerEndpointEnabled,
      asset_manager_enabled: assetManagerEnabled,
      docs_manager_enabled: docsManagerEnabled,
    };
    try {
      localStorage.setItem(ONBOARDING_PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      // Private window or blocked storage: preferences just aren't remembered.
    }
    try {
      // Persisted so the dashboard can hide tabs for features the operator chose not to enable.
      await saveHostFeatureFlags({
        asset_manager_enabled: assetManagerEnabled,
        docs_manager_enabled: docsManagerEnabled,
        customer_endpoint_enabled: customerEndpointEnabled,
      });
    } catch {
      // The host may not be reachable yet; the choice still lives in localStorage above.
    }
    onProceed();
  }

  function next() {
    if (isLast) { void finish(); return; }
    setStepIndex((i) => Math.min(i + 1, steps.length - 1));
  }

  function back() {
    setError(null);
    setStepIndex((i) => Math.max(i - 1, 0));
  }

  if (instance === undefined) return null;

  return (
    <div className="onboarding">
      <div className="onboarding__card k-section">
        <div className="k-section__header">
          Welcome to Konductor
          <span className="onboarding__step-count">{stepIndex + 1} / {steps.length}</span>
        </div>
        <div className="k-section__body onboarding__body">
          {stepId === "where" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Where is this Konductor running?</legend>
              <div className="k-checks">
                <label className="k-check">
                  <input type="radio" name="location" checked={location === "local"} onChange={() => setLocation("local")} />
                  On this computer
                </label>
                <label className="k-check">
                  <input type="radio" name="location" checked={location === "server"} onChange={() => setLocation("server")} />
                  On a server for my team
                </label>
              </div>
              <p className="onboarding__hint">A team server needs sign-in and a URL your team can reach.</p>
            </fieldset>
          )}

          {stepId === "server-address" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Server address</legend>
              <div className="k-field">
                <label className="k-label" htmlFor="onboarding-url">Public URL</label>
                <input id="onboarding-url" className="k-input" type="url" placeholder="https://konductor.example.com" value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} />
                {!urlValid ? <span className="k-error">Use an http(s) URL.</span> : null}
              </div>
              <div className="onboarding__bind">
                <div className="k-field">
                  <label className="k-label" htmlFor="onboarding-bind-host">Listen on</label>
                  <input id="onboarding-bind-host" className="k-input k-mono" value={bindHost} onChange={(event) => setBindHost(event.target.value)} />
                </div>
                <div className="k-field">
                  <label className="k-label" htmlFor="onboarding-bind-port">Port</label>
                  <input id="onboarding-bind-port" className="k-input k-mono" inputMode="numeric" value={bindPort} onChange={(event) => setBindPort(event.target.value)} />
                </div>
              </div>
              {!portValid ? <p className="k-error">Port must be between 1 and 65535.</p> : null}
              <label className="k-check">
                <input type="checkbox" checked={tlsUpstream} onChange={(event) => setTlsUpstream(event.target.checked)} />
                HTTPS is handled by a reverse proxy or tunnel
              </label>
            </fieldset>
          )}

          {stepId === "server-admin" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Sign-in</legend>
              <label className="k-check">
                <input type="checkbox" checked={requireSignIn} onChange={(event) => setRequireSignIn(event.target.checked)} />
                Require sign-in and create the first admin
              </label>
              {requireSignIn ? (
                <>
                  <div className="k-field">
                    <label className="k-label" htmlFor="onboarding-admin-name">Name</label>
                    <input id="onboarding-admin-name" className="k-input" autoComplete="name" value={adminName} onChange={(event) => setAdminName(event.target.value)} />
                  </div>
                  <div className="k-field">
                    <label className="k-label" htmlFor="onboarding-admin-email">Email</label>
                    <input id="onboarding-admin-email" className="k-input" type="email" autoComplete="username" value={adminEmail} onChange={(event) => setAdminEmail(event.target.value)} />
                  </div>
                  <div className="k-field">
                    <label className="k-label" htmlFor="onboarding-admin-password">Password</label>
                    <input id="onboarding-admin-password" className="k-input" type="password" autoComplete="new-password" value={adminPassword} onChange={(event) => setAdminPassword(event.target.value)} />
                    <span className="onboarding__hint">At least 12 characters.</span>
                  </div>
                </>
              ) : (
                <p className="onboarding__hint">
                  Without sign-in the server only listens on 127.0.0.1. Reach it with
                  {" "}<code className="k-mono">ssh -N -L {bindPort || "4096"}:127.0.0.1:{bindPort || "4096"} you@server</code>.
                </p>
              )}
            </fieldset>
          )}

          {stepId === "server-environment" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Where agents run</legend>
              <div className="k-field">
                <label className="k-label" htmlFor="onboarding-environment">Default environment</label>
                <select id="onboarding-environment" className="k-select" value={defaultEnvironment} onChange={(event) => setDefaultEnvironment(event.target.value as EnvironmentKind)}>
                  {ENVIRONMENTS.map((environment) => (
                    <option key={environment.id} value={environment.id}>{environment.title}</option>
                  ))}
                </select>
              </div>
              <label className="k-check">
                <input type="checkbox" checked={addCredentials} onChange={(event) => setAddCredentials(event.target.checked)} />
                Add sandbox credentials
              </label>
              {addCredentials ? CREDENTIALS.map((credential) => (
                <div className="k-field" key={credential.id}>
                  <label className="k-label" htmlFor={`onboarding-credential-${credential.id}`}>{credential.title}</label>
                  <input
                    id={`onboarding-credential-${credential.id}`}
                    className="k-input k-mono"
                    type="password"
                    autoComplete="off"
                    value={credentials[credential.id]}
                    onChange={(event) => setCredentials((current) => ({ ...current, [credential.id]: event.target.value }))}
                  />
                </div>
              )) : <p className="onboarding__hint">Optional. Keys are stored on the server, never in configuration.</p>}
            </fieldset>
          )}

          {stepId === "instance" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Is this the home instance, or an extension of one?</legend>
              <div className="k-checks">
                <label className="k-check">
                  <input type="radio" name="instance-type" checked={instanceType === "home"} onChange={() => setInstanceType("home")} />
                  Home instance
                </label>
                <label className="k-check">
                  <input type="radio" name="instance-type" checked={instanceType === "extension"} onChange={() => setInstanceType("extension")} />
                  Extension instance — projects are stored in a Konductor instance elsewhere
                </label>
              </div>
            </fieldset>
          )}

          {stepId === "remote" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Remote connection & authentication</legend>
              <div className="k-checks">
                <label className="k-check">
                  <input type="checkbox" checked={remoteEnabled} onChange={(event) => setRemoteEnabled(event.target.checked)} />
                  Prepare remote access
                </label>
                <label className="k-check">
                  <input type="checkbox" checked={authRequired} onChange={(event) => setAuthRequired(event.target.checked)} />
                  Require authentication
                </label>
              </div>
            </fieldset>
          )}

          {stepId === "integrations" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Integrations</legend>
              <div className="k-checks">
                <label className="k-check k-check--disabled">
                  <input type="checkbox" disabled />
                  Jira <span className="onboarding__soon">Coming soon</span>
                </label>
                <label className="k-check k-check--disabled">
                  <input type="checkbox" disabled />
                  Trello <span className="onboarding__soon">Coming soon</span>
                </label>
                <label className="k-check k-check--disabled">
                  <input type="checkbox" disabled />
                  GitHub Issues <span className="onboarding__soon">Coming soon</span>
                </label>
              </div>
              <p className="onboarding__hint">Konductor's own features work without any of these.</p>
            </fieldset>
          )}

          {stepId === "harnesses" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Agent harnesses</legend>
              <div className="k-checks">
                {HARNESSES.map((harness) => (
                  <label className="k-check" key={harness.id}>
                    <input type="checkbox" checked={harnesses.has(harness.id)} onChange={() => toggleHarness(harness.id)} />
                    {harness.title}
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {stepId === "customer-endpoint" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Customer endpoint</legend>
              <div className="k-checks">
                <label className="k-check">
                  <input type="checkbox" checked={customerEndpointEnabled} onChange={(event) => setCustomerEndpointEnabled(event.target.checked)} />
                  Enable customer review links
                </label>
              </div>
              <p className="onboarding__hint">Leave this off and the Reviews tab stays hidden. You can turn it on later in Configuration.</p>
            </fieldset>
          )}

          {stepId === "assets" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Asset manager</legend>
              <div className="k-checks">
                <label className="k-check">
                  <input type="checkbox" checked={assetManagerEnabled} onChange={(event) => setAssetManagerEnabled(event.target.checked)} />
                  Enable the asset manager
                </label>
              </div>
              <p className="onboarding__hint">Leave this off and the Assets tab stays hidden. You can turn it on later in Configuration.</p>
            </fieldset>
          )}

          {stepId === "docs" && (
            <fieldset className="onboarding__step">
              <legend className="k-label">Docs / wiki manager</legend>
              <div className="k-checks">
                <label className="k-check">
                  <input type="checkbox" checked={docsManagerEnabled} onChange={(event) => setDocsManagerEnabled(event.target.checked)} />
                  Enable the docs / wiki manager
                </label>
              </div>
              <p className="onboarding__hint">Leave this off and the Project Details tab stays hidden. You can turn it on later in Configuration.</p>
            </fieldset>
          )}

          <ErrorNotice error={error} />
          <div className="k-actions onboarding__actions">
            <button className="k-btn k-btn--ghost" onClick={back} disabled={stepIndex === 0 || busy}>Back</button>
            <button className="k-btn k-btn--primary" onClick={next} disabled={!canContinue}>
              {isLast ? (busy ? "Setting up…" : "Finish") : "Continue"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function isOnboardingComplete(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_COMPLETE_KEY) === "1";
  } catch {
    return true;
  }
}

export function markOnboardingComplete(): void {
  try {
    localStorage.setItem(ONBOARDING_COMPLETE_KEY, "1");
  } catch {
    // Private window or blocked storage: onboarding just reappears next visit.
  }
}
