import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { isGitCommitCall, parseCommitOutput } from "./git-commit.js";
import { ensureTodoBranch } from "../approvals/github.js";
import { join } from "node:path";
import type {
  Actor,
  AdapterTransport,
  AgentAdapterManifest,
  AgentHandle,
  AgentProfile,
  AgentStatus,
  EnvironmentKind,
  EnvironmentRecord,
  KickoffReport,
  KonductorConfig,
  ReasoningEffort,
  RunKind,
  RunPolicy,
  RunSummary,
  Session,
  SessionEvent,
  SessionEventPayload,
  SessionVisibility,
  TakeoverAttach,
  TakeoverStatus,
  TakeoverTarget,
  TokenUsage,
  TransportCapabilities,
  TransportKind,
} from "@konductor/schema";
import { StructuredTransportKindSchema, harnessCapabilities, resolveRunPolicy } from "@konductor/schema";
import {
  DEFAULT_OTEL_ENV,
  appendEvents,
  appendRunLog,
  appendUpdate,
  createSession,
  ensureInternalProfileToken,
  forkSession,
  getEnvironment,
  getSession,
  hostGlobal,
  incrementRunCounters,
  isInstanceConfigured,
  listEvents,
  listEventsWithAncestry,
  listGlobalRuns,
  patchRunSummary,
  readConfig,
  readGlobalRunSummary,
  readInstanceSettings,
  readProviderSecret,
  releaseBranchLeases,
  revokeSessionTokens,
  updateSession,
  writeRunLog,
  writeRunSummary,
} from "@konductor/store";
import {
  StatusTracker,
  TmuxTransport,
  TmuxTransportDriver,
  TmuxTransportSession,
  adapterRuntime,
  adapterSetupDir,
  buildArgv,
  buildHarnessEnv,
  classifyScreen,
  defaultAdapterTransport,
  resolveAdapter,
  resolveAdapterBinary,
  resolveModel,
  selectTransport,
  sshAttachCommand,
  takeoverArgv,
  uniqueSlug,
  type AgentTransportDriver,
  type McpServerSpec,
  type PermissionMode,
  type ProcessLauncher,
  type TransportSession,
  type TransportStartSpec,
} from "@konductor/agents";
import { attachUnsupported, type EnvironmentHandle } from "@konductor/environments";
import { HostApiError } from "../errors.js";
import { composePrompt, projectMemoryBlock, repositoriesBlock } from "../prompt.js";
import { gitPushCommand, parsePushOutput, pushMessage, type PushedRef } from "./git-push.js";
import type { EnvironmentManager } from "./environments.js";
import { requireProjectEntry, resolveLaunchPlan, type LaunchPlan, type LaunchRunRequest } from "./launch-plan.js";
import { primedPrompt, recentText, transcriptSummary } from "./transcript.js";
import {
  LIVE_SESSION_STATUSES,
  agentLabelFromRun,
  commandSummary,
  excerpt,
  kickoffMessage,
  sanitizeEnv,
  sessionStatusFor,
  startupLog,
  syncProjectRegistry,
  writeTaskFile,
} from "./util.js";

export type PermissionRequested = Extract<SessionEventPayload, { type: "permission.requested" }>;
export type PendingPermission = PermissionRequested & { seq: number };
type RunEnded = Extract<SessionEventPayload, { type: "run.ended" }>;

/** Decides a permission request without the operator (consolidation sessions). */
export type AutoPermission = (request: PermissionRequested) => "allow" | "deny" | null;

/**
 * Server-mode ownership and approvals, plugged in by the host (`ApprovalService`).
 * Without one the supervisor behaves as a local instance always did.
 */
export interface SessionPolicy {
  /** Refuse (throw) or defer a launch before anything is provisioned. */
  beforeLaunch(input: {
    projectId: string;
    body: LaunchRunRequest;
    profile: AgentProfile;
    environmentKind: EnvironmentKind;
    config: KonductorConfig;
  }): Promise<void>;
  /** The MCP identity for a session, or null to use the profile's own token. */
  sessionIdentity(input: { projectId: string; profile: AgentProfile; sessionId: string; ownerUserId: string | null }): Promise<{ token: string; profileId: string } | null>;
  /** Decide a harness permission prompt now, or return null to leave it for a person. */
  onPermissionRequested(live: LiveRun, request: PermissionRequested): Promise<{ decision: "allow" | "deny"; message: string | null } | null>;
  /** A person answered an open prompt inline. */
  onPermissionAnswered(live: LiveRun, requestId: string, decision: "allow" | "deny", actor: Actor | null): Promise<void>;
  /** The run ended with these prompts still open. */
  onRunEnded(live: LiveRun, openRequestIds: string[]): Promise<void>;
  /** Usage was recorded; return a reason to pause the session (budget reached). */
  onUsage(live: LiveRun): Promise<string | null>;
}

/** How a run is meant to end, when the host ends it. */
type EndIntent = null | "stop" | "handoff" | "suspend";

type TmuxExtras = { tmux?: { argv?: string[]; slug?: string; session?: string } };

type TmuxState = {
  handle: AgentHandle;
  lastScreen: string;
  poller: ReturnType<typeof setInterval> | null;
  pendingKickoff: string | null;
  kickoffDeadline: number;
};

/** One attached run: a transport driving a harness for a session. */
export type LiveRun = {
  sessionId: string;
  projectId: string;
  repoPath: string;
  runId: string;
  slug: string;
  kind: TransportKind;
  transport: TransportSession;
  capabilities: TransportCapabilities;
  /** Structured transport block the session uses (also for takeover argv); null for plain tmux. */
  adapterTransport: AdapterTransport | null;
  /** For a takeover run: the structured transport to hand back to. */
  structuredKind: TransportKind | null;
  manifest: AgentAdapterManifest;
  profile: AgentProfile;
  binary: string | null;
  environment: { record: EnvironmentRecord; handle: EnvironmentHandle } | null;
  tracker: StatusTracker;
  status: AgentStatus;
  reason: string | null;
  pending: Map<string, PendingPermission>;
  /** request id → who answered, stamped onto the transport's permission.resolved. */
  answeredBy: Map<string, string | null>;
  /** request id → the person who answered (R3). */
  answeredActors: Map<string, Actor | null>;
  /** Messages people sent, matched to the transport's `message.user` echo (R3). */
  messageActors: Array<{ text: string; actor: Actor }>;
  /** Who started this run (launch, resume, takeover), stamped on `run.started`. */
  startActor: Actor | null;
  /** Who stopped it, stamped on the closing `status.changed`. */
  stopActor?: Actor | null;
  autoPermission: AutoPermission | null;
  endIntent: EndIntent;
  ended: RunEnded | null;
  done: Promise<void>;
  tmux: TmuxState | null;
  /** Everything needed to start another run of the same harness (takeover, hand-back). */
  baseSpec: Omit<TransportStartSpec, "launcher" | "adapter_transport" | "run_id" | "initial_prompt">;
  /** Runs after the run is finalized; takeover and hand-back chain the next run here. */
  afterEnd: (() => Promise<void>) | null;
  /** A structured run started without a message waits for one: idle, not starting. */
  idleOnStart: boolean;
  onEnded: ((live: LiveRun) => Promise<void> | void) | null;
  /** Effort and limits this run holds, and how; null for runs without a policy. */
  policy: RunPolicy | null;
  /** Set once a Konductor-enforced limit has stopped the run. */
  limitStopped?: boolean;
  /** tool_call_id → command of an in-flight `git push`, logged by the host when it succeeds. */
  pushes: Map<string, string>;
  /** Who sent the latest operator message; pushes are attributed to them. */
  promptAuthor: string | null;
};

export type SupervisorOptions = {
  drivers: Partial<Record<TransportKind, AgentTransportDriver>>;
  environments: EnvironmentManager;
  hostPort: number;
  /** `packages/cli/src/index.ts`, for the stdio MCP server command. */
  cliScript: string;
  /** Push a payload to the run's terminal WebSocket subscribers. */
  emitTerminal?: (runId: string, payload: unknown) => void;
  /** The fleet grew or shrank (host idle shutdown bookkeeping). */
  onFleetChange?: () => void;
  /** Event batching window. */
  flushMs?: number;
  /** tmux screen sample interval. */
  screenPollMs?: number;
  /** Whether tmux is installed; injectable for tests. */
  tmuxAvailable?: () => Promise<boolean>;
  /** Whether this host runs inside a container; injectable for tests. */
  containerized?: () => boolean;
  /** Server-mode ownership and approvals. */
  policy?: SessionPolicy;
  /**
   * Standing permission rules for a session whose run was not started with
   * `autoPermission` (a persistent agent's chat session after a resume).
   */
  sessionPermissions?: (sessionId: string) => AutoPermission | null;
  /** Permission mode a resumed session must keep instead of its profile's. */
  sessionPermissionMode?: (sessionId: string) => PermissionMode | null;
};

export type LaunchExtras = {
  /** Use this MCP identity instead of the profile's internal token (consolidation). */
  identity?: { token: string; profileId: string };
  autoPermission?: AutoPermission;
  permissionMode?: PermissionMode;
  /** Use this text as the whole first message instead of composing a brief. */
  brief?: string;
  /** The launch was approved (or needs none): skip the policy's launch check. */
  approved?: boolean;
  /** Who launched it (R3). */
  actor?: Actor | null;
  onEnded?: (live: LiveRun) => Promise<void> | void;
};

export type TakeoverResult = {
  run: RunSummary;
  attach: TakeoverAttach;
  /** `attach.command`, for CLI versions that predate `attach`. */
  attach_command: string;
  terminal_ws: string;
};

const KICKOFF_TIMEOUT_MS = 5 * 60 * 1000;
const BOUNDARY_WAIT_MS = 30_000;

function isStructured(kind: TransportKind | null | undefined): boolean {
  return Boolean(kind && StructuredTransportKindSchema.safeParse(kind).success);
}

/** Resolved harness context for a session that is not being launched fresh. */
type SessionContext = {
  config: KonductorConfig;
  profile: AgentProfile;
  manifest: AgentAdapterManifest;
  binary: string | null;
  selection: ReturnType<typeof resolveModel>;
  repoPath: string;
};

export class SessionSupervisor {
  private readonly live = new Map<string, LiveRun>();
  private readonly runIndex = new Map<string, string>();
  private readonly listeners = new Set<(session: Session) => void>();
  private readonly tmuxDriver: TmuxTransportDriver | null;
  private readonly tmux: TmuxTransport;

  constructor(private readonly options: SupervisorOptions) {
    const driver = options.drivers.tmux;
    this.tmuxDriver = driver instanceof TmuxTransportDriver ? driver : null;
    this.tmux = this.tmuxDriver?.tmux ?? new TmuxTransport();
  }

  private tmuxAvailable(): Promise<boolean> {
    return (this.options.tmuxAvailable ?? (() => TmuxTransport.available()))();
  }

  // ---- observation -------------------------------------------------------------

  /** Called with the stored session after every host-side status or field change. */
  onSessionChange(listener: (session: Session) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async patchSession(id: string, patch: Parameters<typeof updateSession>[1]): Promise<Session | null> {
    const updated = await updateSession(id, patch);
    if (updated) for (const listener of [...this.listeners]) {
      try {
        listener(updated);
      } catch {
        // A failing listener must not break the supervisor.
      }
    }
    return updated;
  }

  /** The approval service keeps this badge in step with deferred requests. */
  async setWaitingApproval(sessionId: string, waiting: boolean): Promise<void> {
    const session = await getSession(sessionId);
    if (session && session.waiting_approval !== waiting) await this.patchSession(sessionId, { waiting_approval: waiting });
  }

  liveRuns(): LiveRun[] {
    return [...this.live.values()];
  }

  liveBySession(sessionId: string): LiveRun | null {
    return this.live.get(sessionId) ?? null;
  }

  liveByRun(runId: string): LiveRun | null {
    const sessionId = this.runIndex.get(runId);
    return sessionId ? this.live.get(sessionId) ?? null : null;
  }

  liveBySlug(slug: string): LiveRun | null {
    for (const live of this.live.values()) if (live.slug === slug) return live;
    return null;
  }

  get size(): number {
    return this.live.size;
  }

  capabilitiesFor(kind: TransportKind): TransportCapabilities | null {
    return this.options.drivers[kind]?.capabilities ?? null;
  }

  pendingPermissions(sessionId: string): PendingPermission[] {
    return [...(this.live.get(sessionId)?.pending.values() ?? [])];
  }

  /** Screen text for a tmux run, or recent transcript lines for a structured one. */
  async readText(live: LiveRun, options: { source?: "visible" | "scrollback"; lines?: number; ansi?: boolean } = {}): Promise<string> {
    if (live.tmux) return this.tmux.read(live.tmux.handle, options);
    return recentText(await listEvents(live.sessionId), options.lines ?? 40);
  }

  attachCommand(live: LiveRun): string {
    return live.tmux ? this.tmux.attachCommand(live.tmux.handle) : `konductor session attach ${live.sessionId}`;
  }

  // ---- launch ------------------------------------------------------------------

  /** The environment kind for a launch: request, profile, configured instance default, else v1 behaviour. */
  private environmentKind(body: LaunchRunRequest, profile: AgentProfile): EnvironmentKind {
    if (body.environment_kind) return body.environment_kind;
    if (body.worktree === true) return "worktree";
    if (profile.environment) return profile.environment;
    // An unconfigured local instance behaves as v1: in place unless the profile
    // asks for a worktree. The instance default applies once setup has run.
    try {
      if (isInstanceConfigured()) return readInstanceSettings().default_environment;
    } catch {
      // No host database yet.
    }
    return (body.worktree ?? profile.worktree) ? "worktree" : "local";
  }

  private publicUrl(): string | null {
    try {
      return readInstanceSettings().public_url;
    } catch {
      return null;
    }
  }

  /** Refuse kinds that need the agent to reach Konductor when nothing public is configured. */
  private assertReachable(kind: EnvironmentKind): void {
    const provider = this.options.environments.registry.get(kind);
    if (provider.capabilities.requires_public_mcp && !this.publicUrl()) {
      throw new HostApiError(`The ${kind} environment needs a public URL for this instance.`, {
        status: 400,
        code: "PUBLIC_URL_REQUIRED",
        hint: "Run `konductor setup --server` (or set public_url) so the agent can call back into Konductor's /mcp endpoint.",
      });
    }
  }

  /** Konductor's MCP server as the harness should reach it from inside the environment. */
  private mcpServers(kind: EnvironmentKind, projectId: string, repoPath: string, token: string, env: Record<string, string>): Record<string, McpServerSpec> {
    const provider = this.options.environments.registry.get(kind);
    const publicUrl = this.publicUrl();
    if (provider.capabilities.requires_public_mcp) {
      if (!publicUrl) throw new HostApiError("No public URL is configured.", { status: 400, code: "PUBLIC_URL_REQUIRED" });
      return { konductor: { type: "http", url: `${publicUrl.replace(/\/+$/, "")}/mcp`, headers: { Authorization: `Bearer ${token}` } } };
    }
    const runEnv: Record<string, string> = {};
    for (const key of Object.keys(env)) if (key.startsWith("KONDUCTOR_")) runEnv[key] = env[key]!;
    if (kind === "docker") {
      // The container has no host database; it talks to the host's agent API instead.
      const hostUrl = publicUrl ?? `http://host.docker.internal:${this.options.hostPort}`;
      return {
        konductor: {
          type: "stdio",
          command: "konductor",
          args: ["mcp", "serve", "--host", hostUrl, "--project", projectId],
          env: { KONDUCTOR_ACCESS_TOKEN: token },
        },
      };
    }
    return {
      konductor: {
        type: "stdio",
        command: process.execPath,
        args: ["run", this.options.cliScript, "mcp", "serve"],
        env: {
          ...runEnv,
          KONDUCTOR_ACCESS_TOKEN: token,
          KONDUCTOR_PROJECT_DIR: repoPath,
          ...(process.env["KONDUCTOR_HOME"] ? { KONDUCTOR_HOME: process.env["KONDUCTOR_HOME"] } : {}),
        },
      },
    };
  }

  async launch(projectId: string, body: LaunchRunRequest, extras: LaunchExtras = {}): Promise<{ session: Session; run: RunSummary }> {
    const plan = await resolveLaunchPlan(projectId, body);
    const { profile, manifest, repoPath, config } = plan;
    const envKind = this.environmentKind(body, profile);
    this.assertReachable(envKind);
    this.assertConcurrency(projectId, config);
    if (this.options.policy && !extras.approved) {
      await this.options.policy.beforeLaunch({ projectId, body, profile, environmentKind: envKind, config });
    }
    // The hosted runtime is its own transport.
    const pin: TransportKind | null = envKind === "managed" ? "managed_agents" : body.transport ?? profile.transport ?? null;
    if (pin === "tmux" && !(await this.tmuxAvailable())) throw tmuxMissing();

    const runId = randomUUID();
    const sessionId = `ses_${randomUUID()}`;
    const slug = uniqueSlug(body.slug ?? profile.id, this.liveRuns().map((live) => live.slug));
    // A session on exactly one to-do works on that to-do's branch (GitHub projects).
    const todoGit = plan.todoIds.length === 1 && config.github?.repo && !plan.repository && envKind !== "local" && envKind !== "managed"
      ? await ensureTodoBranch(projectId, plan.todoIds[0]!, { requester_user_id: body.owner_user_id ?? null, session_id: sessionId }).catch(() => null)
      : null;
    const environment = await this.options.environments.provision(projectId, repoPath, {
      kind: envKind,
      // To-do branches live in the project's own GitHub repository.
      branch: todoGit?.branch ?? null,
      ...(todoGit ? { base_ref: todoGit.base } : {}),
      repository_id: plan.repository?.id ?? null,
      env: {},
    }, { sessionId });

    let selection: Awaited<ReturnType<typeof selectTransport>>;
    try {
      selection = await selectTransport(manifest, pin, { launcher: environment.handle, drivers: this.options.drivers });
    } catch (error) {
      throw new HostApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "TRANSPORT_UNAVAILABLE" });
    }
    const driver = selection.driver;
    if (driver.kind === "tmux" && pin !== "tmux" && !(await this.tmuxAvailable())) throw tmuxMissing();

    let identity: { token: string; profileId: string };
    if (extras.identity) identity = extras.identity;
    else {
      identity = await this.options.policy?.sessionIdentity({ projectId, profile, sessionId, ownerUserId: body.owner_user_id ?? null })
        ?? { token: (await ensureInternalProfileToken(projectId, profile.id, profile.title)).token, profileId: profile.id };
    }
    const mcpWanted = profile.default_mcp !== false;
    let runtime: Awaited<ReturnType<typeof adapterRuntime>> = { binary: plan.resolvedBinary, args: [], env: {} };
    let mcpStatus = mcpWanted ? "enabled through the transport" : "disabled by profile";
    let mcpEnabled = mcpWanted;
    if (driver.kind === "tmux") {
      // The terminal path keeps v1's isolated harness config for MCP.
      mcpEnabled = mcpWanted && manifest.mcp.kind !== "none";
      if (mcpWanted && manifest.mcp.kind === "none") mcpStatus = `unsupported by the ${manifest.title} adapter`;
      else if (mcpEnabled) {
        try {
          runtime = await adapterRuntime(manifest);
          mcpStatus = `enabled from ${adapterSetupDir(manifest)}`;
        } catch (error) {
          throw new HostApiError(error instanceof Error ? error.message : String(error), {
            status: 400,
            code: "ADAPTER_SETUP_REQUIRED",
            hint: `Run \`konductor adapters setup ${manifest.id}\`, then launch again.`,
          });
        }
      }
    }

    const memory = await projectMemoryBlock(projectId, config.memory);
    const composed = extras.brief ? null : await composePrompt(
      repoPath, body.prompt, plan.packs, plan.featureItemIds, plan.todoIds, body.decision_id, runId, projectId,
      profile, plan.label, plan.source, mcpEnabled, plan.orchestration, memory, {},
      repositoriesBlock(repoPath, config, plan.repository?.id ?? null),
      config.agents?.prompt_packs ?? [],
    );
    const brief = extras.brief ?? composed!.text;
    const kickoff: KickoffReport | null = composed?.kickoff ?? null;
    // How the run's effort and limits are held on the transport actually selected.
    const caps = harnessCapabilities(manifest, driver.kind);
    const policy = resolveRunPolicy(caps, {
      effort: plan.effort, ...plan.limits, max_subagents: plan.orchestration?.max_subagents ?? null,
    });
    const featureTitle = extras.brief ? null : (await composeFeatureTitle(repoPath, plan));

    const envInput = this.runEnvInput(plan, {
      runId, sessionId, slug, token: identity.token, profileId: identity.profileId,
      decisionId: body.decision_id ?? null, telemetry: driver.kind === "tmux",
    });
    for (const [key, value] of Object.entries(runtime.env)) envInput[key] = value;
    const env = buildHarnessEnv(manifest, process.env, envInput);

    const workdir = environment.handle.workdir;
    let argv: string[];
    let kickoffText: string | null = null;
    if (driver.kind === "tmux") {
      const taskFile = await writeTaskFile(workdir, runId, brief);
      const runtimeManifest = runtime.binary ? { ...manifest, binary: runtime.binary } : manifest;
      argv = buildArgv(runtimeManifest, profile, { provider: plan.selection.provider.id, model: plan.selection.argument ?? undefined, task_file: taskFile }, runtime.args);
      kickoffText = kickoffMessage(taskFile, workdir);
    } else {
      argv = [driver.kind, profile.binary ?? manifest.binary];
    }

    const title = body.title?.trim() || featureTitle || excerpt(body.prompt.trim().split("\n")[0] ?? "Session", 80);
    const session = await createSession({
      id: sessionId,
      project_id: projectId,
      profile_id: profile.id,
      adapter_id: manifest.id,
      title,
      transport: driver.kind,
      environment_id: environment.record.id,
      owner_user_id: body.owner_user_id ?? null,
      visibility: (body.visibility ?? "project") as SessionVisibility,
      status: "starting",
      active_run_id: runId,
      provider: plan.selection.provider.id,
      model: plan.selection.model,
      feature_item_ids: plan.featureItemIds,
      todo_ids: plan.todoIds,
      repository_id: plan.repository?.id ?? null,
      decision_id: body.decision_id ?? null,
      branch: environment.record.spec.branch ?? branchOf(environment.handle),
    });

    const summary = this.runSummary({
      runId, session, slug, repoPath, profile, manifest, kind: driver.kind, runKind: "launch",
      environment, argv, envInput, prompt: body.prompt, plan, featureTitle,
      tmuxSession: config.host?.tmux_session ?? "konductor", policy, kickoff,
    });
    await writeRunSummary(repoPath, summary);
    await writeRunLog(repoPath, runId, startupLog(summary, body.prompt, plan.packs, mcpStatus, `${envKind} (${environment.record.id})`)
      + policyLog(policy, caps.effort_levels, kickoff));
    await appendUpdate(repoPath, {
      kind: "milestone",
      subject: "agent",
      action: "created",
      message: `Queued ${plan.label} agent "${slug}"${
        plan.todoIds.length > 0
          ? ` for ${plan.todoIds.length > 1 ? `${plan.todoIds.length} selected to-dos` : `to-do "${plan.todoIds[0]}"`}`
          : featureTitle
            ? ` for ${plan.featureItemIds.length > 1 ? `${plan.featureItemIds.length} selected features` : `feature "${featureTitle}"`}`
            : ""
      }.`,
      agent: "konductor-host",
      run_id: runId,
      profile_id: profile.id,
      feature_item_id: plan.featureItemIds[0] ?? null,
      source: plan.source,
      task_state: "started",
    });
    await incrementRunCounters(repoPath, runId, { updates: 1 });

    const spec: TransportStartSpec & TmuxExtras = {
      session_id: sessionId,
      run_id: runId,
      manifest,
      adapter_transport: selection.adapter_transport ?? (null as unknown as AdapterTransport),
      launcher: environment.handle,
      env,
      model: plan.selection.argument ?? null,
      provider: plan.selection.provider.id,
      initial_prompt: driver.kind === "tmux" ? null : brief,
      initial_prompt_author: "konductor",
      mcp_servers: mcpWanted && driver.kind !== "tmux" ? this.mcpServers(envKind, projectId, repoPath, identity.token, env) : {},
      permission_mode: extras.permissionMode ?? profile.permission_mode ?? "ask",
      binary: profile.binary ?? null,
      run_kind: "launch",
      ...transportPolicy(policy, caps.effort_levels),
      ...(driver.kind === "tmux" ? { tmux: { argv, slug, session: config.host?.tmux_session ?? "konductor" } } : {}),
    };
    if (driver.kind === "managed_agents") spec.adapter_transport = await this.managedOptions(spec.adapter_transport, environment);

    const run = await this.startRun({
      session, summary, driver, spec, profile, manifest, environment, slug, kickoff: kickoffText, policy,
      structuredKind: null, label: plan.label, source: plan.source,
      autoPermission: extras.autoPermission ?? null, onEnded: extras.onEnded ?? null,
      actor: extras.actor ?? null,
    });
    await syncProjectRegistry(repoPath, projectId, profile.id);
    return { session: (await getSession(sessionId))!, run };
  }

  /** KONDUCTOR_* attribution for the harness environment (redacted copies go on the run record). */
  private runEnvInput(
    plan: Pick<LaunchPlan, "featureItemIds" | "todoIds" | "source" | "orchestration" | "subagentArgument" | "providerConnection" | "providerSecret" | "profile" | "manifest">,
    run: { runId: string; sessionId: string; slug: string; token: string; profileId: string; decisionId: string | null; telemetry: boolean },
  ): Record<string, string | undefined> {
    const { orchestration, manifest, profile, providerConnection, providerSecret } = plan;
    return {
      KONDUCTOR_RUN_ID: run.runId,
      KONDUCTOR_SESSION_ID: run.sessionId,
      // Tells `konductor mcp serve` and the OTLP receiver whether this is a terminal run.
      KONDUCTOR_TRANSPORT: run.telemetry ? "tmux" : "structured",
      KONDUCTOR_PROFILE_ID: run.profileId,
      KONDUCTOR_AGENT_SLUG: run.slug,
      KONDUCTOR_FEATURE_ITEM_ID: plan.featureItemIds[0] ?? undefined,
      KONDUCTOR_FEATURE_ITEM_IDS: plan.featureItemIds.length > 0 ? plan.featureItemIds.join(",") : undefined,
      KONDUCTOR_TODO_ID: plan.todoIds[0] ?? undefined,
      KONDUCTOR_TODO_IDS: plan.todoIds.length > 0 ? plan.todoIds.join(",") : undefined,
      KONDUCTOR_DECISION_ID: run.decisionId ?? undefined,
      KONDUCTOR_RUN_SOURCE: plan.source,
      KONDUCTOR_LAUNCH_MODE: orchestration ? "orchestrator" : "single",
      ...(orchestration
        ? {
          KONDUCTOR_MAX_SUBAGENTS: String(orchestration.max_subagents),
          KONDUCTOR_SUBAGENT_MODEL: orchestration.subagent_model ?? undefined,
          ...(manifest.subagents?.model_env && plan.subagentArgument ? { [manifest.subagents.model_env]: plan.subagentArgument } : {}),
        }
        : {}),
      KONDUCTOR_ACCESS_TOKEN: run.token,
      ...(providerConnection ? { KONDUCTOR_PROVIDER_ENDPOINT: providerConnection.endpoint } : {}),
      ...(providerConnection?.auth_env && providerSecret ? { [providerConnection.auth_env]: providerSecret } : {}),
      // OTLP attribution is best-effort and only meaningful for terminal runs;
      // structured transports report exact usage as events.
      ...(run.telemetry && manifest.telemetry.kind === "otel_env" ? DEFAULT_OTEL_ENV : {}),
      ...profile.default_env,
    };
  }

  private runSummary(input: {
    runId: string; session: Session; slug: string; repoPath: string; profile: AgentProfile; manifest: AgentAdapterManifest;
    kind: TransportKind; runKind: RunKind; environment: { record: EnvironmentRecord; handle: EnvironmentHandle } | null;
    argv: string[]; envInput: Record<string, string | undefined>; prompt: string;
    plan?: Pick<LaunchPlan, "orchestration" | "packs" | "source"> | null; featureTitle?: string | null; tmuxSession: string;
    policy?: RunPolicy | null; kickoff?: KickoffReport | null;
  }): RunSummary {
    const { session, environment } = input;
    return {
      schema_version: "0.3.0",
      id: input.runId,
      project_id: session.project_id,
      repo_path: input.repoPath,
      profile_id: input.profile.id,
      profile_title: input.profile.title,
      adapter_id: input.manifest.id,
      slug: input.slug,
      provider: session.provider,
      model: session.model,
      orchestration: input.plan?.orchestration ?? null,
      session_id: session.id,
      run_kind: input.runKind,
      environment_id: environment?.record.id ?? null,
      usage: input.kind === "tmux" ? null : { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null },
      policy: input.policy ?? null,
      kickoff: input.kickoff ?? null,
      transport: input.kind,
      session_name: input.kind === "tmux" ? input.tmuxSession : null,
      window_id: null,
      pane_id: null,
      agent_status: "starting",
      worktree_path: environment?.record.kind === "worktree" ? environment.handle.workdir : null,
      branch: session.branch,
      feature_item_ids: session.feature_item_ids,
      feature_item_id: session.feature_item_ids[0] ?? null,
      todo_ids: session.todo_ids,
      todo_id: session.todo_ids[0] ?? null,
      feature_item_title: input.featureTitle ?? null,
      decision_id: session.decision_id,
      prompt_excerpt: excerpt(input.prompt, 220),
      prompt_packs: input.plan?.packs.map((pack) => pack.id) ?? [],
      source: input.plan?.source ?? "dashboard",
      command: commandSummary(input.argv),
      env_summary: sanitizeEnv(input.envInput),
      working_directory: environment?.handle.workdir || input.repoPath,
      status: "queued",
      started_at: new Date().toISOString(),
      ended_at: null,
      exit_code: null,
      log_path: join(hostGlobal().logsDir, `${input.runId}.log`),
      repo_log_path: join(input.repoPath, ".konductor", "runs", `${input.runId}.log`),
      status_write_count: 0,
      update_count: 0,
      last_status_at: null,
      last_error: null,
      terminal_preview: "",
      bootstrap_state: input.kind === "tmux" ? "starting" : "task_sent",
      bootstrap_reason: null,
    };
  }

  /** Managed Agents: reuse provisioned agent and environment ids, and keep new ones. */
  private async managedOptions(adapterTransport: AdapterTransport, environment: { record: EnvironmentRecord }): Promise<AdapterTransport> {
    const base = adapterTransport ?? defaultAdapterTransport("managed_agents");
    const ids = await readManagedIds();
    return {
      ...base,
      options: {
        ...base.options,
        ...(ids.agent_id && !base.options["agent_id"] ? { agent_id: ids.agent_id } : {}),
        ...(environment.record.external_id ? { environment_id: environment.record.external_id } : {}),
      },
    };
  }

  // ---- run lifecycle -------------------------------------------------------------

  private async startRun(input: {
    session: Session;
    summary: RunSummary;
    driver: AgentTransportDriver;
    spec: TransportStartSpec & TmuxExtras;
    profile: AgentProfile;
    manifest: AgentAdapterManifest;
    environment: { record: EnvironmentRecord; handle: EnvironmentHandle } | null;
    slug: string;
    kickoff: string | null;
    structuredKind: TransportKind | null;
    label: string;
    source: "dashboard" | "cli";
    autoPermission: AutoPermission | null;
    onEnded: ((live: LiveRun) => Promise<void> | void) | null;
    actor?: Actor | null;
    policy?: RunPolicy | null;
  }): Promise<RunSummary> {
    const { session, summary, driver, spec } = input;
    const repoPath = summary.repo_path;
    let transport: TransportSession;
    try {
      transport = await driver.start(spec);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await patchRunSummary(repoPath, summary.id, {
        status: "failed", agent_status: "dead", ended_at: new Date().toISOString(), exit_code: null, last_error: message,
      });
      await appendRunLog(repoPath, summary.id, `[konductor host] Failed to start ${input.label}: ${message}\n`);
      await appendEvents(session.id, summary.id, [
        { type: "error", message, fatal: true },
        { type: "run.ended", outcome: "failed", exit_code: null, error: message },
      ]).catch(() => {});
      await this.patchSession(session.id, { status: "failed", active_run_id: null });
      await appendUpdate(repoPath, {
        kind: "milestone", subject: "agent", action: "failure",
        message: `${input.label} agent "${input.slug}" failed before launch: ${message}.`,
        agent: "konductor-host", run_id: summary.id, profile_id: input.profile.id,
        feature_item_id: summary.feature_item_id, source: input.source, task_state: "failed",
      });
      await incrementRunCounters(repoPath, summary.id, { updates: 1 });
      await syncProjectRegistry(repoPath, session.project_id, input.profile.id);
      throw new HostApiError(`${input.label} could not be started.`, {
        status: 500,
        code: "AGENT_LAUNCH_FAILED",
        hint: `Inspect ${summary.log_path}, or \`konductor session show ${session.id}\`.`,
        details: [`Run ID: ${summary.id}`, `Session: ${session.id}`, `Command: ${summary.command}`, `Launch error: ${message}`],
        run_id: summary.id,
      });
    }

    const tmuxHandle = transport instanceof TmuxTransportSession ? transport.agentHandle : null;
    const live: LiveRun = {
      sessionId: session.id,
      projectId: session.project_id,
      repoPath,
      runId: summary.id,
      slug: input.slug,
      kind: driver.kind,
      transport,
      capabilities: driver.capabilities,
      adapterTransport: driver.kind === "tmux" ? null : spec.adapter_transport,
      structuredKind: input.structuredKind,
      manifest: input.manifest,
      profile: input.profile,
      binary: spec.binary ?? null,
      environment: input.environment,
      tracker: new StatusTracker(),
      status: "starting",
      reason: null,
      pending: new Map(),
      answeredBy: new Map(),
      answeredActors: new Map(),
      messageActors: [],
      startActor: input.actor ?? null,
      autoPermission: input.autoPermission,
      endIntent: null,
      ended: null,
      done: Promise.resolve(),
      tmux: tmuxHandle
        ? { handle: tmuxHandle, lastScreen: "", poller: null, pendingKickoff: input.kickoff, kickoffDeadline: Date.now() + KICKOFF_TIMEOUT_MS }
        : null,
      baseSpec: {
        session_id: spec.session_id, manifest: spec.manifest, env: spec.env, model: spec.model, provider: spec.provider,
        mcp_servers: spec.mcp_servers, permission_mode: spec.permission_mode, binary: spec.binary ?? null,
      },
      afterEnd: null,
      idleOnStart: driver.kind !== "tmux" && !spec.initial_prompt,
      onEnded: input.onEnded,
      policy: input.policy ?? null,
      pushes: new Map(),
      promptAuthor: session.owner_user_id ?? null,
    };
    if (input.structuredKind && driver.kind === "tmux") live.adapterTransport = spec.adapter_transport ?? null;
    if (input.environment) this.options.environments.cancelIdle(input.environment.record.id);
    this.live.set(session.id, live);
    this.runIndex.set(summary.id, session.id);
    this.options.onFleetChange?.();

    const running = (await patchRunSummary(repoPath, summary.id, {
      status: "running",
      agent_status: "starting",
      ...(tmuxHandle ? { pane_id: tmuxHandle.pane_id, window_id: tmuxHandle.window_id, session_name: tmuxHandle.session_name } : {}),
    })) ?? summary;
    await this.patchSession(session.id, { active_run_id: summary.id, transport: driver.kind, status: "starting" });
    await appendRunLog(repoPath, summary.id, tmuxHandle
      ? `[konductor host] ${input.label} started in tmux window ${tmuxHandle.window_id} (pane ${tmuxHandle.pane_id}).\n[konductor host] Attach: ${this.tmux.attachCommand(tmuxHandle)}\n`
      : `[konductor host] ${input.label} started over ${driver.kind}.\n`);
    if (summary.run_kind === "launch") {
      await appendUpdate(repoPath, {
        kind: "brief", subject: "agent", action: "edited", message: `${input.label} agent "${input.slug}" started.`,
        agent: "konductor-host", run_id: summary.id, profile_id: input.profile.id,
        feature_item_id: summary.feature_item_id, source: input.source,
      });
      await incrementRunCounters(repoPath, summary.id, { updates: 1 });
    }

    live.done = this.pump(live);
    if (live.tmux) setTimeout(() => this.startScreenPoller(live), input.manifest.ready_delay_ms);
    return running;
  }

  /** R3: the person behind a transport event, when a person caused it. */
  private actorFor(live: LiveRun, event: SessionEventPayload): Actor | null {
    if (event.type === "run.started") return live.startActor;
    if (event.type === "permission.resolved") return live.answeredActors.get(event.request_id) ?? null;
    if (event.type === "message.user") {
      const index = live.messageActors.findIndex((entry) => entry.text === event.text);
      if (index >= 0) return live.messageActors.splice(index, 1)[0]!.actor;
    }
    return null;
  }

  /** Persist events in small batches and fold them into session and run status. */
  private async pump(live: LiveRun): Promise<void> {
    const flushMs = this.options.flushMs ?? 30;
    let buffer: SessionEventPayload[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let chain: Promise<void> = Promise.resolve();
    const flush = (): Promise<void> => {
      if (timer) clearTimeout(timer);
      timer = null;
      const batch = coalesceDeltas(buffer);
      buffer = [];
      if (batch.length === 0) return chain;
      const actors = batch.map((event) => this.actorFor(live, event));
      chain = chain.then(async () => {
        try {
          const events = await appendEvents(live.sessionId, live.runId, batch, actors);
          await this.applyEvents(live, events);
        } catch (error) {
          process.stderr.write(`[konductor host] could not record events for ${live.sessionId}: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      });
      return chain;
    };
    /** Shell calls that ran `git commit`, by tool call id, until they complete. */
    const commitCalls = new Set<string>();
    try {
      for await (const raw of live.transport.events()) {
        let event = raw;
        if (event.type === "tool.started" && isGitCommitCall(event.name, event.input)) commitCalls.add(event.tool_call_id);
        if (event.type === "tool.completed" && commitCalls.delete(event.tool_call_id) && event.ok) {
          const commit = parseCommitOutput(event.output);
          if (commit) {
            buffer.push(event);
            event = { type: "git.commit", ...commit };
          }
        }
        if (event.type === "permission.resolved" && event.by === null && live.answeredBy.has(event.request_id)) {
          event = { ...event, by: live.answeredBy.get(event.request_id) ?? null };
        }
        buffer.push(event);
        if (event.type === "message.delta" || event.type === "terminal.output" || event.type === "thinking") {
          if (!timer) timer = setTimeout(() => void flush(), flushMs);
          if (buffer.length >= 64) await flush();
        } else {
          await flush();
        }
      }
    } catch (error) {
      buffer.push({ type: "error", message: `Transport stream failed: ${error instanceof Error ? error.message : String(error)}`, fatal: true });
    }
    if (!live.ended && !buffer.some((event) => event.type === "run.ended")) {
      // The contract guarantees one run.ended; a broken transport still gets finalized.
      buffer.push({ type: "run.ended", outcome: "failed", exit_code: null, error: "The transport stopped without ending the run." });
    }
    await flush();
    await this.finalize(live);
  }

  private async applyEvents(live: LiveRun, events: SessionEvent[]): Promise<void> {
    let harnessId: string | null = null;
    for (const event of events) {
      const payload = event.payload;
      if (payload.type === "permission.requested") {
        live.pending.set(payload.request_id, { ...payload, seq: event.seq });
        const auto = live.autoPermission ?? this.options.sessionPermissions?.(live.sessionId) ?? null;
        const decision = auto?.(payload) ?? null;
        if (decision) {
          live.answeredBy.set(payload.request_id, "konductor");
          void live.transport.respondPermission(payload.request_id, decision).catch(() => {});
        } else if (this.options.policy) {
          const verdict = await this.options.policy.onPermissionRequested(live, payload).catch((error) => {
            process.stderr.write(`[konductor host] approval policy failed for ${live.sessionId}: ${error instanceof Error ? error.message : String(error)}\n`);
            return null;
          });
          if (verdict && live.pending.has(payload.request_id)) {
            live.answeredBy.set(payload.request_id, "konductor policy");
            void live.transport.respondPermission(payload.request_id, verdict.decision, null, verdict.message).catch(() => {});
          }
        }
      }
      if (payload.type === "permission.resolved") live.pending.delete(payload.request_id);
      if (payload.type === "run.started" && payload.harness_session_id) harnessId = payload.harness_session_id;
      if (payload.type === "status.changed") live.reason = payload.reason;
      if (payload.type === "run.ended") live.ended = payload;
      if (payload.type === "message.user" && payload.author && payload.author !== "konductor") live.promptAuthor = payload.author;
      if (payload.type === "tool.started") {
        const command = gitPushCommand(payload.input);
        if (command) live.pushes.set(payload.tool_call_id, command);
      }
      if (payload.type === "tool.completed" && live.pushes.has(payload.tool_call_id)) {
        live.pushes.delete(payload.tool_call_id);
        if (payload.ok) await this.recordPush(live, parsePushOutput(payload.output));
      }
      live.tracker.apply(payload);
      if (payload.type === "run.started" && live.idleOnStart) live.tracker.apply({ type: "status.changed", status: "idle", reason: null });
    }
    harnessId ??= live.transport.harnessSessionId;
    if (events.some((event) => event.payload.type === "usage")) await this.enforceObservedBudget(live);
    if (this.options.policy && events.some((event) => event.payload.type === "usage") && !live.ended && live.endIntent === null) {
      const pause = await this.options.policy.onUsage(live).catch(() => null);
      if (pause) {
        await appendEvents(live.sessionId, live.runId, [{ type: "status.changed", status: "suspended", reason: pause }]).catch(() => {});
        void this.stop(live.sessionId, "suspend").catch(() => {});
      }
    }
    const status = live.tracker.status;
    const session = await getSession(live.sessionId);
    const patch: Parameters<typeof updateSession>[1] = {};
    if (harnessId && session && session.harness_session_id !== harnessId && live.kind !== "tmux") patch.harness_session_id = harnessId;
    // run.ended is applied by finalize, which knows why the run ended.
    if (status !== live.status && !live.ended) {
      live.status = status;
      await patchRunSummary(live.repoPath, live.runId, { agent_status: status });
      this.options.emitTerminal?.(live.runId, { type: "agent_status", agent_status: status, reason: live.reason });
      if (status !== "done" && status !== "dead") patch.status = sessionStatusFor(status);
    }
    if (Object.keys(patch).length > 0) await this.patchSession(live.sessionId, patch);
  }

  /**
   * Konductor-held spend limit: for transports that report cost but cannot stop
   * themselves, stop the run once its recorded cost reaches the limit. The turn
   * that crossed it has already been spent, so this can overshoot by one turn;
   * the dashboard labels it accordingly.
   */
  private async enforceObservedBudget(live: LiveRun): Promise<void> {
    const policy = live.policy;
    if (!policy || policy.budget_enforcement !== "konductor" || policy.max_budget_usd === null) return;
    if (live.ended || live.endIntent !== null || live.limitStopped) return;
    const run = await readGlobalRunSummary(live.runId);
    const spent = run?.usage?.cost_usd ?? null;
    if (spent === null || spent < policy.max_budget_usd) return;
    live.limitStopped = true;
    const message = `Spend limit reached: $${spent.toFixed(2)} of $${policy.max_budget_usd.toFixed(2)}. Konductor stopped the run.`;
    await appendEvents(live.sessionId, live.runId, [{
      type: "limit.reached", limit: "budget", enforcement: "konductor",
      limit_value: policy.max_budget_usd, observed: spent, message,
    }]).catch(() => {});
    await appendRunLog(live.repoPath, live.runId, `[konductor host] ${message}\n`).catch(() => {});
    void this.stop(live.sessionId, "stop").catch(() => {});
  }

  /** Refuse a new live run once the project's concurrent-session cap is reached. */
  private assertConcurrency(projectId: string, config: KonductorConfig | null): void {
    const cap = config?.agents?.max_concurrent_sessions;
    if (!cap) return;
    const active = this.liveRuns().filter((live) => live.projectId === projectId).length;
    if (active >= cap) {
      throw new HostApiError(`This project already has ${active} running ${active === 1 ? "session" : "sessions"} (limit ${cap}).`, {
        status: 429,
        code: "CONCURRENCY_LIMIT_REACHED",
        hint: "Stop or wait for a session to finish, or raise the limit in the agent configuration.",
      });
    }
  }

  /**
   * Log a successful `git push` from the host, with branch, commits and the person
   * who prompted the run, so agents need not report progress themselves.
   */
  private async recordPush(live: LiveRun, refs: PushedRef[]): Promise<void> {
    if (refs.length === 0) return;
    const commits = new Map<string, string[]>();
    const handle = live.environment?.handle;
    if (handle) {
      for (const ref of refs) {
        const range = ref.from && ref.to ? [`${ref.from}..${ref.to}`] : ["-1", ref.branch];
        const result = await handle.exec(["git", "log", "--format=%h %s", "-n", "20", ...range], { cwd: handle.workdir, timeoutMs: 5000 }).catch(() => null);
        if (result?.code === 0) commits.set(ref.branch, result.stdout.split("\n").map((line) => line.trim()).filter(Boolean));
      }
    }
    const run = await readGlobalRunSummary(live.runId).catch(() => null);
    try {
      await appendUpdate(live.repoPath, {
        kind: "brief", subject: "agent", action: "success",
        message: pushMessage(refs, commits, live.promptAuthor),
        agent: "konductor-host", run_id: live.runId, profile_id: live.profile.id,
        feature_item_id: run?.feature_item_id ?? null, source: run?.source,
      });
      await incrementRunCounters(live.repoPath, live.runId, { updates: 1 });
    } catch (error) {
      process.stderr.write(`[konductor host] could not log push for ${live.runId}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  /** The single completion path for every run. */
  private async finalize(live: LiveRun): Promise<void> {
    this.stopScreenPoller(live);
    if (this.options.policy) {
      await this.options.policy.onRunEnded(live, [...live.pending.keys()]).catch(() => {});
    }
    const current = await readGlobalRunSummary(live.runId);
    const ended = live.ended ?? { type: "run.ended" as const, outcome: "failed" as const, exit_code: null, error: null };
    const intent = live.endIntent;
    const outcome = intent === "stop" || intent === "suspend" || intent === "handoff" ? "stopped" : ended.outcome === "handed_off" ? "stopped" : ended.outcome;
    const label = current ? agentLabelFromRun(current) : live.profile.title;
    const exitCode = ended.exit_code;
    const runStatus = outcome === "succeeded" ? "succeeded" : outcome === "failed" ? "failed" : "stopped";
    const updated = current && (current.status === "running" || current.status === "queued")
      ? await patchRunSummary(live.repoPath, live.runId, {
        status: runStatus,
        agent_status: runStatus === "failed" ? "dead" : "done",
        ended_at: new Date().toISOString(),
        exit_code: exitCode,
        last_error: runStatus === "failed"
          ? ended.error ?? (exitCode === null ? `${label} disappeared before reporting an exit code.` : `${label} exited with code ${exitCode}.`)
          : null,
      })
      : current;

    this.live.delete(live.sessionId);
    this.runIndex.delete(live.runId);

    if (updated && runStatus !== "stopped") {
      await appendRunLog(live.repoPath, live.runId, `\n[konductor host] ${label} finished (exit ${exitCode ?? "unknown"}). Final status: ${updated.status}.\n`);
      await appendUpdate(live.repoPath, {
        kind: "milestone", subject: "agent", action: runStatus === "succeeded" ? "success" : "failure",
        message: runStatus === "succeeded"
          ? `${label} agent "${updated.slug}" completed successfully.`
          : `${label} agent "${updated.slug}" failed (exit ${exitCode ?? "unknown"}).`,
        agent: "konductor-host", run_id: live.runId, profile_id: updated.profile_id,
        feature_item_id: updated.feature_item_id, source: updated.source,
        task_state: runStatus === "succeeded" ? "completed" : "failed",
      });
      // Agents write status only when project state changed, so a run without a
      // status write is normal; it is noted in the run log, not the feed.
      if (runStatus === "succeeded" && updated.status_write_count === 0) {
        await appendRunLog(live.repoPath, live.runId, `[konductor host] ${label} did not write a Konductor status snapshot.\n`);
      }
      await incrementRunCounters(live.repoPath, live.runId, { updates: 1 });
    } else if (updated) {
      await appendRunLog(live.repoPath, live.runId, intent === "handoff"
        ? "\n[konductor host] Run handed off.\n"
        : intent === "suspend" ? "\n[konductor host] Run detached; the session can be resumed.\n" : "\n[konductor host] Run stopped by operator.\n");
    }

    if (intent !== "handoff") {
      const sessionStatus = intent === "suspend" ? "suspended" : runStatus === "failed" ? "failed" : "done";
      await appendEvents(live.sessionId, null, [{ type: "status.changed", status: sessionStatus, reason: ended.error ?? null }], live.stopActor ?? null).catch(() => {});
      await this.patchSession(live.sessionId, { status: sessionStatus, active_run_id: null });
    } else {
      await this.patchSession(live.sessionId, { active_run_id: null });
    }
    if (live.environment) {
      const record = await getEnvironment(live.environment.record.id);
      if (record) this.options.environments.scheduleIdle(record);
    }
    this.options.emitTerminal?.(live.runId, { type: "status", status: updated?.status ?? runStatus, exit_code: exitCode });
    if (updated) await syncProjectRegistry(live.repoPath, updated.project_id, updated.profile_id).catch(() => {});
    this.options.onFleetChange?.();
    try {
      await live.onEnded?.(live);
    } catch {
      // Consolidation bookkeeping must not break finalization.
    }
    const next = live.afterEnd;
    if (next) await next().catch((error) => {
      process.stderr.write(`[konductor host] follow-up run for ${live.sessionId} failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }

  // ---- tmux screen and kickoff ----------------------------------------------------

  /**
   * Sample a pane agent's screen: push what changed to terminal subscribers, keep a
   * short preview on the run, and hand the kickoff over once the input box is up.
   * Status itself comes from the tmux driver's events.
   */
  private startScreenPoller(live: LiveRun): void {
    const state = live.tmux;
    if (!state || state.poller || !this.live.has(live.sessionId)) return;
    state.poller = setInterval(() => {
      void (async () => {
        if (!this.live.has(live.sessionId)) return this.stopScreenPoller(live);
        try {
          const screen = await this.tmux.read(state.handle, { source: "visible" });
          if (screen !== state.lastScreen) {
            state.lastScreen = screen;
            this.options.emitTerminal?.(live.runId, { type: "screen", screen });
            await patchRunSummary(live.repoPath, live.runId, { terminal_preview: excerpt(screen.split("\n").slice(-6).join("\n"), 240) });
          }
          if (state.pendingKickoff) {
            // Readiness differs from status: a TUI can redraw while its input box is available.
            const ready = classifyScreen(live.manifest, { screen, alive: true, changed: false }).status === "idle";
            if (ready) {
              const kickoff = state.pendingKickoff;
              state.pendingKickoff = null;
              await live.transport.send(kickoff, "konductor");
              await appendRunLog(live.repoPath, live.runId, `[konductor host] Sent kickoff: ${kickoff}\n`);
              await patchRunSummary(live.repoPath, live.runId, { bootstrap_state: "task_sent", bootstrap_reason: null });
            } else if (Date.now() > state.kickoffDeadline) {
              await appendRunLog(live.repoPath, live.runId, "[konductor host] Task delivery is waiting for an operator response to the visible dialog.\n");
              // The task stays queued: a first-run trust dialog may still be answered.
              await patchRunSummary(live.repoPath, live.runId, { bootstrap_state: "awaiting_operator", bootstrap_reason: live.reason });
              state.kickoffDeadline = Number.POSITIVE_INFINITY;
            }
          }
        } catch (error) {
          process.stderr.write(`[konductor host] screen poll failed for ${live.runId}: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      })();
    }, this.options.screenPollMs ?? 1200);
  }

  private stopScreenPoller(live: LiveRun): void {
    if (live.tmux?.poller) clearInterval(live.tmux.poller);
    if (live.tmux) live.tmux.poller = null;
  }

  /** Current screen for a new terminal subscriber. */
  async screen(runId: string): Promise<string | null> {
    const live = this.liveByRun(runId);
    return live?.tmux ? this.tmux.read(live.tmux.handle, { source: "visible" }) : null;
  }

  /** Raw keystrokes from a remote attach, as hex so control keys survive. */
  async sendRawKeys(runId: string, bytes: Uint8Array): Promise<void> {
    const live = this.liveByRun(runId);
    if (!live?.tmux || bytes.length === 0) return;
    const { tmux } = await import("@konductor/agents");
    await tmux(["send-keys", "-t", live.tmux.handle.pane_id, "-H", ...[...bytes].map((byte) => byte.toString(16).padStart(2, "0"))]);
  }

  // ---- operations ---------------------------------------------------------------------

  private async requireSession(sessionId: string): Promise<Session> {
    const session = await getSession(sessionId);
    if (!session) throw new HostApiError(`Session ${sessionId} not found.`, { status: 404, code: "SESSION_NOT_FOUND" });
    return session;
  }

  /** Send a user message; a detached session is resumed with it. */
  async send(sessionId: string, text: string, author: string | null = null, actor: Actor | null = null): Promise<{ session: Session; resumed: boolean }> {
    if (!text.trim()) throw new HostApiError("A message is required.", { status: 400, code: "MESSAGE_REQUIRED" });
    const live = this.live.get(sessionId);
    if (!live) {
      const session = await this.resume(sessionId, { prompt: text, author, actor });
      return { session, resumed: true };
    }
    if (actor) live.messageActors.push({ text, actor });
    try {
      await live.transport.send(text, author);
    } catch (error) {
      throw new HostApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "AGENT_SEND_FAILED" });
    }
    await appendRunLog(live.repoPath, live.runId, `[konductor host] ${author ?? "Operator"} sent: ${text}\n`);
    return { session: await this.requireSession(sessionId), resumed: false };
  }

  async interrupt(sessionId: string): Promise<Session> {
    const live = this.requireLive(sessionId);
    if (!live.capabilities.interrupt) throw new HostApiError("This transport cannot interrupt a turn.", { status: 400, code: "INTERRUPT_UNSUPPORTED" });
    await live.transport.interrupt();
    return this.requireSession(sessionId);
  }

  async respondPermission(sessionId: string, requestId: string, decision: "allow" | "deny", optionId: string | null, by: string | null, actor: Actor | null = null): Promise<Session> {
    if (decision !== "allow" && decision !== "deny") throw new HostApiError("Decision must be allow or deny.", { status: 400, code: "INVALID_DECISION" });
    const live = this.requireLive(sessionId);
    if (!live.pending.has(requestId)) throw new HostApiError(`No open permission request "${requestId}".`, { status: 404, code: "PERMISSION_NOT_FOUND" });
    live.answeredBy.set(requestId, by ?? actor?.label ?? null);
    live.answeredActors.set(requestId, actor);
    try {
      await live.transport.respondPermission(requestId, decision, optionId);
    } catch (error) {
      throw new HostApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "PERMISSION_RESPONSE_FAILED" });
    }
    await this.options.policy?.onPermissionAnswered(live, requestId, decision, actor).catch(() => {});
    return this.requireSession(sessionId);
  }

  private requireLive(sessionId: string): LiveRun {
    const live = this.live.get(sessionId);
    if (!live) throw new HostApiError("The session has no attached run.", { status: 409, code: "SESSION_NOT_RUNNING", hint: "Resume it first." });
    return live;
  }

  /** End the attached run. A session with nothing attached is returned as it is. */
  async stop(sessionId: string, intent: Exclude<EndIntent, null | "handoff"> = "stop", actor: Actor | null = null): Promise<Session> {
    const live = this.live.get(sessionId);
    if (live && actor) live.stopActor = actor;
    if (!live) {
      const session = await this.requireSession(sessionId);
      if (LIVE_SESSION_STATUSES.includes(session.status)) {
        return (await this.patchSession(sessionId, { status: "done", active_run_id: null }))!;
      }
      return session;
    }
    live.endIntent = intent;
    if (intent === "stop") {
      const run = await readGlobalRunSummary(live.runId);
      await appendRunLog(live.repoPath, live.runId, `\n[konductor host] Stop requested at ${new Date().toISOString()}.\n`);
      if (run) {
        await appendUpdate(live.repoPath, {
          kind: "milestone", subject: "agent", action: "deleted",
          message: `Stopped ${agentLabelFromRun(run)} run ${live.runId}.`,
          agent: "konductor-host", run_id: live.runId, profile_id: run.profile_id,
          feature_item_id: run.feature_item_id, source: run.source, task_state: "stopped",
        });
        await incrementRunCounters(live.repoPath, live.runId, { updates: 1 });
      }
    }
    await live.transport.stop().catch(() => {});
    await withTimeout(live.done, 15_000);
    return this.requireSession(sessionId);
  }

  /** v1 `/runs/:id/stop`: a live run is stopped; a stale "running" record becomes stopped. */
  async stopRun(runId: string): Promise<RunSummary> {
    const live = this.liveByRun(runId);
    if (live) {
      await this.stop(live.sessionId);
      return (await readGlobalRunSummary(runId))!;
    }
    const run = await readGlobalRunSummary(runId);
    if (!run) throw new HostApiError(`Run ${runId} not found.`, { status: 404, code: "RUN_NOT_FOUND" });
    if (run.status !== "running" && run.status !== "queued") return run;
    const stopped = await patchRunSummary(run.repo_path, runId, { status: "stopped", ended_at: new Date().toISOString() });
    await appendUpdate(run.repo_path, {
      kind: "milestone", subject: "agent", action: "deleted",
      message: `Stopped ${agentLabelFromRun(run)} run ${runId} (no live agent).`,
      agent: "konductor-host", run_id: runId, profile_id: run.profile_id,
      feature_item_id: run.feature_item_id, source: run.source, task_state: "stopped",
    });
    await incrementRunCounters(run.repo_path, runId, { updates: 1 });
    if (run.session_id) {
      const session = await getSession(run.session_id);
      if (session && session.active_run_id === runId) await this.patchSession(session.id, { status: "done", active_run_id: null });
    }
    return stopped ?? run;
  }

  private async sessionContext(session: Session): Promise<SessionContext> {
    const entry = await requireProjectEntry(session.project_id);
    const config = await readConfig(entry.repo_path);
    const profile = config?.agents?.profiles.find((item) => item.id === session.profile_id);
    if (!config || !profile) {
      throw new HostApiError(`Profile ${session.profile_id} no longer exists.`, { status: 400, code: "PROFILE_NOT_FOUND" });
    }
    let manifest: AgentAdapterManifest;
    try {
      manifest = await resolveAdapter(session.adapter_id, entry.repo_path);
    } catch (error) {
      throw new HostApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "ADAPTER_NOT_FOUND" });
    }
    let selection: ReturnType<typeof resolveModel>;
    try {
      selection = resolveModel(manifest, profile, { provider: session.provider ?? undefined, model: session.model ?? undefined });
    } catch (error) {
      throw new HostApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "MODEL_NOT_SUPPORTED" });
    }
    const binary = profile.binary ? Bun.which(profile.binary) : resolveAdapterBinary(manifest);
    return { config, profile, manifest, binary, selection, repoPath: entry.repo_path };
  }

  /** The session's environment, reattached or re-provisioned; a new one when it never had one. */
  private async environmentFor(session: Session, repoPath: string, profile: AgentProfile): Promise<{ record: EnvironmentRecord; handle: EnvironmentHandle }> {
    if (session.environment_id) return this.options.environments.attach(session.environment_id, repoPath);
    const kind = this.environmentKind({ prompt: "" }, profile);
    this.assertReachable(kind);
    const environment = await this.options.environments.provision(session.project_id, repoPath, { kind, repository_id: session.repository_id });
    await this.patchSession(session.id, { environment_id: environment.record.id });
    return environment;
  }

  /**
   * Start another run on an existing session: resume, fork, takeover, or hand-back.
   * Structured transports resume the harness's own session when it has one;
   * otherwise the harness is primed with a transcript of the log.
   */
  private async continueSession(session: Session, input: {
    runKind: RunKind;
    kind: TransportKind;
    prompt: string | null;
    author?: string | null;
    resumeHarness: string | null;
    fork?: boolean;
    usageBaseline?: TokenUsage | null;
    /** Transcript used when the harness cannot resume its own session. */
    transcript?: () => Promise<string>;
    tmuxArgv?: string[];
    structuredKind?: TransportKind | null;
    environment?: { record: EnvironmentRecord; handle: EnvironmentHandle };
    actor?: Actor | null;
  }): Promise<RunSummary> {
    const context = await this.sessionContext(session);
    const { profile, manifest, repoPath, config, selection } = context;
    // Takeover and hand-back replace a run; resume and fork add one.
    if (input.runKind !== "takeover" && input.runKind !== "handback") this.assertConcurrency(session.project_id, config);
    const environment = input.environment ?? await this.environmentFor(session, repoPath, profile);
    const driver = this.options.drivers[input.kind];
    if (!driver) throw new HostApiError(`The ${input.kind} transport is not available on this host.`, { status: 400, code: "TRANSPORT_UNAVAILABLE" });
    if (input.kind === "tmux" && !(await this.tmuxAvailable())) throw tmuxMissing();
    const adapterTransport = isStructured(input.kind)
      ? manifest.transports.find((t) => t.kind === input.kind) ?? defaultAdapterTransport(input.kind as never)
      : isStructured(input.structuredKind) ? manifest.transports.find((t) => t.kind === input.structuredKind) ?? null : null;
    if (isStructured(input.kind) && !(await driver.available(manifest, environment.handle).catch(() => false))) {
      throw new HostApiError(`The ${input.kind} transport is not available in this environment.`, { status: 400, code: "TRANSPORT_UNAVAILABLE" });
    }

    const runId = randomUUID();
    const live = [...this.live.values()].map((item) => item.slug);
    const slug = uniqueSlug(profile.id, live);
    const identity = await this.options.policy?.sessionIdentity({ projectId: session.project_id, profile, sessionId: session.id, ownerUserId: session.owner_user_id })
      ?? await ensureInternalProfileToken(session.project_id, profile.id, profile.title);
    const providerConnection = (config.agents?.provider_connections ?? []).find((connection) =>
      connection.id === profile.provider_connection_id
      || (!profile.provider_connection_id && connection.enabled && connection.provider === selection.provider.id && connection.compatible_adapters.includes(manifest.id))) ?? null;
    const plan = {
      featureItemIds: session.feature_item_ids, todoIds: session.todo_ids, source: "dashboard" as const, orchestration: null,
      subagentArgument: null, providerConnection,
      providerSecret: providerConnection ? await readProviderSecret(session.project_id, providerConnection.id) : null,
      profile, manifest,
    };
    const envInput = this.runEnvInput(plan, {
      runId, sessionId: session.id, slug, token: identity.token, profileId: profile.id,
      decisionId: session.decision_id, telemetry: input.kind === "tmux",
    });
    const env = buildHarnessEnv(manifest, process.env, envInput);

    let initialPrompt = input.prompt;
    let resumeHarness = input.resumeHarness;
    if (isStructured(input.kind) && !resumeHarness && input.transcript) {
      initialPrompt = primedPrompt(await input.transcript(), input.prompt);
    }
    if (!driver.capabilities.resume) resumeHarness = null;
    const argv = input.kind === "tmux"
      ? input.tmuxArgv ?? buildArgv(manifest, profile, { provider: selection.provider.id, model: selection.argument ?? undefined })
      : [input.kind, profile.binary ?? manifest.binary];

    // Resumed runs hold the profile's effort and limits; launch-only overrides do not carry over.
    const caps = harnessCapabilities(manifest, input.kind);
    const policy = resolveRunPolicy(caps, {
      effort: profile.effort ?? null,
      max_budget_usd: profile.limits?.max_budget_usd ?? null,
      max_turns: profile.limits?.max_turns ?? null,
    });
    const summary = this.runSummary({
      runId, session, slug, repoPath, profile, manifest, kind: input.kind, runKind: input.runKind, environment,
      argv, envInput, prompt: input.prompt ?? `(${input.runKind})`, tmuxSession: config.host?.tmux_session ?? "konductor", policy,
    });
    await writeRunSummary(repoPath, summary);
    await writeRunLog(repoPath, runId, `[konductor host] ${input.runKind} of session ${session.id} over ${input.kind} at ${summary.started_at}\n`);

    const spec: TransportStartSpec & TmuxExtras = {
      session_id: session.id,
      run_id: runId,
      manifest,
      adapter_transport: adapterTransport ?? (null as unknown as AdapterTransport),
      launcher: environment.handle,
      env,
      model: selection.argument ?? null,
      provider: selection.provider.id,
      initial_prompt: input.kind === "tmux" ? null : initialPrompt,
      initial_prompt_author: input.author ?? "konductor",
      mcp_servers: profile.default_mcp !== false && input.kind !== "tmux"
        ? this.mcpServers(environment.record.kind, session.project_id, repoPath, identity.token, env)
        : {},
      permission_mode: this.options.sessionPermissionMode?.(session.id) ?? profile.permission_mode ?? "ask",
      resume_harness_session_id: resumeHarness,
      fork: input.fork ?? false,
      run_kind: input.runKind,
      binary: profile.binary ?? null,
      usage_baseline: input.usageBaseline ?? null,
      ...transportPolicy(policy, caps.effort_levels),
      ...(input.kind === "tmux" ? { tmux: { argv, slug, session: config.host?.tmux_session ?? "konductor" } } : {}),
    };
    if (input.kind === "managed_agents") spec.adapter_transport = await this.managedOptions(spec.adapter_transport, environment);
    return this.startRun({
      session, summary, driver, spec, profile, manifest, environment, slug,
      kickoff: input.kind === "tmux" && input.prompt ? input.prompt : null,
      structuredKind: input.structuredKind ?? null, label: profile.title || manifest.title, source: "dashboard",
      autoPermission: null, onEnded: null, actor: input.actor ?? null, policy,
    });
  }

  /** Last structured transport the session ran on before a takeover. */
  private async structuredKindOf(session: Session): Promise<TransportKind | null> {
    if (isStructured(session.transport)) return session.transport;
    const handoffs = await listEvents(session.id, { types: ["transport.handoff"] });
    for (const event of handoffs.reverse()) {
      const payload = event.payload as Extract<SessionEventPayload, { type: "transport.handoff" }>;
      if (payload.to === "tmux" && isStructured(payload.from)) return payload.from;
    }
    return null;
  }

  async resume(sessionId: string, options: { prompt?: string | null; author?: string | null; runKind?: RunKind; actor?: Actor | null } = {}): Promise<Session> {
    const session = await this.requireSession(sessionId);
    if (session.status === "archived") throw new HostApiError("An archived session cannot be resumed.", { status: 400, code: "SESSION_ARCHIVED" });
    if (this.live.has(sessionId)) throw new HostApiError("The session already has an attached run.", { status: 409, code: "SESSION_ACTIVE" });
    const structured = await this.structuredKindOf(session);
    const kind: TransportKind = structured ?? "tmux";
    await this.continueSession(session, {
      runKind: options.runKind ?? "resume",
      kind,
      prompt: options.prompt ?? null,
      author: options.author ?? null,
      actor: options.actor ?? null,
      resumeHarness: structured ? session.harness_session_id : null,
      usageBaseline: session.usage,
      transcript: async () => transcriptSummary(await listEventsWithAncestry(sessionId)),
    });
    return this.requireSession(sessionId);
  }

  async fork(sourceId: string, input: { seq: number; title?: string; prompt?: string; start?: boolean; owner_user_id?: string | null; actor?: Actor | null }): Promise<Session> {
    const source = await this.requireSession(sourceId);
    if (!Number.isInteger(input.seq) || input.seq < 0 || input.seq > source.last_seq) {
      throw new HostApiError(`Fork point must be between 0 and ${source.last_seq}.`, { status: 400, code: "FORK_POINT_INVALID" });
    }
    // A fork gets its own checkout of the same kind, so the two never share files.
    const sourceEnv = source.environment_id ? await getEnvironment(source.environment_id) : null;
    const forked = await forkSession(sourceId, input.seq, {
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      environment_id: null,
      ...(input.owner_user_id !== undefined ? { owner_user_id: input.owner_user_id } : {}),
    });
    if (input.start === false) return forked;
    const structured = await this.structuredKindOf(source);
    const kind: TransportKind = structured ?? "tmux";
    const caps = this.capabilitiesFor(kind);
    // Native fork copies the whole harness session, so it only matches a fork at the end.
    const native = Boolean(caps?.native_fork && source.harness_session_id && input.seq === source.last_seq);
    const context = await this.sessionContext(forked);
    let environment: { record: EnvironmentRecord; handle: EnvironmentHandle } | undefined;
    if (sourceEnv) {
      this.assertReachable(sourceEnv.kind);
      environment = await this.options.environments.provision(forked.project_id, context.repoPath, { ...sourceEnv.spec, branch: null });
      await this.patchSession(forked.id, { environment_id: environment.record.id, branch: branchOf(environment.handle) });
    }
    await this.continueSession((await getSession(forked.id))!, {
      runKind: "fork",
      kind,
      prompt: input.prompt ?? null,
      resumeHarness: native ? source.harness_session_id : null,
      fork: native,
      usageBaseline: native ? source.usage : null,
      transcript: async () => transcriptSummary(await listEventsWithAncestry(forked.id)),
      ...(environment ? { environment } : {}),
      actor: input.actor ?? null,
    });
    return this.requireSession(forked.id);
  }

  /** Wait until the run is between turns (or ended); interrupt first when asked or on timeout. */
  private async turnBoundary(live: LiveRun, interrupt: boolean): Promise<void> {
    const between = () => !this.live.has(live.sessionId) || live.status === "idle" || live.status === "blocked" || live.status === "done" || live.status === "dead";
    if (between()) return;
    if (interrupt && live.capabilities.interrupt) await live.transport.interrupt().catch(() => {});
    const deadline = Date.now() + BOUNDARY_WAIT_MS;
    while (!between() && Date.now() < deadline) await Bun.sleep(200);
    if (!between() && live.capabilities.interrupt) {
      await live.transport.interrupt().catch(() => {});
      await Bun.sleep(500);
    }
  }

  /** What a takeover of this session involves and whether it can happen. Changes nothing. */
  async takeoverStatus(sessionId: string): Promise<TakeoverStatus> {
    const session = await this.requireSession(sessionId);
    const current = this.live.get(sessionId);
    const target = this.takeoverTarget(await this.environmentKindOf(session, current ?? null));
    try {
      if (current?.kind === "tmux") {
        return { state: "active", reason: null, hint: null, target, attach: await this.attachTo(current.tmux, target) };
      }
      await this.takeoverPlan(session);
      return { state: "ready", reason: null, hint: null, target, attach: null };
    } catch (error) {
      if (!(error instanceof HostApiError)) throw error;
      return { state: "unavailable", reason: error.message, hint: error.hint, target, attach: null };
    }
  }

  private async environmentKindOf(session: Session, live: LiveRun | null): Promise<EnvironmentKind> {
    if (live?.environment) return live.environment.record.kind;
    const record = session.environment_id ? await getEnvironment(session.environment_id) : null;
    return record?.kind ?? "local";
  }

  /** Which machine holds the terminal, and how SSH reaches it. Never guessed from the dashboard's URL. */
  private takeoverTarget(environment: EnvironmentKind): TakeoverTarget {
    const { mode, ssh_access: ssh } = readInstanceSettings();
    const containerized = (this.options.containerized ?? runsInContainer)();
    return {
      execution_host: {
        kind: environment !== "local" && environment !== "worktree" ? "environment" : mode === "server" ? "remote" : "local",
        hostname: hostname(),
        environment,
        containerized,
      },
      ssh,
      ssh_problem: !ssh ? "not_configured" : containerized && !ssh.container ? "container_unnamed" : null,
    };
  }

  /** The attach commands for a run's tmux window, refused when the window is no longer there. */
  private async attachTo(tmux: TmuxState | null, target: TakeoverTarget): Promise<TakeoverAttach> {
    if (!(await this.tmuxAvailable())) throw tmuxMissing();
    const handle = tmux ? await this.tmux.attachable(tmux.handle) : null;
    if (!handle) {
      throw new HostApiError("The agent's terminal has closed.", {
        status: 409,
        code: "TAKEOVER_TARGET_GONE",
        hint: "Hand back or resume the session to continue.",
      });
    }
    return {
      ...target,
      command: this.tmux.attachCommand(handle),
      ssh_command: target.ssh && !target.ssh_problem
        ? sshAttachCommand({ session: handle.session_name, windowId: handle.window_id, tmuxPath: Bun.which("tmux") }, target.ssh)
        : null,
    };
  }

  /** Everything a takeover needs, checked before the running agent is touched. */
  private async takeoverPlan(session: Session): Promise<{ structured: TransportKind; harnessId: string; argv: string[]; context: SessionContext }> {
    // The environment comes first: its reason is the specific one for sandboxes.
    const record = session.environment_id ? await getEnvironment(session.environment_id) : null;
    if (record) {
      const handle = this.options.environments.liveHandle(record.id);
      const support = handle
        ? await handle.attachSupport()
        : this.options.environments.registry.get(record.kind).capabilities.takeover ? { ok: true } : attachUnsupported(record.kind);
      if (!support.ok) throw attachRefused(support.reason);
    }
    const structured = await this.structuredKindOf(session);
    if (!structured || !this.capabilitiesFor(structured)?.takeover) {
      throw new HostApiError("This session's transport cannot be taken over in a terminal.", { status: 400, code: "TAKEOVER_UNSUPPORTED" });
    }
    const context = await this.sessionContext(session);
    const harnessId = session.harness_session_id;
    const adapterTransport = context.manifest.transports.find((t) => t.kind === structured) ?? null;
    const argv = harnessId ? takeoverArgv(context.manifest, adapterTransport, harnessId, context.profile.binary ?? context.binary) : null;
    if (!harnessId || !argv) {
      throw new HostApiError("The harness has no resumable session id or takeover command yet.", { status: 400, code: "TAKEOVER_UNSUPPORTED" });
    }
    if (!(await this.tmuxAvailable())) throw tmuxMissing();
    return { structured, harnessId, argv, context };
  }

  async takeover(sessionId: string, options: { interrupt?: boolean; by?: string | null; actor?: Actor | null } = {}): Promise<TakeoverResult> {
    const session = await this.requireSession(sessionId);
    const current = this.live.get(sessionId);
    const result = (run: RunSummary, attach: TakeoverAttach): TakeoverResult =>
      ({ run, attach, attach_command: attach.command, terminal_ws: terminalWsPath(run.id) });
    if (current?.kind === "tmux") {
      // Already in a terminal: answer with the same window, never a second handoff.
      const attach = await this.attachTo(current.tmux, this.takeoverTarget(await this.environmentKindOf(session, current)));
      return result((await readGlobalRunSummary(current.runId))!, attach);
    }
    const { structured, harnessId, argv, context } = await this.takeoverPlan(session);
    const environment = await this.environmentFor(session, context.repoPath, context.profile);
    const support = await environment.handle.attachSupport();
    if (!support.ok) throw attachRefused(support.reason);

    if (current) {
      await this.turnBoundary(current, options.interrupt ?? false);
      current.endIntent = "handoff";
      await current.transport.stop().catch(() => {});
      await withTimeout(current.done, 15_000);
    }
    // R4: the timeline shows who holds the terminal.
    await appendEvents(sessionId, current?.runId ?? null, [{ type: "transport.handoff", from: structured, to: "tmux", by: options.by ?? options.actor?.label ?? null }], options.actor ?? null);
    const run = await this.continueSession((await getSession(sessionId))!, {
      runKind: "takeover", kind: "tmux", prompt: null, resumeHarness: harnessId, tmuxArgv: argv, structuredKind: structured, environment,
      actor: options.actor ?? null,
    });
    return result(run, await this.attachTo(this.live.get(sessionId)?.tmux ?? null, this.takeoverTarget(environment.record.kind)));
  }

  async handback(sessionId: string, by: string | null = null, actor: Actor | null = null): Promise<Session> {
    const session = await this.requireSession(sessionId);
    const live = this.live.get(sessionId);
    const structured = await this.structuredKindOf(session);
    if (!structured) throw new HostApiError("The session was not taken over from a structured transport.", { status: 400, code: "HANDBACK_UNSUPPORTED" });
    if (live && live.kind !== "tmux") throw new HostApiError("The session is not in a terminal takeover.", { status: 409, code: "HANDBACK_UNSUPPORTED" });
    const runId = live?.runId ?? null;
    if (live) {
      live.endIntent = "handoff";
      await live.transport.stop().catch(() => {});
      await withTimeout(live.done, 15_000);
    }
    await appendEvents(sessionId, runId, [{ type: "transport.handoff", from: "tmux", to: structured, by: by ?? actor?.label ?? null }], actor);
    const refreshed = await this.requireSession(sessionId);
    await this.continueSession(refreshed, {
      runKind: "handback", kind: structured, prompt: null, resumeHarness: refreshed.harness_session_id, usageBaseline: refreshed.usage,
      transcript: async () => transcriptSummary(await listEventsWithAncestry(sessionId)),
      actor,
    });
    return this.requireSession(sessionId);
  }

  async patch(sessionId: string, patch: { title?: unknown; visibility?: unknown }): Promise<Session> {
    await this.requireSession(sessionId);
    const update: Parameters<typeof updateSession>[1] = {};
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string" || !patch.title.trim()) throw new HostApiError("Title must be a non-empty string.", { status: 400, code: "TITLE_INVALID" });
      update.title = patch.title.trim().slice(0, 200);
    }
    if (patch.visibility !== undefined) {
      if (patch.visibility !== "private" && patch.visibility !== "project") throw new HostApiError("Visibility must be private or project.", { status: 400, code: "VISIBILITY_INVALID" });
      update.visibility = patch.visibility;
    }
    return (await this.patchSession(sessionId, update))!;
  }

  /** Stop, destroy the session's environment (unless another live session uses it), archive. */
  async archive(sessionId: string, actor: Actor | null = null): Promise<Session> {
    const session = await this.requireSession(sessionId);
    if (this.live.has(sessionId)) await this.stop(sessionId, "stop", actor);
    if (session.environment_id) {
      const sharedLive = [...this.live.values()].some((live) => live.environment?.record.id === session.environment_id);
      if (!sharedLive) {
        const entry = await requireProjectEntry(session.project_id).catch(() => null);
        await this.options.environments.destroy(session.environment_id, entry?.repo_path ?? null).catch(async (error) => {
          // A dirty worktree is kept rather than forced away; the session still archives.
          await appendEvents(sessionId, null, [{ type: "error", message: error instanceof Error ? error.message : String(error), fatal: false }]).catch(() => {});
        });
      }
    }
    await appendEvents(sessionId, null, [{ type: "status.changed", status: "archived", reason: null }], actor);
    await revokeSessionTokens(sessionId, "Session archived.").catch(() => {});
    await releaseBranchLeases(sessionId).catch(() => {});
    return (await this.patchSession(sessionId, { status: "archived", active_run_id: null }))!;
  }

  // ---- host restart --------------------------------------------------------------------

  /**
   * Pick up runs that outlived a host restart. tmux panes that are still alive are
   * re-adopted; dead ones are finalized. A structured run's harness died with the
   * host, so its session becomes suspended (resumable) with an error event.
   */
  async adopt(): Promise<void> {
    const runs = (await listGlobalRuns()).filter((run) => run.status === "running" || run.status === "queued");
    if (runs.length === 0) return;
    const tmuxUp = await this.tmuxAvailable();
    for (const run of runs) {
      if (isStructured(run.transport as TransportKind)) {
        await this.orphanStructured(run);
        continue;
      }
      if (!run.pane_id || !run.window_id || !run.session_name) {
        await appendRunLog(run.repo_path, run.id, "[konductor host] Run had no live pane to recover after a host restart.\n");
        await this.finalizeOrphan(run);
        continue;
      }
      const handle: AgentHandle = { slug: run.slug, run_id: run.id, session_name: run.session_name, window_id: run.window_id, pane_id: run.pane_id };
      let manifest: AgentAdapterManifest | null = null;
      try {
        manifest = await resolveAdapter(run.adapter_id, run.repo_path);
      } catch {
        // Adapter removed while the host was down: nothing here can classify it.
      }
      if (!tmuxUp || !manifest || !this.tmuxDriver || !(await this.tmux.alive(handle))) {
        await appendRunLog(run.repo_path, run.id, "[konductor host] Agent's tmux window was gone when the host restarted.\n");
        await this.finalizeOrphan(run);
        continue;
      }
      await this.adoptPane(run, handle, manifest);
    }
  }

  private async adoptPane(run: RunSummary, handle: AgentHandle, manifest: AgentAdapterManifest): Promise<void> {
    let sessionId = run.session_id;
    if (!sessionId || !(await getSession(sessionId))) {
      const session = await createSession({
        project_id: run.project_id, profile_id: run.profile_id, adapter_id: run.adapter_id,
        title: run.feature_item_title ?? run.slug, transport: "tmux", status: "working", active_run_id: run.id,
      });
      sessionId = session.id;
      await patchRunSummary(run.repo_path, run.id, { session_id: sessionId });
    }
    const config = await readConfig(run.repo_path);
    const profile = config?.agents?.profiles.find((item) => item.id === run.profile_id)
      ?? ({ id: run.profile_id, title: run.profile_title, adapter: run.adapter_id } as AgentProfile);
    const spec: TransportStartSpec = {
      session_id: sessionId, run_id: run.id, manifest, adapter_transport: null as unknown as AdapterTransport,
      launcher: localLauncher(run.working_directory ?? run.repo_path), env: {}, model: run.model, provider: run.provider,
      initial_prompt: null, mcp_servers: {}, permission_mode: "ask",
    };
    const transport = this.tmuxDriver!.adopt(spec, handle);
    const live: LiveRun = {
      sessionId, projectId: run.project_id, repoPath: run.repo_path, runId: run.id, slug: run.slug, kind: "tmux", transport,
      capabilities: this.tmuxDriver!.capabilities, adapterTransport: null, structuredKind: null, manifest, profile, binary: null,
      environment: null, tracker: new StatusTracker(), status: run.agent_status ?? "working", reason: null,
      pending: new Map(), answeredBy: new Map(), answeredActors: new Map(), messageActors: [], startActor: null, autoPermission: null, endIntent: null, ended: null, done: Promise.resolve(),
      tmux: { handle, lastScreen: "", poller: null, pendingKickoff: null, kickoffDeadline: 0 },
      baseSpec: { session_id: sessionId, manifest, env: {}, model: run.model, provider: run.provider, mcp_servers: {}, permission_mode: "ask", binary: null },
      afterEnd: null, idleOnStart: false, onEnded: null, policy: run.policy ?? null, pushes: new Map(), promptAuthor: null,
    };
    live.tracker.apply({ type: "status.changed", status: "working", reason: null });
    this.live.set(sessionId, live);
    this.runIndex.set(run.id, sessionId);
    await appendRunLog(run.repo_path, run.id, "[konductor host] Re-adopted after a host restart.\n");
    live.done = this.pump(live);
    this.startScreenPoller(live);
    this.options.onFleetChange?.();
  }

  /** A run whose agent is gone: failed without an exit code, its session no longer live. */
  private async finalizeOrphan(run: RunSummary): Promise<void> {
    const label = agentLabelFromRun(run);
    const updated = await patchRunSummary(run.repo_path, run.id, {
      status: "failed", agent_status: "done", ended_at: new Date().toISOString(), exit_code: null,
      last_error: `${label} disappeared before reporting an exit code.`,
    });
    if (!updated) return;
    await appendRunLog(run.repo_path, run.id, `\n[konductor host] ${label} finished (exit unknown). Final status: failed.\n`);
    await appendUpdate(run.repo_path, {
      kind: "milestone", subject: "agent", action: "failure",
      message: `${label} agent "${run.slug}" failed (exit unknown).`,
      agent: "konductor-host", run_id: run.id, profile_id: run.profile_id,
      feature_item_id: run.feature_item_id, source: run.source, task_state: "failed",
    });
    await incrementRunCounters(run.repo_path, run.id, { updates: 1 });
    if (run.session_id && await getSession(run.session_id)) {
      await this.patchSession(run.session_id, { status: "failed", active_run_id: null });
    }
    await syncProjectRegistry(run.repo_path, run.project_id, run.profile_id).catch(() => {});
  }

  private async orphanStructured(run: RunSummary): Promise<void> {
    const message = "The host restarted while this run was attached; resume the session to continue.";
    await patchRunSummary(run.repo_path, run.id, {
      status: "failed", agent_status: "dead", ended_at: new Date().toISOString(), exit_code: null, last_error: message,
    });
    await appendRunLog(run.repo_path, run.id, `[konductor host] ${message}\n`);
    if (run.session_id && await getSession(run.session_id)) {
      await appendEvents(run.session_id, run.id, [
        { type: "error", message, fatal: false },
        { type: "run.ended", outcome: "failed", exit_code: null, error: message },
        { type: "status.changed", status: "suspended", reason: message },
      ]).catch(() => {});
      await this.patchSession(run.session_id, { status: "suspended", active_run_id: null });
    }
  }

  /** On host shutdown: tmux agents stop as in v1; structured sessions detach as suspended. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.live.values()].map((live) =>
      this.stop(live.sessionId, live.kind === "tmux" ? "stop" : "suspend").catch(() => {})));
  }
}

/** Docker and Podman both leave a marker file in every container they start. */
function runsInContainer(): boolean {
  return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

function attachRefused(reason: string | undefined): HostApiError {
  return new HostApiError(reason ?? "This environment has no terminal to attach to.", { status: 400, code: "TAKEOVER_UNSUPPORTED" });
}

function tmuxMissing(): HostApiError {
  return new HostApiError("tmux is required to run agents.", {
    status: 400,
    code: "TMUX_NOT_AVAILABLE",
    hint: "Install tmux (`brew install tmux`) and try again.",
  });
}

/** The interactive takeover terminal, through the dashboard's host WebSocket prefix. */
export function terminalWsPath(runId: string): string {
  return `/hostws/runs/${encodeURIComponent(runId)}/attach`;
}

function branchOf(handle: EnvironmentHandle): string | null {
  const checkout = (handle as { checkout?: { branch?: string } }).checkout;
  return checkout?.branch ?? null;
}

async function composeFeatureTitle(repoPath: string, plan: LaunchPlan): Promise<string | null> {
  if (plan.featureItemIds.length === 0) return null;
  const { resolveFeatureContext } = await import("../prompt.js");
  return (await resolveFeatureContext(repoPath, plan.featureItemIds[0])).feature_item_title;
}

/** Merge consecutive deltas of the same message so a batch carries one per message. */
export function coalesceDeltas(events: SessionEventPayload[]): SessionEventPayload[] {
  const out: SessionEventPayload[] = [];
  for (const event of events) {
    const last = out[out.length - 1];
    if (event.type === "message.delta" && last?.type === "message.delta" && last.message_id === event.message_id) {
      out[out.length - 1] = { ...last, text: last.text + event.text };
    } else {
      out.push(event);
    }
  }
  return out;
}

async function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([promise.catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  if (timer) clearTimeout(timer);
}

function localLauncher(workdir: string): ProcessLauncher {
  return { workdir, local: true, spawn: () => { throw new Error("Adopted panes spawn nothing."); } };
}

// ---- Managed Agents ids ----------------------------------------------------------------

type ManagedIds = { agent_id?: string; environment_id?: string };

function managedIdsFile(): string {
  return join(hostGlobal().dir, "managed-agents.json");
}

export async function readManagedIds(): Promise<ManagedIds> {
  const file = Bun.file(managedIdsFile());
  if (!(await file.exists())) return {};
  try {
    return (await file.json()) as ManagedIds;
  } catch {
    return {};
  }
}

/** Keep the agent/environment the Managed Agents driver had to create, so later runs reuse them. */
export async function rememberManagedIds(ids: ManagedIds): Promise<void> {
  const current = await readManagedIds();
  await Bun.write(managedIdsFile(), JSON.stringify({ ...current, ...ids }, null, 2));
}


/** Spec fields for the parts of a policy the transport holds natively. */
function transportPolicy(policy: RunPolicy, effortLevels: ReasoningEffort[]): Pick<TransportStartSpec, "effort" | "limits" | "max_subagents"> {
  return {
    effort: policy.effort && effortLevels.includes(policy.effort) ? policy.effort : null,
    limits: {
      max_budget_usd: policy.budget_enforcement === "native" ? policy.max_budget_usd : null,
      max_turns: policy.turn_enforcement === "native" ? policy.max_turns : null,
    },
    max_subagents: policy.subagent_enforcement === "konductor" ? policy.max_subagents : null,
  };
}

const ENFORCEMENT_TEXT: Record<string, string> = {
  native: "enforced by the harness",
  konductor: "enforced by Konductor after each usage report (may overshoot one turn)",
  advisory: "stated in the brief only",
  none: "NOT enforced: the harness cannot report or hold it",
};

/** Startup-log lines for effort, limits, and the kickoff brief. */
function policyLog(policy: RunPolicy, effortLevels: ReasoningEffort[], kickoff: KickoffReport | null): string {
  const lines: string[] = [];
  if (policy.effort) {
    lines.push(`Effort: ${policy.effort}${effortLevels.includes(policy.effort) ? "" : " (not supported on this transport; harness default used)"}`);
  }
  if (policy.max_budget_usd !== null) lines.push(`Spend limit: $${policy.max_budget_usd} · ${ENFORCEMENT_TEXT[policy.budget_enforcement ?? "none"]}`);
  if (policy.max_turns !== null) lines.push(`Turn limit: ${policy.max_turns} per message · ${ENFORCEMENT_TEXT[policy.turn_enforcement ?? "none"]}`);
  if (policy.max_subagents !== null) lines.push(`Subagent cap: ${policy.max_subagents} · ${ENFORCEMENT_TEXT[policy.subagent_enforcement ?? "none"]}`);
  lines.push(`Usage: tokens ${policy.token_accuracy}, cost ${policy.cost_accuracy}, subagent spend ${policy.subagent_usage}`);
  if (kickoff) {
    lines.push(`Kickoff brief: ~${kickoff.estimated_tokens} tokens of ${kickoff.budget_tokens}`);
    for (const item of kickoff.omitted) {
      lines.push(`  ${item.reason}: ${item.ref}${item.omitted_chars ? ` (${item.omitted_chars} characters left out)` : ""}`);
    }
  }
  return lines.map((line) => `[konductor host] ${line}\n`).join("");
}
