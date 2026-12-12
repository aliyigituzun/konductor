import type {
  Actor,
  AgentAdapterManifest,
  AgentProfile,
  EnvironmentKind,
  KonductorConfig,
  LaunchMode,
  PromptPack,
  ProviderConnection,
  ReasoningEffort,
  RegistryEntry,
  RunOrchestration,
  SessionVisibility,
  TransportKind,
} from "@konductor/schema";
import { EnvironmentKindSchema, PRIMARY_REPOSITORY_ID, ReasoningEffortSchema, TransportKindSchema, repositoryPath, validateProfile } from "@konductor/schema";
import { existsSync } from "node:fs";
import { getProject, readConfig, readProviderSecret, readStatus } from "@konductor/store";
import { resolveAdapter, resolveAdapterBinary, resolveModel } from "@konductor/agents";
import { HostApiError } from "../errors.js";

/** The launch body: the v1 run request plus the session fields. */
export type LaunchRunRequest = {
  profile_id?: string;
  prompt: string;
  prompt_packs?: string[];
  /** Feature items selected together from the Features workspace. */
  feature_item_ids?: string[];
  feature_item_id?: string | null;
  /** To-dos that are the work of this run; their feature and asset links join the brief. */
  todo_ids?: string[];
  todo_id?: string | null;
  /** Resolved decision this run carries out; the host adds its outcome to the brief. */
  decision_id?: string | null;
  source?: "dashboard" | "cli";
  slug?: string;
  /** Override the profile's provider and model for this run. */
  provider?: string;
  model?: string;
  worktree?: boolean;
  /** Absent means a single agent. */
  mode?: LaunchMode;
  /** Project repository to work in (`repositories`); absent or "primary" is the project's own. */
  repository_id?: string | null;
  /** Orchestrator limits; each falls back to the profile's `orchestration` defaults. */
  max_subagents?: number;
  subagent_model?: string;
  /** Run overrides of the profile's effort and limits; null clears the profile's limit. */
  effort?: ReasoningEffort | null;
  max_budget_usd?: number | null;
  max_turns?: number | null;
  // ---- sessions ----
  environment_kind?: EnvironmentKind;
  transport?: TransportKind;
  visibility?: SessionVisibility;
  title?: string;
  /** Dashboard user starting the session; set by the dashboard API, null for local/CLI. */
  owner_user_id?: string | null;
  /** Who is launching (R3); set by the dashboard API or derived from a bearer token. */
  actor?: Actor | null;
};

export const MAX_SUBAGENTS_LIMIT = 32;

/** Everything a launch resolved from the project config before any process exists. */
export type LaunchPlan = {
  entry: RegistryEntry;
  repoPath: string;
  config: KonductorConfig;
  profile: AgentProfile;
  manifest: AgentAdapterManifest;
  /** Profile title, else the adapter title. */
  label: string;
  resolvedBinary: string;
  selection: ReturnType<typeof resolveModel>;
  orchestration: RunOrchestration | null;
  subagentArgument: string | null;
  providerConnection: ProviderConnection | null;
  providerSecret: string | null;
  packs: PromptPack[];
  featureItemIds: string[];
  todoIds: string[];
  /** The chosen repository: null for the project's own, else its id and checkout path. */
  repository: { id: string; path: string } | null;
  source: "dashboard" | "cli";
  prompt: string;
  /** Effort and limits after run overrides; the supervisor decides how each is held. */
  effort: ReasoningEffort | null;
  limits: { max_budget_usd: number | null; max_turns: number | null };
};

function idList(list: string[] | undefined, single: string | null | undefined): string[] {
  return [...new Set([
    ...(list ?? []).map((id) => id.trim()).filter(Boolean),
    ...(single?.trim() ? [single.trim()] : []),
  ])];
}

export async function requireProjectEntry(projectId: string): Promise<RegistryEntry> {
  const entry = await getProject(projectId);
  if (!entry) {
    throw new HostApiError(`Project ${projectId} not found.`, {
      status: 404,
      code: "PROJECT_NOT_FOUND",
      hint: "Re-run `konductor init` in the repo or refresh the dashboard registry.",
    });
  }
  return entry;
}

/**
 * Validate a launch request against the project config and resolve the profile,
 * adapter, model selection, orchestration, provider connection, and prompt packs.
 * Errors keep the v1 codes and order so callers see the same messages.
 */
export async function resolveLaunchPlan(projectId: string, body: LaunchRunRequest): Promise<LaunchPlan> {
  const entry = await requireProjectEntry(projectId);
  const repoPath = entry.repo_path;

  if (
    (body.feature_item_ids !== undefined && (!Array.isArray(body.feature_item_ids) || body.feature_item_ids.some((id) => typeof id !== "string")))
    || (body.feature_item_id !== undefined && body.feature_item_id !== null && typeof body.feature_item_id !== "string")
  ) {
    throw new HostApiError("Selected features must be a list of feature IDs.", { status: 400, code: "INVALID_FEATURE_SELECTION" });
  }
  const featureItemIds = idList(body.feature_item_ids, body.feature_item_id);
  if (featureItemIds.length > 0) {
    const status = await readStatus(repoPath);
    const known = new Set((status?.features ?? []).flatMap((category) => category.items.map((item) => item.id)));
    const unknown = featureItemIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new HostApiError(`Selected feature was not found: ${unknown.join(", ")}.`, { status: 400, code: "FEATURE_NOT_FOUND" });
    }
  }
  if (
    (body.todo_ids !== undefined && (!Array.isArray(body.todo_ids) || body.todo_ids.some((id) => typeof id !== "string")))
    || (body.todo_id !== undefined && body.todo_id !== null && typeof body.todo_id !== "string")
  ) {
    throw new HostApiError("Selected to-dos must be a list of to-do IDs.", { status: 400, code: "INVALID_TODO_SELECTION" });
  }
  const todoIds = idList(body.todo_ids, body.todo_id);
  if (todoIds.length > 0) {
    const status = await readStatus(repoPath);
    const known = new Set((status?.todos ?? []).map((todo) => todo.id));
    const unknown = todoIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new HostApiError(`Selected to-do was not found: ${unknown.join(", ")}.`, { status: 400, code: "TODO_NOT_FOUND" });
    }
  }
  if (body.environment_kind !== undefined && !EnvironmentKindSchema.safeParse(body.environment_kind).success) {
    throw new HostApiError(`Unknown environment kind: ${String(body.environment_kind)}.`, { status: 400, code: "ENVIRONMENT_KIND_INVALID" });
  }
  if (body.transport !== undefined && !TransportKindSchema.safeParse(body.transport).success) {
    throw new HostApiError(`Unknown transport: ${String(body.transport)}.`, { status: 400, code: "TRANSPORT_INVALID" });
  }
  if (body.visibility !== undefined && body.visibility !== "private" && body.visibility !== "project") {
    throw new HostApiError("Visibility must be private or project.", { status: 400, code: "VISIBILITY_INVALID" });
  }

  const config = await readConfig(repoPath);
  if (!config?.agents) {
    throw new HostApiError("Project has no configured agent profiles.", {
      status: 400,
      code: "AGENT_CONFIG_MISSING",
      hint: "Add an `agents` section to `konductor.config.json` or re-run `konductor init`.",
    });
  }
  let repository: LaunchPlan["repository"] = null;
  if (body.repository_id !== undefined && body.repository_id !== null && body.repository_id !== PRIMARY_REPOSITORY_ID) {
    const path = typeof body.repository_id === "string" ? repositoryPath(repoPath, config.repositories, body.repository_id) : null;
    if (!path) {
      throw new HostApiError(`No repository called ${String(body.repository_id)} in this project.`, {
        status: 400,
        code: "REPOSITORY_NOT_FOUND",
        hint: "List them with `konductor repos list`, or add one in project configuration.",
      });
    }
    if (!existsSync(path)) {
      throw new HostApiError(`Repository ${body.repository_id} is not at ${path}.`, { status: 400, code: "REPOSITORY_NOT_FOUND" });
    }
    repository = { id: body.repository_id, path };
  }
  if (!body.prompt?.trim()) {
    throw new HostApiError("Prompt is required before a run can start.", {
      status: 400,
      code: "PROMPT_REQUIRED",
      hint: "Enter a task prompt in the dashboard or pass `--prompt` on the CLI.",
    });
  }

  const profileId = body.profile_id ?? config.agents.default_profile;
  const profile = config.agents.profiles.find((item) => item.id === profileId);
  if (!profile) {
    throw new HostApiError(`Profile ${profileId} was not found.`, {
      status: 400,
      code: "PROFILE_NOT_FOUND",
      hint: "Select a valid profile or update `konductor.config.json`.",
      details: [`Requested profile: ${profileId}`],
    });
  }

  const override = <T>(value: T | null | undefined, fallback: T | undefined): T | null =>
    value === undefined ? fallback ?? null : value;
  const effort = override(body.effort, profile.effort);
  if (effort !== null && !ReasoningEffortSchema.safeParse(effort).success) {
    throw new HostApiError(`Unknown reasoning effort: ${String(effort)}.`, { status: 400, code: "RUN_LIMITS_INVALID" });
  }
  const limits = {
    max_budget_usd: override(body.max_budget_usd, profile.limits?.max_budget_usd),
    max_turns: override(body.max_turns, profile.limits?.max_turns),
  };
  if (limits.max_budget_usd !== null && !(typeof limits.max_budget_usd === "number" && limits.max_budget_usd > 0 && limits.max_budget_usd <= 10_000)) {
    throw new HostApiError("Spend limit must be a positive amount up to $10,000.", { status: 400, code: "RUN_LIMITS_INVALID", details: [`Received: ${String(limits.max_budget_usd)}`] });
  }
  if (limits.max_turns !== null && !(Number.isInteger(limits.max_turns) && limits.max_turns >= 1 && limits.max_turns <= 10_000)) {
    throw new HostApiError("Turn limit must be a whole number from 1 to 10,000.", { status: 400, code: "RUN_LIMITS_INVALID", details: [`Received: ${String(limits.max_turns)}`] });
  }

  // The subagent count needs only the profile, so a bad one fails before any
  // binary probing; the subagent model is checked against the manifest below.
  const maxSubagents = body.mode === "orchestrator"
    ? body.max_subagents ?? profile.orchestration?.max_subagents ?? 4
    : null;
  if (maxSubagents !== null && (!Number.isInteger(maxSubagents) || maxSubagents < 1 || maxSubagents > MAX_SUBAGENTS_LIMIT)) {
    throw new HostApiError(`Max subagents must be a whole number between 1 and ${MAX_SUBAGENTS_LIMIT}.`, {
      status: 400,
      code: "ORCHESTRATION_INVALID",
      hint: "Set max subagents on the launch form or the profile's orchestration defaults.",
      details: [`Received: ${String(body.max_subagents)}`],
    });
  }

  let manifest: AgentAdapterManifest;
  try {
    manifest = await resolveAdapter(profile.adapter, repoPath);
  } catch (error) {
    throw new HostApiError(error instanceof Error ? error.message : String(error), {
      status: 400,
      code: "ADAPTER_NOT_FOUND",
      hint: "Run `konductor adapters list` to see what is available.",
    });
  }

  // Preflight: the same checks the configuration dialog and the save route run.
  // Errors here mean the saved profile cannot launch the way it reads.
  const preflight = validateProfile({ ...profile, ...(effort ? { effort } : {}) }, manifest, config.agents.provider_connections ?? [])
    .filter((issue) => issue.severity === "error" && issue.field !== "provider_connection_id" && issue.field !== "provider");
  if (preflight.length > 0) {
    throw new HostApiError(`The "${profile.title}" profile cannot launch as configured.`, {
      status: 400,
      code: "PROFILE_INVALID",
      hint: "Edit the profile in the agent configuration.",
      details: preflight.map((issue) => issue.message),
    });
  }

  const label = profile.title || manifest.title;
  const binary = profile.binary ?? manifest.binary;
  const resolvedBinary = profile.binary ? Bun.which(profile.binary) : resolveAdapterBinary(manifest);
  if (!resolvedBinary) {
    throw new HostApiError(`${label} binary is not installed: ${binary}`, {
      status: 400,
      code: "AGENT_BINARY_NOT_FOUND",
      hint: `Run \`konductor adapters setup ${manifest.id}\`, or set "binary" on the profile.`,
      details: [`Configured binary: ${binary}`, `Adapter: ${manifest.id}`],
    });
  }

  // The harness decides which providers it can reach; a profile that names another
  // is a misconfiguration, not something to paper over with a default.
  let selection: ReturnType<typeof resolveModel>;
  try {
    selection = resolveModel(manifest, profile, { provider: body.provider, model: body.model });
  } catch (error) {
    throw new HostApiError(error instanceof Error ? error.message : String(error), {
      status: 400,
      code: "MODEL_NOT_SUPPORTED",
      hint: `Edit the "${profile.title}" profile's provider and model in the agent configuration.`,
      details: [`Adapter: ${manifest.id}`, `Supported providers: ${manifest.providers.map((item) => item.id).join(", ")}`],
    });
  }

  let orchestration: RunOrchestration | null = null;
  let subagentArgument: string | null = null;
  if (maxSubagents !== null) {
    const subagentModel = body.subagent_model?.trim() || profile.orchestration?.subagent_model?.trim() || selection.model;
    try {
      const subagentSelection = resolveModel(manifest, profile, { provider: selection.provider.id, model: subagentModel ?? undefined });
      subagentArgument = subagentSelection.argument;
      orchestration = { max_subagents: maxSubagents, subagent_model: subagentSelection.model };
    } catch (error) {
      throw new HostApiError(error instanceof Error ? error.message : String(error), {
        status: 400,
        code: "ORCHESTRATION_INVALID",
        hint: "Choose a subagent model the selected harness can run.",
      });
    }
  }

  // A saved connection is opt-in: it must name this provider and explicitly list
  // this harness. Its key is read from host-only storage just before launch.
  const providerConnections = config.agents.provider_connections ?? [];
  const providerConnection = profile.provider_connection_id
    ? providerConnections.find((connection) => connection.id === profile.provider_connection_id) ?? null
    : providerConnections.find((connection) =>
      connection.enabled && connection.provider === selection.provider.id && connection.compatible_adapters.includes(manifest.id),
    ) ?? null;
  if (profile.provider_connection_id && (!providerConnection || !providerConnection.enabled ||
    providerConnection.provider !== selection.provider.id || !providerConnection.compatible_adapters.includes(manifest.id))) {
    throw new HostApiError(`Provider connection "${profile.provider_connection_id}" is not compatible with ${label}.`, {
      code: "PROFILE_PROVIDER_CONNECTION_INVALID",
      hint: "Edit the profile's provider connection or its harness/provider selection.",
    });
  }
  const providerSecret = providerConnection ? await readProviderSecret(projectId, providerConnection.id) : null;

  if (config.agents.prompt_packs.length === 0) {
    throw new HostApiError("No prompt packs are configured for this project.", {
      status: 400,
      code: "PROMPT_PACKS_MISSING",
      hint: "Add at least one prompt pack to `konductor.config.json`.",
    });
  }
  const packIds = body.prompt_packs?.length ? body.prompt_packs : [config.agents.prompt_packs[0]!.id];
  const packs = packIds
    .map((id) => config.agents!.prompt_packs.find((pack) => pack.id === id) ?? null)
    .filter((pack): pack is PromptPack => pack !== null);
  const missingPackIds = packIds.filter((id) => !packs.some((pack) => pack.id === id));
  if (missingPackIds.length > 0) {
    throw new HostApiError("One or more selected prompt packs do not exist.", {
      status: 400,
      code: "PROMPT_PACK_NOT_FOUND",
      hint: "Pick a configured prompt pack or update `konductor.config.json`.",
      details: missingPackIds.map((id) => `Missing prompt pack: ${id}`),
    });
  }

  return {
    entry,
    repoPath,
    config,
    profile,
    manifest,
    label,
    resolvedBinary,
    selection,
    orchestration,
    subagentArgument,
    providerConnection,
    providerSecret,
    packs,
    featureItemIds,
    todoIds,
    repository,
    source: body.source ?? "dashboard",
    prompt: body.prompt,
    effort,
    limits,
  };
}
