import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { EnvironmentKind, EnvironmentRecord, Session } from "@konductor/schema";
import { useAuth } from "../AuthContext.js";
import {
  HOST_SCOPE,
  approvalIdOf,
  fetchConfiguration,
  fetchAdapters,
  fetchFleet,
  fetchHostHealth,
  fetchProjectAgents,
  formatApiError,
  installSkillPackage,
  saveProjectAgentsWorkspace,
  respondToAgentDialog,
  sendToAgent,
  setupHarness,
  startProjectRun,
  stopAgent,
  type AdapterInfo,
  type AgentWorkspaceConfig,
  type FleetAgent,
  type HostHealth,
  type SkillLink,
  type SkillInstallResult,
  type StartRunPayload,
} from "../lib/registry.js";
import type { KonductorConfig, RunSummary, StatusSnapshot } from "../lib/types.js";
import {
  AgentConfigurationDialog,
  type ConfigurationSection,
} from "./agents/AgentConfigurationDialog.js";
import { FleetPanel } from "./agents/FleetPanel.js";
import { LaunchAgentForm, parseMaxSubagents, parseRunLimit, type LaunchDraft } from "./agents/LaunchAgentForm.js";
import { AgentStatusIndicator } from "./agents/AgentStatusIndicator.js";
import { RunList } from "./agents/RunLists.js";
import { TerminalDialog } from "./agents/TerminalDialog.js";
import {
  archiveSession,
  createSession,
  environmentAction,
  fetchEnvironmentProviders,
  isMissingRoute,
  listEnvironments,
  listSessions,
  type EnvironmentProviderInfo,
} from "../lib/sessions.js";
import { EnvironmentList, SessionList } from "./sessions/SessionList.js";
import { toast } from "../lib/toast.js";
import { START_HOLD_MS, atLeast } from "../lib/launch.js";
import { splitSessions } from "./sessions/timeline.js";
import { defaultProviderConnectionDraft, type ProviderConnectionDraft } from "./agents/ProviderConnectionsPanel.js";
import {
  buildNextProfile,
  profileToDraft,
  upsertProfile,
  buildPromptPack,
  buildSkillProfile,
  defaultProfileDraft,
  defaultPromptPackDraft,
  normalizeAgents,
  parseSkillLink,
  splitRuns,
  type ProfileDraft,
  type PromptPackDraft,
} from "./agents/helpers.js";
import { InputError } from "../lib/errors.js";
import { ErrorNotice } from "./ErrorNotice.js";

/** How often the live fleet is re-read while the page is open. */
const FLEET_POLL_MS = 2000;
/** How often sessions and environments are re-read while the page is open. */
const SESSION_POLL_MS = 3000;

interface AgentsPanelProps {
  projectId: string;
  config: KonductorConfig | null;
  status: StatusSnapshot | null;
  initialRuns: RunSummary[];
  refreshToken: number;
  onDataChange: () => Promise<void>;
  /** Render only the project-wide configuration dialog when used by the project shell. */
  configurationOnly?: boolean;
  /** A launch is waiting on a person; the project shell shows its progress. */
  onApprovalRequired?: (approvalId: string) => void;
  /** The project shell owns the dialog when false. */
  renderConfiguration?: boolean;
  /** The tab heading and its view switch, above the composer. */
  header?: React.ReactNode;
  /** Model usage and activity, under the session list. */
  footer?: React.ReactNode;
}

function emptyLaunchDraft(): LaunchDraft {
  return {
    profileId: "", mode: "single", maxSubagents: "", subagentModel: "", model: "", slug: "", prompt: "", packIds: [], phaseId: "", todoIds: [], featureItemIds: [],
    environmentKind: "", repositoryId: "", transport: "auto", visibility: "project",
    effort: "", maxBudgetUsd: "", maxTurns: "",
  };
}

/**
 * The agents surface: launch an agent, watch the fleet, and configure what is
 * launchable.
 */
export function AgentsPanel({
  projectId,
  config,
  status,
  initialRuns,
  refreshToken,
  onDataChange,
  onApprovalRequired,
  configurationOnly = false,
  renderConfiguration = true,
  header,
  footer,
}: AgentsPanelProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [agents, setAgents] = useState<AgentWorkspaceConfig>(() => normalizeAgents(config));
  const [runs, setRuns] = useState<RunSummary[]>(initialRuns);
  const [fleet, setFleet] = useState<FleetAgent[]>([]);
  const [adapters, setAdapters] = useState<AdapterInfo[]>([]);
  const [adaptersLoading, setAdaptersLoading] = useState(true);
  const [adaptersError, setAdaptersError] = useState<string | null>(null);
  const [hostHealth, setHostHealth] = useState<HostHealth | null>(null);

  // "Start an agent" from Plan or Now arrives with ?features= / ?todos= attached.
  const [launch, setLaunch] = useState<LaunchDraft>(() => {
    const draft = emptyLaunchDraft();
    const list = (key: string) => (searchParams.get(key) ?? "").split(",").filter(Boolean);
    return { ...draft, featureItemIds: list("features"), todoIds: list("todos") };
  });
  const [profileDraft, setProfileDraft] = useState<ProfileDraft>(() => defaultProfileDraft());
  const [packDraft, setPackDraft] = useState<PromptPackDraft>(defaultPromptPackDraft);
  const [providerDraft, setProviderDraft] = useState<ProviderConnectionDraft>(defaultProviderConnectionDraft);

  const [skillQuery, setSkillQuery] = useState("");
  const [skillLink, setSkillLink] = useState<SkillLink | null>(null);
  const [skillLinkMessage, setSkillLinkMessage] = useState<string | null>(null);
  const [installingPackage, setInstallingPackage] = useState<string | null>(null);
  const [installResult, setInstallResult] = useState<SkillInstallResult | null>(null);
  const [settingUpAdapter, setSettingUpAdapter] = useState<string | null>(null);

  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [configurationSection, setConfigurationSection] = useState<ConfigurationSection>("profiles");
  /** Slug of the agent whose pane is open in the in-app terminal, if any. */
  const [terminalSlug, setTerminalSlug] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { active_runs: activeRuns, past_runs: pastRuns } = useMemo(() => splitRuns(runs), [runs]);

  // ---- sessions ------------------------------------------------------------
  const { status: auth } = useAuth();
  const authEnabled = Boolean(auth?.required);
  const currentUserId = auth?.principal?.user.id ?? null;
  /** null until the first read; false when the host has no session API (legacy lists). */
  const [sessionsSupported, setSessionsSupported] = useState<boolean | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentRecord[]>([]);
  const [providers, setProviders] = useState<EnvironmentProviderInfo[] | null>(null);
  const [defaultEnvironment, setDefaultEnvironment] = useState<EnvironmentKind | null>(null);
  const [onlyMine, setOnlyMine] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [sessionTick, setSessionTick] = useState(0);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await listSessions(projectId, onlyMine && currentUserId ? { owner: currentUserId } : {});
        if (cancelled) return;
        setSessions(next);
        setSessionsSupported(true);
        setSessionsError(null);
        const nextEnvironments = await listEnvironments(projectId).catch(() => null);
        if (!cancelled && nextEnvironments) setEnvironments(nextEnvironments);
      } catch (err) {
        if (cancelled) return;
        if (isMissingRoute(err)) setSessionsSupported(false);
        else setSessionsError(formatApiError(err));
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), SESSION_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [projectId, onlyMine, currentUserId, sessionTick, refreshToken]);

  useEffect(() => {
    if (!sessionsSupported) return;
    let cancelled = false;
    void fetchEnvironmentProviders().then((next) => { if (!cancelled) setProviders(next); }).catch(() => undefined);
    void fetchConfiguration(HOST_SCOPE)
      .then((state) => { if (!cancelled) setDefaultEnvironment(state.settings.environments?.default_kind ?? null); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [sessionsSupported]);

  const { active: activeSessions, completed: completedSessions } = useMemo(() => {
    const split = splitSessions(sessions);
    return { active: split.active, completed: showArchived ? split.completed : split.completed.filter((session) => session.status !== "archived") };
  }, [sessions, showArchived]);
  const environmentsById = useMemo(() => new Map(environments.map((environment) => [environment.id, environment])), [environments]);
  const sessionsByEnvironment = useMemo(() => {
    const map = new Map<string, Session>();
    for (const session of sessions) if (session.environment_id && !map.has(session.environment_id)) map.set(session.environment_id, session);
    return map;
  }, [sessions]);

  const runsBySession = useMemo(() => {
    const map = new Map<string, RunSummary>();
    for (const run of runs) {
      const known = run.session_id ? map.get(run.session_id) : undefined;
      if (run.session_id && (!known || known.started_at < run.started_at)) map.set(run.session_id, run);
    }
    return map;
  }, [runs]);

  const canArchive = !authEnabled || Boolean(auth?.principal?.permissions.includes("runs:manage"));
  const handleArchive = useCallback(async (session: Session) => {
    const environment = session.environment_id ? environmentsById.get(session.environment_id) : undefined;
    // Archiving only costs something when a checkout goes with it.
    if (environment && environment.state !== "destroyed"
      && !window.confirm(`Archive "${session.title}"? Its environment is destroyed.`)) return;
    setArchiving((current) => new Set(current).add(session.id));
    try {
      await archiveSession(session.id);
      setSessions((current) => current.map((item) => (item.id === session.id ? { ...item, status: "archived" } : item)));
      toast("Archived");
    } catch (err) {
      toast(formatApiError(err), "error");
    } finally {
      setArchiving((current) => {
        const next = new Set(current);
        next.delete(session.id);
        return next;
      });
      setSessionTick((current) => current + 1);
    }
  }, [environmentsById]);

  const openSession = useCallback((id: string) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set("session", id);
      return next;
    });
  }, [setSearchParams]);

  // ---- loading -------------------------------------------------------------

  const reloadWorkspace = useCallback(async () => {
    const data = await fetchProjectAgents(projectId);
    setAgents(normalizeAgents(data.config));
    setRuns([...data.active_runs, ...data.past_runs]);
  }, [projectId]);

  const reloadAdapters = useCallback(async () => {
    setAdaptersLoading(true);
    setAdaptersError(null);
    try {
      const adapterList = await fetchAdapters(projectId);
      setAdapters(adapterList.adapters);
    } catch (err) {
      setAdapters([]);
      setAdaptersError(formatApiError(err));
    } finally {
      setAdaptersLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    void reloadAdapters();
    void (async () => {
      try {
        const [data, health] = await Promise.all([
          fetchProjectAgents(projectId),
          fetchHostHealth().catch(() => null),
        ]);
        if (cancelled) return;
        setAgents(normalizeAgents(data.config));
        setRuns([...data.active_runs, ...data.past_runs]);
        setHostHealth(health);
      } catch (err) {
        if (!cancelled) setError(formatApiError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, refreshToken, reloadAdapters]);

  // The fleet is live state that changes without us acting, so it is polled rather
  // than refetched only on mutation.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const { agents: live } = await fetchFleet();
        if (!cancelled) setFleet(live);
      } catch {
        if (!cancelled) setFleet([]);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), FLEET_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId]);

  const deferredQuery = useDeferredValue(skillQuery);
  useEffect(() => {
    const query = deferredQuery.trim();
    if (!query) {
      setSkillLink(null);
      setSkillLinkMessage(null);
      return;
    }
    try {
      setSkillLink(parseSkillLink(query));
      setSkillLinkMessage(null);
    } catch (err) {
      setSkillLink(null);
      setSkillLinkMessage(formatApiError(err));
    }
  }, [deferredQuery]);

  // Keep the launch form pointed at a profile that still exists.
  useEffect(() => {
    if (agents.profiles.length === 0) return;
    setLaunch((current) =>
      agents.profiles.some((profile) => profile.id === current.profileId)
        ? current
        : { ...current, profileId: agents.default_profile || agents.profiles[0]!.id },
    );
  }, [agents.profiles, agents.default_profile]);

  // Seed the profile draft with a real harness and its first provider once the
  // adapter catalog is known, so the pickers never start on an empty choice.
  useEffect(() => {
    setProfileDraft((current) => {
      if (adapters.length === 0) return current;
      const adapter = adapters.find((item) => item.id === current.adapter) ?? adapters[0]!;
      const provider = adapter.providers.some((item) => item.id === current.provider)
        ? current.provider
        : (adapter.providers[0]?.id ?? "");
      if (adapter.id === current.adapter && provider === current.provider) return current;
      return { ...current, adapter: adapter.id, provider };
    });
  }, [adapters]);

  useEffect(() => {
    const requested = searchParams.get("agentConfig");
    if (requested === "profiles" || requested === "models" || requested === "providers" || requested === "prompts" || requested === "skills" || requested === "assets") {
      setConfigurationSection(requested);
      setConfigurationOpen(true);
    }
  }, [searchParams]);

  // ---- mutations -----------------------------------------------------------

  /**
   * Persist the whole agents document.
   *
   * The host's workspace endpoint takes the document as a unit, so every edit sends
   * all of it; the local state is updated optimistically from what came back.
   */
  const persist = useCallback(
    async (next: AgentWorkspaceConfig, successMessage: string, providerKeys?: Record<string, string>) => {
      setBusy(true);
      setError(null);
      setMessage(null);
      try {
        const data = await saveProjectAgentsWorkspace(projectId, { agents: next, ...(providerKeys ? { provider_keys: providerKeys } : {}) });
        setAgents(normalizeAgents(data.config));
        setRuns([...data.active_runs, ...data.past_runs]);
        setMessage(successMessage);
        await onDataChange();
      } catch (err) {
        setError(formatApiError(err));
      } finally {
        setBusy(false);
      }
    },
    [projectId, onDataChange],
  );

  const handleStart = useCallback(async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    // The next launch usually repeats the same shape: keep the profile, mode, and where it runs.
    const resetDraft = () => setLaunch((current) => ({
      ...emptyLaunchDraft(),
      profileId: current.profileId,
      mode: current.mode,
      maxSubagents: current.maxSubagents,
      subagentModel: current.subagentModel,
      model: current.model,
      environmentKind: current.environmentKind,
      repositoryId: current.repositoryId,
      transport: current.transport,
      visibility: current.visibility,
      effort: current.effort,
      maxBudgetUsd: current.maxBudgetUsd,
      maxTurns: current.maxTurns,
    }));
    try {
      // Only send the keys that are actually set: the host treats an absent field
      // as "use the profile's setting", which is not the same as an explicit false.
      const maxSubagents = parseMaxSubagents(launch.maxSubagents);
      const maxBudget = parseRunLimit(launch.maxBudgetUsd, false);
      const maxTurns = parseRunLimit(launch.maxTurns, true);
      const request: StartRunPayload = {
        prompt: launch.prompt,
        source: "dashboard",
        ...(launch.profileId ? { profile_id: launch.profileId } : {}),
        ...(launch.packIds.length > 0 ? { prompt_packs: launch.packIds } : {}),
        ...(launch.todoIds.length > 0 ? { todo_ids: launch.todoIds } : {}),
        ...(launch.featureItemIds.length > 0 ? { feature_item_ids: launch.featureItemIds } : {}),
        ...(launch.slug.trim() ? { slug: launch.slug.trim() } : {}),
        ...(launch.model.trim() ? { model: launch.model.trim() } : {}),
        ...(launch.effort ? { effort: launch.effort } : {}),
        ...(typeof maxBudget === "number" ? { max_budget_usd: maxBudget } : {}),
        ...(typeof maxTurns === "number" ? { max_turns: maxTurns } : {}),
        ...(launch.mode === "orchestrator"
          ? {
            mode: "orchestrator" as const,
            ...(maxSubagents !== null ? { max_subagents: maxSubagents } : {}),
            ...(launch.subagentModel.trim() ? { subagent_model: launch.subagentModel.trim() } : {}),
          }
          : {}),
      };
      if (sessionsSupported) {
        const created = await atLeast(START_HOLD_MS, createSession(projectId, {
          ...request,
          ...(launch.environmentKind ? { environment_kind: launch.environmentKind } : {}),
          ...(launch.repositoryId ? { repository_id: launch.repositoryId } : {}),
          ...(launch.transport !== "auto" ? { transport: launch.transport } : {}),
          ...(authEnabled ? { visibility: launch.visibility } : {}),
          ...(launch.slug.trim() ? { title: launch.slug.trim() } : {}),
        }));
        setSessionTick((current) => current + 1);
        openSession(created.id);
      } else {
        await atLeast(START_HOLD_MS, startProjectRun(projectId, request));
      }
      resetDraft();
      await reloadWorkspace();
      await onDataChange();
    } catch (err) {
      const approvalId = approvalIdOf(err);
      if (approvalId && onApprovalRequired) {
        // The request holds the whole launch, so a cleared form cannot send it twice.
        resetDraft();
        onApprovalRequired(approvalId);
      } else {
        setError(formatApiError(err));
      }
    } finally {
      setBusy(false);
    }
  }, [projectId, launch, reloadWorkspace, onDataChange, sessionsSupported, authEnabled, openSession, onApprovalRequired]);

  const handleEnvironmentAction = useCallback(async (id: string, action: "suspend" | "resume" | "destroy") => {
    setBusy(true);
    setError(null);
    try {
      await environmentAction(id, action);
      setEnvironments(await listEnvironments(projectId));
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  }, [projectId]);

  const handleSend = useCallback(async (slug: string, text: string) => {
    setError(null);
    try {
      await sendToAgent(slug, text);
      setMessage(`Sent to ${slug}.`);
    } catch (err) {
      setError(formatApiError(err));
    }
  }, []);

  const handleDialogResponse = useCallback(async (slug: string, action: "accept" | "cancel") => {
    setError(null);
    try {
      await respondToAgentDialog(slug, action);
      setMessage(action === "accept" ? `Confirmed the highlighted choice for ${slug}.` : `Cancelled the dialog for ${slug}.`);
    } catch (err) {
      setError(formatApiError(err));
    }
  }, []);

  const handleSetupAdapter = useCallback(async (adapterId: string) => {
    const adapter = adapters.find((item) => item.id === adapterId);
    let installMissingBinary = false;
    if (adapter?.setup.runtime_package && !adapter.installed) {
      installMissingBinary = window.confirm(
        `${adapter.title} is not installed. Install ${adapter.setup.runtime_package} into ` +
          `Konductor's isolated ${adapter.setup.directory}/runtime directory? ` +
          `This will not change your existing ${adapter.title} configuration.`,
      );
      if (!installMissingBinary) return;
    }
    setSettingUpAdapter(adapterId);
    setError(null);
    setMessage(null);
    try {
      const result = await setupHarness(projectId, adapterId, installMissingBinary);
      const adapterList = await fetchAdapters(projectId);
      setAdapters(adapterList.adapters);
      setMessage(
        `${adapterId} setup is ready${result.mcp_package ? ` with ${result.mcp_package}` : ""}.`,
      );
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSettingUpAdapter(null);
    }
  }, [projectId, adapters]);

  const handleStopAgent = useCallback(
    async (slug: string) => {
      setBusy(true);
      setError(null);
      try {
        await stopAgent(slug);
        setMessage(`Stopped ${slug}.`);
        await reloadWorkspace();
        await onDataChange();
      } catch (err) {
        setError(formatApiError(err));
      } finally {
        setBusy(false);
      }
    },
    [reloadWorkspace, onDataChange],
  );

  const handleSaveProfile = useCallback(() => {
    try {
      const profile = buildNextProfile(profileDraft, agents.profiles);
      const editing = profileDraft.editingId !== null;
      setProfileDraft(defaultProfileDraft(profileDraft.adapter, profileDraft.provider));
      void persist(
        { ...agents, profiles: upsertProfile(agents.profiles, profile) },
        editing ? `Saved profile "${profile.title}".` : `Added profile "${profile.title}".`,
      );
    } catch (err) {
      setError(formatApiError(err));
    }
  }, [profileDraft, agents, persist]);

  const startProfileDraft = useCallback((id: string, duplicate: boolean) => {
    const profile = agents.profiles.find((item) => item.id === id);
    if (!profile) return;
    setError(null);
    setProfileDraft(profileToDraft(profile, duplicate));
  }, [agents.profiles]);

  const handleAddPack = useCallback(() => {
    try {
      const pack = buildPromptPack(packDraft, agents.prompt_packs);
      setPackDraft(defaultPromptPackDraft());
      void persist(
        { ...agents, prompt_packs: [...agents.prompt_packs, pack] },
        `Added prompt pack "${pack.title}".`,
      );
    } catch (err) {
      setError(formatApiError(err));
    }
  }, [packDraft, agents, persist]);

  const handleAddProvider = useCallback(() => {
    try {
      const endpoint = new URL(providerDraft.endpoint.trim());
      if (providerDraft.kind === "remote_api" && endpoint.protocol !== "https:") {
        throw new InputError("Remote APIs must use HTTPS.");
      }
      if (providerDraft.kind === "local_endpoint" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.host)) {
        throw new InputError("Existing local services must use localhost, 127.0.0.1, or [::1].");
      }
      const id = providerDraft.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
      let uniqueId = id;
      let number = 2;
      while (agents.provider_connections.some((connection) => connection.id === uniqueId)) uniqueId = `${id}-${number++}`;
      const provider = providerDraft.provider.trim();
      const invalidProvider = !/^[a-z0-9][a-z0-9_-]*$/.test(provider);
      if (invalidProvider) throw new InputError("Harness provider ID must use lowercase letters, numbers, hyphens, or underscores.");
      if (providerDraft.authEnv.trim() && !/^[A-Z][A-Z0-9_]*$/.test(providerDraft.authEnv.trim())) {
        throw new InputError("Environment-variable names use uppercase letters, numbers, and underscores. Enter the name that already holds this API key, such as OPENAI_API_KEY.");
      }
      const incompatible = providerDraft.compatibleAdapters.filter((adapterId) =>
        !adapters.find((adapter) => adapter.id === adapterId)?.providers.some((item) => item.id === provider),
      );
      if (incompatible.length > 0) throw new InputError("Every compatible harness must declare this provider ID.");
      const authEnv = providerDraft.authEnv.trim() || (providerDraft.apiKey.trim() ? `${provider.toUpperCase().replace(/-/g, "_")}_API_KEY` : "");
      const connection = { id: uniqueId, title: providerDraft.title.trim(), kind: providerDraft.kind, endpoint: endpoint.toString().replace(/\/$/, ""), provider, compatible_adapters: providerDraft.compatibleAdapters, models: [], ...(authEnv ? { auth_env: authEnv } : {}), enabled: true };
      setProviderDraft(defaultProviderConnectionDraft());
      void persist({ ...agents, provider_connections: [...agents.provider_connections, connection] }, `Added provider connection "${connection.title}".`, providerDraft.apiKey.trim() ? { [connection.id]: providerDraft.apiKey } : undefined);
    } catch (err) { setError(formatApiError(err)); }
  }, [providerDraft, agents, adapters, persist]);

  const handleInstallSkill = useCallback(
    async (link: SkillLink) => {
      setInstallingPackage(link.url);
      setInstallResult(null);
      try {
        setInstallResult(
          await installSkillPackage(projectId, {
            source: link.source,
            url: link.url,
          }),
        );
      } catch (err) {
        setError(formatApiError(err));
      } finally {
        setInstallingPackage(null);
      }
    },
    [projectId],
  );

  const openConfiguration = useCallback((section: ConfigurationSection) => {
    setConfigurationSection(section);
    setConfigurationOpen(true);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set("agentConfig", section);
      return next;
    });
  }, [setSearchParams]);

  const closeConfiguration = useCallback(() => {
    setConfigurationOpen(false);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("agentConfig");
      return next;
    });
  }, [setSearchParams]);

  const page = (
    <div className="k-sheetpage ag__page">
      {header}
      {error ? <ErrorNotice error={error} className="ag__notice" /> : message ? <div className="ag__msg">{message}</div> : null}
      <div className="ag">
        <div className="ag__launch">
          <LaunchAgentForm
            status={<AgentStatusIndicator activeAgents={fleet.length} hostHealth={hostHealth} hasError={Boolean(error)} />}
            projectId={projectId}
            providerConnections={agents.provider_connections}
            profiles={agents.profiles}
            promptPacks={agents.prompt_packs}
            phases={status?.feature_phases ?? []}
            todos={status?.todos ?? []}
            features={(status?.features ?? []).flatMap((category) => category.items.map((item) => ({ ...item, categoryTitle: category.title })))}
            adapters={adapters}
            draft={launch}
            onChange={setLaunch}
            onSubmit={() => void handleStart()}
            submitting={busy}
            settingUpAdapter={settingUpAdapter}
            onSetupAdapter={(adapterId) => void handleSetupAdapter(adapterId)}
            onOpenConfiguration={() => openConfiguration("profiles")}
            {...(sessionsSupported ? { sessionOptions: { providers, defaultEnvironment, showVisibility: authEnabled, repositories: config?.repositories ?? [] } } : {})}
          />
        </div>
        {sessionsSupported === null ? (
          sessionsError ? <ErrorNotice error={sessionsError} /> : <p className="k-loading">Loading…</p>
        ) : sessionsSupported ? (
          <div className="ag__right">
            <ErrorNotice error={sessionsError} />
            <SessionList
              title="Active"
              sessions={activeSessions}
              profiles={agents.profiles}
              environments={environmentsById}
              showOwner={authEnabled}
              currentUserId={currentUserId}
              runs={runsBySession}
              onOpen={openSession}
              empty="None running"
              {...(authEnabled ? {
                headerExtra: (
                  <div className="k-seg" role="tablist" aria-label="Owner">
                    <button type="button" role="tab" aria-selected={!onlyMine} className={`k-seg__btn${!onlyMine ? " k-seg__btn--active" : ""}`} onClick={() => setOnlyMine(false)}>All</button>
                    <button type="button" role="tab" aria-selected={onlyMine} className={`k-seg__btn${onlyMine ? " k-seg__btn--active" : ""}`} onClick={() => setOnlyMine(true)}>Mine</button>
                  </div>
                ),
              } : {})}
            />
            <SessionList
              title="Completed"
              sessions={completedSessions}
              profiles={agents.profiles}
              environments={environmentsById}
              showOwner={authEnabled}
              currentUserId={currentUserId}
              runs={runsBySession}
              onOpen={openSession}
              {...(canArchive ? { onArchive: (session: Session) => void handleArchive(session) } : {})}
              archiving={archiving}
              collapseKey="konductor-agents-completed-collapsed"
              headerExtra={(
                <label className="k-check sesl__filters">
                  <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
                  Archived
                </label>
              )}
            />
            <EnvironmentList
              environments={environments}
              sessionsByEnvironment={sessionsByEnvironment}
              busy={busy}
              onAction={(id, action) => void handleEnvironmentAction(id, action)}
              onOpenSession={openSession}
            />
          </div>
        ) : (
        <div className="ag__right">
          <FleetPanel
            agents={fleet}
            onSend={handleSend}
            onRespond={handleDialogResponse}
            onStop={handleStopAgent}
            onOpenTerminal={setTerminalSlug}
            busy={busy}
            projectId={projectId}
          />
          <div className="ag__runs">
            <RunList title="Running" runs={activeRuns} />
            <RunList title="History" runs={pastRuns} collapsible />
          </div>
        </div>
        )}
      </div>
      {footer}
    </div>
  );

  const configuration = <AgentConfigurationDialog
    open={configurationOpen}
    projectId={projectId}
    section={configurationSection}
    onSectionChange={openConfiguration}
    onClose={closeConfiguration}
    profiles={agents.profiles}
    defaultProfile={agents.default_profile}
    adapters={adapters}
    adaptersLoading={adaptersLoading}
    adaptersError={adaptersError}
    onRetryAdapters={() => void reloadAdapters()}
    profileDraft={profileDraft}
    onProfileDraftChange={setProfileDraft}
    onAddProfile={handleSaveProfile}
    onEditProfile={(id) => startProfileDraft(id, false)}
    onDuplicateProfile={(id) => startProfileDraft(id, true)}
    onCancelProfileEdit={() => setProfileDraft(defaultProfileDraft(profileDraft.adapter, profileDraft.provider))}
    maxConcurrentSessions={agents.max_concurrent_sessions ?? null}
    onSetMaxConcurrentSessions={(value) => {
      const { max_concurrent_sessions: _previous, ...rest } = agents;
      void persist(value === null ? rest : { ...rest, max_concurrent_sessions: value }, value === null ? "Session limit removed." : "Session limit saved.");
    }}
    onDeleteProfile={(id) => {
      if (profileDraft.editingId === id) setProfileDraft(defaultProfileDraft(profileDraft.adapter, profileDraft.provider));
      const profiles = agents.profiles.filter((profile) => profile.id !== id);
      void persist({ ...agents, profiles, default_profile: agents.default_profile === id ? (profiles[0]?.id ?? agents.default_profile) : agents.default_profile }, "Profile removed.");
    }}
    onSetDefaultProfile={(id) => void persist({ ...agents, default_profile: id }, "Default profile updated.")}
    providerConnections={agents.provider_connections}
    providerDraft={providerDraft}
    onProviderDraftChange={setProviderDraft}
    onAddProvider={handleAddProvider}
    onToggleProvider={(id) => void persist({ ...agents, provider_connections: agents.provider_connections.map((connection) => connection.id === id ? { ...connection, enabled: !connection.enabled } : connection) }, "Provider connection updated.")}
    onDeleteProvider={(id) => void persist({ ...agents, provider_connections: agents.provider_connections.filter((connection) => connection.id !== id) }, "Provider connection removed.")}
    promptPacks={agents.prompt_packs}
    packDraft={packDraft}
    onPackDraftChange={setPackDraft}
    onAddPack={handleAddPack}
    onDeletePack={(id) => void persist({ ...agents, prompt_packs: agents.prompt_packs.filter((pack) => pack.id !== id) }, "Prompt pack removed.")}
    skillProfiles={agents.skill_profiles}
    skillQuery={skillQuery}
    onSkillQueryChange={setSkillQuery}
    skillLink={skillLink}
    skillLinkMessage={skillLinkMessage}
    installingPackage={installingPackage}
    installResult={installResult}
    onAddSkill={(link) => void persist({ ...agents, skill_profiles: [...agents.skill_profiles, buildSkillProfile(link, agents.skill_profiles)] }, `Added skill profile "${link.name}".`)}
    onInstallSkill={(link) => void handleInstallSkill(link)}
    onDeleteSkill={(id) => void persist({ ...agents, skill_profiles: agents.skill_profiles.filter((skill) => skill.id !== id) }, "Skill profile removed.")}
    busy={busy}
    error={error}
    message={message}
  />;

  const terminal = terminalSlug ? (
    <TerminalDialog
      slug={terminalSlug}
      agent={fleet.find((agent) => agent.slug === terminalSlug) ?? null}
      onSend={handleSend}
      onStop={async (slug) => {
        await handleStopAgent(slug);
        setTerminalSlug(null);
      }}
      onClose={() => setTerminalSlug(null)}
      busy={busy}
    />
  ) : null;

  if (configurationOnly) return configuration;

  return <>{page}{terminal}{renderConfiguration ? configuration : null}</>;
}
