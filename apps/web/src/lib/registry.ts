import type { ModuleId, ModuleManifest } from "@konductor/schema";
import type { ConnectionModels, HarnessCapabilities, ModelListSource, ModelOption, ReasoningEffort, SshAccess } from "@konductor/schema";
import { ApiError, apiErrorFromResponse, apiFetch, type ApiErrorPayload } from "./errors.js";
import type {
  AgentProfile,
  AssetLibrary,
  AssetBucket,
  AssetManagerConfig,
  AssetMetadata,
  AssetVariation,
  Decision,
  DecisionFeatureDraft,
  DecisionImpact,
  DecisionKind,
  FeatureItemStatus,
  TodoStatus,
  ManagedAsset,
  KonductorConfig,
  ProjectFeatureFlags,
  ProjectImportantPaths,
  PromptPack,
  Registry,
  RunSummary,
  LaunchMode,
  SkillProfile,
  ProviderConnection,
  StatusSnapshot,
  TelemetrySnapshot,
  TodoItem,
  UpdateEntry,
  AccessTokenSummary,
  AuthStatus,
  AuthUser,
  AuthUserProfile,
  ConfigurationScopeType,
  ConfigurationState,
  FeatureFlags,
  UserPermissionSet,
  RemoteAccessSettings,
  ThemePreference,
  TokenPermission,
  TokenRole,
  ChangeRequest,
  ChangeRequestStatus,
  ChangeRequestSubmit,
  GitBranch,
  PortSettings,
  PreviewInstance,
  PreviewStatus,
  ReviewSession,
  ReviewSessionCreate,
  ProjectSpaceSummary,
  RootStatus,
} from "./types.js";

// Errors live in errors.ts (the dashboard side of the shared error contract).
export { ApiError, InputError, apiFetch, describeError, formatApiError, type ApiErrorPayload, type DescribedError } from "./errors.js";

export interface HostHealth {
  ok: boolean;
  running: boolean;
  host_id: string | null;
  pid: number | null;
  port: number;
  running_runs: string[];
  state_path: string;
  log_path: string;
  stale_pid: boolean;
  error?: string;
  code?: string;
  hint?: string;
  details?: string[];
}

/** A 202 is an accepted request, not its result: the launch waits for a person first. */
export function isApprovalRequired(status: number, body: unknown): boolean {
  return status === 202 && (body as ApiErrorPayload | null)?.code === "APPROVAL_REQUIRED";
}

/** The approval a refused launch is waiting on, or null for any other error. */
export function approvalIdOf(error: unknown): string | null {
  return error instanceof ApiError && error.code === "APPROVAL_REQUIRED" ? error.details[0] ?? null : null;
}

function safeJsonParse(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function requestJson<T>(input: RequestInfo | URL, init: RequestInit | undefined, fallback: string): Promise<T> {
  const res = await apiFetch(input, init);
  const text = await res.text();
  const parsed = text ? safeJsonParse(text) : null;
  // A 202 APPROVAL_REQUIRED is thrown too: the launch has not happened yet.
  if (!res.ok || isApprovalRequired(res.status, parsed)) {
    const error = apiErrorFromResponse(res.status, parsed, fallback);
    // The session ended under us: let the shell drop to the sign-in screen.
    if (res.status === 401 && error.code === "SESSION_REQUIRED") {
      window.dispatchEvent(new Event(SESSION_REQUIRED_EVENT));
    }
    throw error;
  }
  if (parsed !== null) return parsed as T;
  throw new ApiError(fallback, { status: res.status });
}

export const SESSION_REQUIRED_EVENT = "konductor:session-required";

export async function fetchAuthStatus(): Promise<AuthStatus> {
  return requestJson<AuthStatus>("/api/auth/session", undefined, "Failed to check the session");
}

export async function login(email: string, password: string): Promise<AuthStatus> {
  return requestJson<AuthStatus>("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  }, "Sign-in failed");
}

export async function saveMyTodoPins(pinnedPhaseIds: string[]): Promise<{ user: AuthUser }> {
  return requestJson("/api/auth/me/todo-pins", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pinned_todo_phase_ids: pinnedPhaseIds }),
  }, "Failed to save pinned phases");
}

export async function logout(): Promise<AuthStatus> {
  return requestJson<AuthStatus>("/api/auth/logout", { method: "POST" }, "Sign-out failed");
}

export async function fetchRootStatus(): Promise<RootStatus> {
  return requestJson<RootStatus>("/api/root/session", undefined, "Failed to check the root session");
}

export async function rootLogin(key: string): Promise<RootStatus> {
  return requestJson<RootStatus>("/api/root/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  }, "Root sign-in failed");
}

export async function rootLogout(): Promise<RootStatus> {
  return requestJson<RootStatus>("/api/root/logout", { method: "POST" }, "Root sign-out failed");
}

export async function fetchProjectSpaces(): Promise<{ spaces: ProjectSpaceSummary[] }> {
  return requestJson("/api/root/spaces", undefined, "Failed to load project spaces");
}

export async function createProjectSpace(input: {
  name: string;
  admin: { display_name: string; email: string; password: string };
}): Promise<{ space: ProjectSpaceSummary }> {
  return requestJson("/api/root/spaces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, "Failed to create the project space");
}

export async function fetchRegistry(): Promise<Registry> {
  return requestJson<Registry>("/api/registry", undefined, "Failed to fetch registry");
}

export interface ConfigurationScope {
  type: ConfigurationScopeType;
  id: string;
  label: string;
  projectIds: string[];
}

function configurationBase(scope: Pick<ConfigurationScope, "type" | "id">): string {
  return `/api/config/${scope.type}/${encodeURIComponent(scope.id)}`;
}

export async function fetchConfiguration(scope: ConfigurationScope): Promise<ConfigurationState> {
  return requestJson(configurationBase(scope), undefined, `Failed to load ${scope.label} configuration`);
}

export async function saveGeneralConfiguration(
  scope: ConfigurationScope,
  theme: ThemePreference,
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/general`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ theme }),
  }, "Failed to save appearance settings");
}

export async function saveRemoteConfiguration(
  scope: ConfigurationScope,
  remote: RemoteAccessSettings,
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/remote`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(remote),
  }, "Failed to save remote settings");
}

export async function saveAuthenticationEnabled(
  scope: ConfigurationScope,
  enabled: boolean,
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/auth`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  }, "Failed to save authentication settings");
}

export async function connectGitHub(
  scope: ConfigurationScope,
  token: string,
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/integrations/github`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  }, "Failed to connect GitHub");
}

export async function disconnectGitHub(scope: ConfigurationScope): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/integrations/github`, {
    method: "DELETE",
  }, "Failed to disconnect GitHub");
}

export async function updateMyProfile(patch: {
  display_name?: string;
  profile?: Partial<Record<keyof AuthUserProfile, string | null>>;
}): Promise<{ user: AuthUser }> {
  return requestJson("/api/auth/me/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }, "Failed to save your profile");
}

export async function uploadMyAvatar(file: Blob): Promise<{ user: AuthUser }> {
  return requestJson("/api/auth/me/avatar", {
    method: "PUT",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  }, "Failed to upload the profile picture");
}

export async function removeMyAvatar(): Promise<{ user: AuthUser }> {
  return requestJson("/api/auth/me/avatar", { method: "DELETE" }, "Failed to remove the profile picture");
}

export async function connectMyGitHub(token: string): Promise<{ user: AuthUser }> {
  return requestJson("/api/auth/me/github", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  }, "Failed to connect GitHub");
}

export async function disconnectMyGitHub(): Promise<{ user: AuthUser }> {
  return requestJson("/api/auth/me/github", { method: "DELETE" }, "Failed to disconnect GitHub");
}

/** Uploaded picture first, then the linked GitHub avatar; null means show initials. */
export function userAvatarSrc(user: Pick<AuthUser, "id" | "avatar" | "github">): string | null {
  if (user.avatar) return `/api/auth/users/${encodeURIComponent(user.id)}/avatar?v=${user.avatar.sha256.slice(0, 12)}`;
  return user.github?.avatar_url ?? null;
}

export async function createConfigurationUser(
  scope: ConfigurationScope,
  input: { display_name: string; email: string; password: string; role: "admin" | "member"; permission_sets?: UserPermissionSet[] },
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/auth/users`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, "Failed to create user");
}

/** Disabling a member offboards them: tokens revoked, sessions handed to you. */
export async function setConfigurationUserStatus(scope: ConfigurationScope, userId: string, status: "active" | "disabled"): Promise<ConfigurationState> {
  const result = await requestJson<{ state: ConfigurationState }>(`${configurationBase(scope)}/auth/users/${encodeURIComponent(userId)}/status`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  }, "Failed to change the member's status");
  return result.state;
}

export async function removeConfigurationUser(scope: ConfigurationScope, userId: string): Promise<ConfigurationState> {
  const result = await requestJson<{ state: ConfigurationState }>(`${configurationBase(scope)}/auth/users/${encodeURIComponent(userId)}`, { method: "DELETE" }, "Failed to remove the member");
  return result.state;
}

export async function saveConfigurationUserPermissionSets(
  scope: ConfigurationScope,
  userId: string,
  permissionSets: UserPermissionSet[],
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/auth/users/${encodeURIComponent(userId)}/permission-sets`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ permission_sets: permissionSets }),
  }, "Failed to save permission sets");
}

export async function saveConfigurationUserTodoPins(
  scope: ConfigurationScope,
  userId: string,
  pinnedTodoPhaseIds: string[],
): Promise<ConfigurationState> {
  return requestJson(`${configurationBase(scope)}/auth/users/${encodeURIComponent(userId)}/todo-pins`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pinned_todo_phase_ids: pinnedTodoPhaseIds }),
  }, "Failed to save pinned to-do phases");
}

export async function fetchConfigurationTokens(
  scope: ConfigurationScope,
): Promise<AccessTokenSummary[]> {
  const projects = encodeURIComponent(scope.projectIds.join(","));
  const result = await requestJson<{ tokens: AccessTokenSummary[] }>(
    `${configurationBase(scope)}/tokens?projects=${projects}`,
    undefined,
    "Failed to load access tokens",
  );
  return result.tokens;
}

export async function createConfigurationToken(
  scope: ConfigurationScope,
  input: {
    name: string;
    project_ids: string[];
    role: TokenRole;
    permissions?: TokenPermission[];
    expires_at?: string | null;
  },
): Promise<{ token: string; record: AccessTokenSummary }> {
  return requestJson(`${configurationBase(scope)}/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, "Failed to create access token");
}

export async function revokeConfigurationToken(tokenId: string): Promise<AccessTokenSummary> {
  const result = await requestJson<{ token: AccessTokenSummary }>(
    `/api/access-tokens/${encodeURIComponent(tokenId)}`,
    { method: "DELETE" },
    "Failed to revoke access token",
  );
  return result.token;
}

export interface ProjectData {
  entry: Registry["projects"][number];
  status: StatusSnapshot | null;
  telemetry: TelemetrySnapshot | null;
  history: unknown[];
  updates: UpdateEntry[];
  runs: RunSummary[];
  config: KonductorConfig | null;
  decisions: Decision[];
  important_paths: ProjectImportantPaths;
}

export async function fetchProject(id: string): Promise<ProjectData> {
  return requestJson<ProjectData>(`/api/project/${id}`, undefined, `Failed to fetch project ${id}`);
}

export async function resetProjectTelemetry(id: string): Promise<TelemetrySnapshot | null> {
  const result = await requestJson<{ telemetry: TelemetrySnapshot | null }>(
    `/api/project/${id}/telemetry/reset`,
    { method: "POST" },
    `Failed to reset telemetry for ${id}`,
  );
  return result.telemetry;
}

export async function deleteProject(id: string): Promise<void> {
  await requestJson<{ ok: true }>(`/api/project/${id}`, { method: "DELETE" }, `Failed to delete project ${id}`);
}

export interface AgentData {
  config: KonductorConfig | null;
  active_runs: RunSummary[];
  past_runs: RunSummary[];
}

export interface AgentWorkspaceConfig {
  default_profile: string;
  profiles: AgentProfile[];
  prompt_packs: PromptPack[];
  skill_profiles: SkillProfile[];
  provider_connections: ProviderConnection[];
  /** Project-wide cap on running sessions; absent means none. */
  max_concurrent_sessions?: number;
  tasks?: NonNullable<KonductorConfig["agents"]>["tasks"];
}

export interface AgentWorkspacePayload {
  agents: AgentWorkspaceConfig;
  /** Pasted keys travel once to host-only secret storage and are never returned. */
  provider_keys?: Record<string, string>;
}

export interface StartRunPayload {
  profile_id?: string;
  prompt: string;
  prompt_packs?: string[];
  feature_item_id?: string | null;
  /** Multiple features selected together in the Features workspace. */
  feature_item_ids?: string[];
  /** To-dos the run is launched to complete; selected features are context for them. */
  todo_ids?: string[];
  todo_id?: string | null;
  /** Resolved decision the run carries out; the host adds its outcome to the brief. */
  decision_id?: string | null;
  source?: "dashboard" | "cli";
  slug?: string;
  /** Override the profile's provider/model for this launch. */
  provider?: string;
  model?: string;
  worktree?: boolean;
  /** Absent means a single agent. */
  mode?: LaunchMode;
  /** Orchestrator limits; absent fields fall back to the profile's defaults. */
  max_subagents?: number;
  subagent_model?: string;
  /** Run overrides of the profile's effort and limits; null clears the profile's limit. */
  effort?: ReasoningEffort | null;
  max_budget_usd?: number | null;
  max_turns?: number | null;
}

/** One live agent, as reported by the host's fleet endpoint. */
export interface FleetAgent {
  slug: string;
  run_id: string;
  project_id: string;
  profile_id: string | null;
  profile_title: string | null;
  adapter_id: string;
  adapter_title: string;
  provider: string | null;
  model: string | null;
  transport: "tmux";
  session_name: string;
  window_id: string;
  pane_id: string;
  /** Paste-ready shell command that attaches a terminal to this agent's window. */
  attach_command: string;
  agent_status: "starting" | "working" | "idle" | "blocked" | "done" | "dead";
  reason: string;
  cwd: string | null;
  worktree_path: string | null;
  branch: string | null;
  feature_item_title: string | null;
  started_at: string | null;
}

/** A provider a harness can drive, with the models the picker offers for it. */
export interface AdapterProvider {
  id: string;
  title: string;
  models: ModelOption[];
  /** Short names the harness resolves itself, e.g. `sonnet`. */
  model_aliases?: string[] | undefined;
  /** What this harness runs of the provider's list; see `offeredModels`. */
  models_match?: string | undefined;
  hide_deprecated?: boolean | undefined;
  /** The provider's usual base URL. */
  endpoint?: string | undefined;
  /** Absent on older hosts. */
  models_source?: ModelListSource | undefined;
}

/** One agent Konductor knows how to drive, and whether it is installed here. */
export interface AdapterInfo {
  id: string;
  title: string;
  binary: string;
  homepage: string | null;
  verified: boolean;
  source: "builtin" | "user" | "project";
  manifest_path: string | null;
  /** The launch command line, with placeholders, for display. */
  launch: string;
  /** One entry means the harness is bound to that provider. */
  providers: AdapterProvider[];
  model_format: "id" | "provider/id";
  /** Null when the harness has no declared way to receive a subagent model. */
  subagents: { model_env?: string } | null;
  mcp: string;
  telemetry: string;
  /** Structured transports the manifest declares, in preference order; absent on older hosts. */
  transports?: Array<{ kind: "claude_agent_sdk" | "codex_app_server" | "acp" | "managed_agents"; argv?: string[] }>;
  /** What the harness can do over each transport, tmux last; absent on older hosts. */
  capabilities?: HarnessCapabilities[];
  setup: AdapterSetupStatus;
  installed: boolean;
  path: string | null;
  version: string | null;
}

export interface AdapterSetupStatus {
  supported: boolean;
  configured: boolean;
  directory: string | null;
  runtime_package: string | null;
  mcp_package: string | null;
  note: string | null;
}

export async function setupHarness(
  projectId: string,
  adapterId: string,
  installMissingBinary = false,
): Promise<AdapterSetupStatus & { changed: boolean }> {
  return requestJson(
    `/api/project/${projectId}/adapters/${encodeURIComponent(adapterId)}/setup`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ install_missing_binary: installMissingBinary }),
    },
    `Failed to set up ${adapterId}`,
  );
}

export async function fetchFleet(): Promise<{ agents: FleetAgent[] }> {
  return requestJson<{ agents: FleetAgent[] }>("/api/agents", undefined, "Failed to fetch fleet");
}

/** Ask a provider connection for the models its saved key can use. */
export async function fetchConnectionModels(projectId: string, connectionId: string): Promise<ConnectionModels> {
  return requestJson(
    `/api/project/${projectId}/provider-connections/${encodeURIComponent(connectionId)}/models`,
    undefined,
    "Failed to list the provider's models",
  );
}

export async function fetchAdapters(projectId: string): Promise<{
  adapters: AdapterInfo[];
  issues: Array<{ path: string; message: string }>;
}> {
  return requestJson(
    `/api/project/${projectId}/adapters`,
    undefined,
    "Failed to fetch agent adapters",
  );
}

export async function sendToAgent(slug: string, text: string): Promise<{ slug: string }> {
  return requestJson(
    `/api/agent/${encodeURIComponent(slug)}/send`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
    `Failed to send to ${slug}`,
  );
}

/** Explicitly answer a recognized harness dialog; this never runs automatically. */
export async function respondToAgentDialog(slug: string, action: "accept" | "cancel"): Promise<{ slug: string }> {
  return requestJson(
    `/api/agent/${encodeURIComponent(slug)}/respond`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) },
    `Failed to respond to ${slug}`,
  );
}

export async function readAgentScreen(
  slug: string,
  options: { source?: "visible" | "scrollback"; lines?: number; ansi?: boolean } = {},
): Promise<{ slug: string; text: string }> {
  const params = new URLSearchParams();
  if (options.source) params.set("source", options.source);
  if (options.lines) params.set("lines", String(options.lines));
  if (options.ansi) params.set("ansi", "1");
  return requestJson(
    `/api/agent/${encodeURIComponent(slug)}/read?${params.toString()}`,
    undefined,
    `Failed to read ${slug}`,
  );
}

export async function stopAgent(slug: string): Promise<RunSummary> {
  return requestJson<RunSummary>(
    `/api/agent/${encodeURIComponent(slug)}/stop`,
    { method: "POST" },
    `Failed to stop ${slug}`,
  );
}

export interface CreateFeaturePayload {
  title: string;
  description?: string;
  category_id?: string;
  phase_ids?: string[];
  status?: FeatureItemStatus;
  create_todo?: boolean;
}

export interface UpdateFeaturePayload {
  title?: string;
  description?: string;
  status?: FeatureItemStatus;
  category_id?: string;
  phase_ids?: string[];
  related_asset_ids?: string[];
}

export interface CreateTodoPayload {
  title: string;
  description?: string;
  status?: TodoStatus;
  related_feature_item_ids?: string[];
  related_phase_ids?: string[];
  related_asset_ids?: string[];
  creates_feature?: boolean;
  category_id?: string;
  phase_ids?: string[];
  imminent?: boolean;
  feature_item_id?: string | null;
  requires_manual_check?: boolean;
  check_notes?: string;
}

export async function createProjectFeatureCategory(
  id: string,
  title: string,
): Promise<{ category_id: string }> {
  return requestJson(
    `/api/project/${id}/features/categories`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    },
    `Failed to create feature category for ${id}`,
  );
}

export async function reorderProjectFeaturePhases(
  id: string,
  phaseIds: string[],
): Promise<{ phase_ids: string[] }> {
  return requestJson(
    `/api/project/${id}/features/phases`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase_ids: phaseIds }),
    },
    `Failed to reorder feature phases for ${id}`,
  );
}

export async function saveProjectFeaturePhases(
  id: string,
  phases: Array<{ id?: string; title: string }>,
): Promise<{ phases: Array<{ id: string; title: string }> }> {
  return requestJson(
    `/api/project/${id}/features/phases`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phases }),
    },
    `Failed to save feature phases for ${id}`,
  );
}

export async function updateProjectFeaturePhases(
  id: string,
  featureId: string,
  phaseIds: string[],
): Promise<{ feature_item_id: string; phase_ids: string[] }> {
  return requestJson(
    `/api/project/${id}/features/${encodeURIComponent(featureId)}/phases`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase_ids: phaseIds }),
    },
    `Failed to update feature phases for ${id}`,
  );
}

export async function fetchProjectAgents(id: string): Promise<AgentData> {
  return requestJson<AgentData>(
    `/api/project/${id}/agents`,
    undefined,
    `Failed to fetch project agents for ${id}`,
  );
}

export async function saveProjectAgentsWorkspace(
  id: string,
  payload: AgentWorkspacePayload,
): Promise<AgentData> {
  return requestJson<AgentData>(
    `/api/project/${id}/agents/workspace`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to save agent workspace for ${id}`,
  );
}

export async function startProjectRun(id: string, payload: StartRunPayload): Promise<RunSummary> {
  return requestJson<RunSummary>(
    `/api/project/${id}/runs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to start run for ${id}`,
  );
}

export async function createProjectFeature(
  id: string,
  payload: CreateFeaturePayload,
): Promise<{ category_id: string; feature_item_id: string }> {
  return requestJson<{ category_id: string; feature_item_id: string }>(
    `/api/project/${id}/features`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to create feature for ${id}`,
  );
}

export async function updateProjectFeature(
  id: string,
  featureId: string,
  payload: UpdateFeaturePayload,
): Promise<{ feature_item_id: string; category_id: string }> {
  return requestJson<{ feature_item_id: string; category_id: string }>(
    `/api/project/${id}/features/${encodeURIComponent(featureId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to update feature ${featureId} for ${id}`,
  );
}

export async function deleteProjectFeature(id: string, featureId: string): Promise<void> {
  await requestJson(
    `/api/project/${id}/features/${encodeURIComponent(featureId)}`,
    { method: "DELETE" },
    `Failed to delete feature ${featureId} for ${id}`,
  );
}

export async function createProjectTodo(
  id: string,
  payload: CreateTodoPayload,
): Promise<{ todo_id: string; feature_item_id: string | null }> {
  return requestJson(
    `/api/project/${id}/todos`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
    `Failed to create to-do for ${id}`,
  );
}

export async function updateProjectTodo(
  id: string,
  todoId: string,
  payload: Partial<Pick<CreateTodoPayload, "title" | "description" | "status" | "related_feature_item_ids" | "related_phase_ids" | "related_asset_ids" | "creates_feature" | "imminent" | "feature_item_id" | "requires_manual_check" | "check_notes">>,
): Promise<{ todo_id: string }> {
  return requestJson(
    `/api/project/${id}/todos/${encodeURIComponent(todoId)}`,
    { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
    `Failed to update to-do for ${id}`,
  );
}

export interface DecisionPayload {
  title?: string;
  question?: string;
  context?: string;
  kind?: DecisionKind;
  /** Problem description; required when `kind` is "open_ended". */
  problem?: string;
  impact?: DecisionImpact;
  owner?: string | null;
  options?: Array<{
    id?: string;
    title: string;
    description?: string;
    consequences?: string;
    creates_features?: DecisionFeatureDraft[];
  }>;
  feature_item_ids?: string[];
}

export interface ResolveDecisionPayload {
  /** One of the decision's options; omitted for open-ended decisions. */
  option_id?: string;
  /** Free-text resolution for open-ended decisions. */
  answer?: string;
  rationale?: string;
  create_features?: DecisionFeatureDraft[];
  handoff?: {
    profile_id?: string;
    prompt: string;
    prompt_packs?: string[];
    feature_item_id?: string | null;
    worktree?: boolean;
  };
}

export interface ResolveDecisionResult {
  decision: Decision;
  run: RunSummary | null;
  /** Set when the decision resolved but the agent hand-off could not start. */
  handoff_error?: string;
}

export async function createProjectDecision(id: string, payload: DecisionPayload): Promise<Decision> {
  const result = await requestJson<{ decision: Decision }>(
    `/api/project/${id}/decisions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to create decision for ${id}`,
  );
  return result.decision;
}

export async function updateProjectDecision(id: string, decisionId: string, payload: DecisionPayload): Promise<Decision> {
  const result = await requestJson<{ decision: Decision }>(
    `/api/project/${id}/decisions/${encodeURIComponent(decisionId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to update decision ${decisionId}`,
  );
  return result.decision;
}

export async function resolveProjectDecision(
  id: string,
  decisionId: string,
  payload: ResolveDecisionPayload,
): Promise<ResolveDecisionResult> {
  return requestJson<ResolveDecisionResult>(
    `/api/project/${id}/decisions/${encodeURIComponent(decisionId)}/resolve`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to resolve decision ${decisionId}`,
  );
}

export async function fetchHostHealth(): Promise<HostHealth> {
  return requestJson<HostHealth>("/api/host/health", undefined, "Failed to fetch host health");
}

export type SkillSource = "npm" | "github";

export interface SkillLink {
  source: SkillSource;
  url: string;
  name: string;
  version?: string;
}

export interface SkillInstallResult {
  ok?: boolean;
  command: string;
  stdout: string;
  stderr: string;
  error?: string;
}

export async function installSkillPackage(
  id: string,
  payload: { source: SkillSource; url: string },
): Promise<SkillInstallResult> {
  return requestJson<SkillInstallResult>(
    `/api/project/${id}/skills/install`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    `Failed to install skill package for ${id}`,
  );
}

export interface AssetWorkspaceData {
  settings: AssetManagerConfig;
  library: AssetLibrary;
  /** Open asset-request to-dos; an asset is "requested" while one names it. */
  requests: TodoItem[];
}

export interface AssetRequestPayload {
  note?: string;
  phase_ids?: string[];
}

export interface AssetUploadPayload {
  file_name: string;
  media_type?: string;
  content_base64?: string;
  source_project_path?: string;
  variation_name?: string;
  used?: boolean;
}

export async function fetchAssetWorkspace(id: string): Promise<AssetWorkspaceData> {
  return requestJson<AssetWorkspaceData>(
    `/api/project/${id}/assets`,
    undefined,
    `Failed to fetch assets for ${id}`,
  );
}

export async function saveAssetSettings(
  id: string,
  settings: AssetManagerConfig,
): Promise<AssetWorkspaceData> {
  return requestJson<AssetWorkspaceData>(
    `/api/project/${id}/assets/settings`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    },
    `Failed to save asset settings for ${id}`,
  );
}

export async function createAssetCategory(
  id: string,
  payload: {
    title: string;
    parent_id?: string | null;
    color?: AssetBucket["color"];
    preset?: AssetManagerConfig["preset"];
    instruction?: string;
    path?: string | null;
    accepted_types?: string[];
    prevent_agent_uploads?: boolean;
    metadata?: AssetMetadata;
  },
): Promise<void> {
  await requestJson(`/api/project/${id}/assets/buckets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, "Failed to create asset category");
}

export async function updateAssetCategorySettings(
  id: string,
  categoryId: string,
  settings: { prevent_agent_uploads?: boolean; color?: AssetBucket["color"] },
): Promise<void> {
  await requestJson(`/api/project/${id}/assets/buckets/${encodeURIComponent(categoryId)}/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  }, "Failed to update category settings");
}

export async function deleteAssetCategory(id: string, categoryId: string): Promise<{ moved_assets: number; deleted_folders: number }> {
  return requestJson(`/api/project/${id}/assets/buckets/${encodeURIComponent(categoryId)}`, {
    method: "DELETE",
  }, "Failed to delete asset folder");
}

export async function moveAssetCategory(id: string, categoryId: string, parentId: string | null): Promise<void> {
  await requestJson(`/api/project/${id}/assets/buckets/${encodeURIComponent(categoryId)}/parent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ parent_id: parentId }),
  }, "Failed to move asset folder");
}

export async function moveManagedAssetRequest(id: string, assetId: string, bucketId: string): Promise<void> {
  await requestJson(`/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/bucket`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bucket_id: bucketId }),
  }, "Failed to move asset");
}

export async function updateAssetCategoryMetadata(
  id: string,
  categoryId: string,
  metadata: AssetMetadata,
): Promise<void> {
  await requestJson(`/api/project/${id}/assets/buckets/${encodeURIComponent(categoryId)}/metadata`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(metadata),
  }, "Failed to update category metadata");
}

export async function uploadManagedAsset(
  id: string,
  payload: {
    bucket_id: string;
    name: string;
    metadata: AssetMetadata;
    /** Omitted for a placeholder asset (typically a request). */
    upload?: AssetUploadPayload;
    request?: AssetRequestPayload;
  },
): Promise<ManagedAsset & { request?: TodoItem }> {
  return requestJson<ManagedAsset & { request?: TodoItem }>(`/api/project/${id}/assets/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, "Failed to upload asset");
}

export async function requestManagedAsset(id: string, assetId: string, payload: AssetRequestPayload): Promise<TodoItem> {
  return requestJson<TodoItem>(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/request`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
    "Failed to request asset",
  );
}

export async function resolveAssetRequest(id: string, assetId: string): Promise<TodoItem> {
  return requestJson<TodoItem>(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/request/resolve`,
    { method: "POST" },
    "Failed to resolve asset request",
  );
}

export async function uploadAssetVariation(
  id: string,
  assetId: string,
  payload: AssetUploadPayload,
): Promise<AssetVariation> {
  return requestJson<AssetVariation>(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/variations`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    "Failed to upload asset variation",
  );
}

export async function setAssetVariationUsage(
  id: string,
  assetId: string,
  variationId: string,
  used: boolean,
): Promise<void> {
  await requestJson(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/variations/${encodeURIComponent(variationId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ used }),
    },
    "Failed to update asset variation",
  );
}

/** Records the operator's verdict on a variation; approving also marks it used. */
export async function setAssetVariationApproval(
  id: string,
  assetId: string,
  variationId: string,
  approval: "approved" | "refused",
): Promise<void> {
  await requestJson(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/variations/${encodeURIComponent(variationId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(approval === "approved" ? { approval, used: true } : { approval }),
    },
    "Failed to update asset variation",
  );
}

export async function deleteAssetVariationRequest(
  id: string,
  assetId: string,
  variationId: string,
): Promise<void> {
  await requestJson(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/variations/${encodeURIComponent(variationId)}`,
    { method: "DELETE" },
    "Failed to delete asset variation",
  );
}

export async function updateAssetMetadata(
  id: string,
  assetId: string,
  metadata: AssetMetadata,
): Promise<void> {
  await requestJson(`/api/project/${id}/assets/items/${encodeURIComponent(assetId)}/metadata`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(metadata),
  }, "Failed to update asset metadata");
}

export async function deleteManagedAssetRequest(id: string, assetId: string): Promise<void> {
  await requestJson(
    `/api/project/${id}/assets/items/${encodeURIComponent(assetId)}`,
    { method: "DELETE" },
    "Failed to delete asset",
  );
}

// ---- project files ---------------------------------------------------------

export interface ProjectFileEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size: number | null;
}

export async function fetchProjectDocs(id: string): Promise<string[]> {
  const data = await requestJson<{ files: string[] }>(`/api/project/${id}/docs`, undefined, "Failed to list docs");
  return data.files;
}

export interface ProjectWikiLink {
  target: string;
  label: string;
  path: string | null;
}

export interface ProjectDocLinks {
  path: string;
  outgoing: ProjectWikiLink[];
  backlinks: Array<{ path: string; title: string }>;
}

export async function fetchProjectDocLinks(id: string, path: string): Promise<ProjectDocLinks> {
  return requestJson(
    `/api/project/${id}/docs/links?path=${encodeURIComponent(path)}`,
    undefined,
    "Failed to load document links",
  );
}

export async function saveProjectDoc(id: string, path: string, content: string): Promise<{ path: string; content: string }> {
  return requestJson(
    `/api/project/${id}/docs`,
    { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, content }) },
    "Failed to save document",
  );
}

export async function fetchProjectFiles(id: string, path = ""): Promise<{ path: string; entries: ProjectFileEntry[] }> {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  return requestJson(`/api/project/${id}/files${query}`, undefined, "Failed to list files");
}

export async function searchProjectFiles(id: string, query: string): Promise<ProjectFileEntry[]> {
  const data = await requestJson<{ files: ProjectFileEntry[] }>(
    `/api/project/${id}/files/search?q=${encodeURIComponent(query)}`,
    undefined,
    "Failed to search files",
  );
  return data.files;
}

/** URL of a repo file's raw bytes; usable as an <img>/<iframe> src. */
export function projectFileUrl(id: string, path: string): string {
  return `/api/project/${id}/file?path=${encodeURIComponent(path)}`;
}

/** Fetch a repo file as text. Throws ApiError (413 for oversized files). */
export async function fetchProjectFileText(id: string, path: string): Promise<string> {
  const res = await apiFetch(projectFileUrl(id, path));
  if (!res.ok) {
    throw apiErrorFromResponse(res.status, safeJsonParse(await res.text()), "Couldn't read the file.");
  }
  return res.text();
}

// ---- previews and customer reviews -------------------------------------------

export type PublicReviewSession = Omit<ReviewSession, "token_hash">;

export interface ProjectReviews {
  sessions: PublicReviewSession[];
  requests: ChangeRequest[];
  previews: PreviewInstance[];
}

export interface CustomerReviewData {
  session: PublicReviewSession;
  project_name: string;
  preview: {
    status: PreviewStatus | "missing";
    port: number | null;
    /** Same-origin proxy path when the session is proxied; null means use the port directly. */
    url: string | null;
    access?: "direct" | "proxied";
  };
  requests: ChangeRequest[];
}

export async function fetchProjectReviews(id: string): Promise<ProjectReviews> {
  return requestJson(`/api/project/${id}/reviews`, undefined, "Failed to load reviews");
}

export async function fetchProjectBranches(id: string): Promise<GitBranch[]> {
  const data = await requestJson<{ branches: GitBranch[] }>(`/api/project/${id}/branches`, undefined, "Failed to list branches");
  return data.branches;
}

export async function startPreview(id: string, branch: string): Promise<PreviewInstance> {
  return requestJson(`/api/project/${id}/previews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch, source: "dashboard" }),
  }, "Failed to start preview");
}

export async function stopPreview(id: string, previewId: string, removeWorktree = false): Promise<PreviewInstance> {
  return requestJson(`/api/project/${id}/previews/${encodeURIComponent(previewId)}/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ remove_worktree: removeWorktree }),
  }, "Failed to stop preview");
}

export async function fetchPreviewScreen(id: string, previewId: string): Promise<string> {
  const data = await requestJson<{ screen: string }>(
    `/api/project/${id}/previews/${encodeURIComponent(previewId)}/screen`, undefined, "Failed to read preview output",
  );
  return data.screen;
}

export async function createReviewSession(
  id: string,
  input: ReviewSessionCreate,
): Promise<{ session: PublicReviewSession; token: string }> {
  return requestJson(`/api/project/${id}/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, "Failed to create review link");
}

export async function revokeReviewSession(id: string, sessionId: string): Promise<PublicReviewSession> {
  const data = await requestJson<{ session: PublicReviewSession }>(
    `/api/project/${id}/reviews/${encodeURIComponent(sessionId)}/revoke`, { method: "POST" }, "Failed to revoke review link",
  );
  return data.session;
}

export async function updateChangeRequest(id: string, requestId: string, status: ChangeRequestStatus): Promise<ChangeRequest> {
  const data = await requestJson<{ request: ChangeRequest }>(
    `/api/project/${id}/reviews/requests/${encodeURIComponent(requestId)}`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }) },
    "Failed to update change request",
  );
  return data.request;
}

export async function fetchCustomerReview(token: string): Promise<CustomerReviewData> {
  return requestJson(`/api/review/${encodeURIComponent(token)}`, undefined, "This review link is not available");
}

export async function submitChangeRequest(token: string, input: ChangeRequestSubmit): Promise<ChangeRequest> {
  const data = await requestJson<{ request: ChangeRequest }>(`/api/review/${encodeURIComponent(token)}/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, "Failed to send change request");
  return data.request;
}

/** The browser-facing URL of a preview: the proxy path, or the dashboard's own hostname with the preview port. */
export function previewBrowserUrl(preview: { url: string | null; port: number | null }, path = "/"): string | null {
  if (preview.url) return `${preview.url.replace(/\/$/, "")}${path}`;
  if (preview.port) return `${window.location.protocol}//${window.location.hostname}:${preview.port}${path}`;
  return null;
}

// ---- host ports -----------------------------------------------------------------

export const HOST_SCOPE: ConfigurationScope = { type: "host", id: "local", label: "Host machine", projectIds: [] };

export async function fetchHostPortSettings(): Promise<PortSettings> {
  return (await fetchConfiguration(HOST_SCOPE)).settings.ports;
}

export async function saveHostPortSettings(ports: PortSettings): Promise<PortSettings> {
  const state = await requestJson<ConfigurationState>(`${configurationBase(HOST_SCOPE)}/ports`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ports),
  }, "Failed to save port settings");
  return state.settings.ports;
}

/** SSH details people use to reach the machine that runs the agents; null when unset. */
export async function fetchHostSshAccess(): Promise<SshAccess | null> {
  return (await fetchConfiguration(HOST_SCOPE)).settings.instance?.ssh_access ?? null;
}

export async function saveHostSshAccess(ssh: SshAccess | null): Promise<SshAccess | null> {
  const state = await requestJson<ConfigurationState>(`${configurationBase(HOST_SCOPE)}/ssh`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ssh }),
  }, "Failed to save SSH access");
  return state.settings.instance?.ssh_access ?? null;
}

export async function fetchHostFeatureFlags(): Promise<FeatureFlags> {
  return (await fetchConfiguration(HOST_SCOPE)).settings.features;
}

export const FEATURE_FLAGS_CHANGED_EVENT = "konductor:feature-flags-changed";

export async function saveHostFeatureFlags(features: FeatureFlags): Promise<FeatureFlags> {
  const state = await requestJson<ConfigurationState>(`${configurationBase(HOST_SCOPE)}/features`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(features),
  }, "Failed to save feature settings");
  window.dispatchEvent(new Event(FEATURE_FLAGS_CHANGED_EVENT));
  return state.settings.features;
}


// ---- modules ---------------------------------------------------------------

/** One module as `/api/projects/:id/modules` lists it. */
export type ProjectModuleEntry = ModuleManifest & {
  enabled: boolean;
  settings: Record<string, unknown>;
  schema_version: number;
  compatible: boolean;
};

export async function fetchProjectModules(projectId: string): Promise<ProjectModuleEntry[]> {
  const result = await requestJson<{ modules: ProjectModuleEntry[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/modules`, undefined, "Failed to load modules",
  );
  return result.modules;
}

/** Switch a module on or off in one project. */
export async function setProjectModuleEnabled(projectId: string, moduleId: ModuleId, enabled: boolean): Promise<ProjectModuleEntry> {
  return requestJson<ProjectModuleEntry>(`/api/projects/${encodeURIComponent(projectId)}/modules/${moduleId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  }, "Failed to switch the module");
}

export type UsageTotals = {
  sessions: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  sessions_without_cost: number;
};

/** The Usage module's report for one month. */
export type UsageReport = {
  project_id: string;
  period: string;
  totals: UsageTotals;
  by_profile: Array<UsageTotals & { profile_id: string | null }>;
  by_model: Array<UsageTotals & { model: string | null }>;
  budget: { monthly_usd: number | null; state: "none" | "ok" | "warning" | "over"; remaining_usd: number | null };
};

export async function fetchUsageReport(projectId: string, period?: string): Promise<UsageReport> {
  const query = period ? `?period=${encodeURIComponent(period)}` : "";
  return requestJson<UsageReport>(`/api/projects/${encodeURIComponent(projectId)}/m/usage/report${query}`, undefined, "Failed to load usage");
}

// ---- repositories ------------------------------------------------------------

/** One repository as `/api/projects/:id/repositories` lists it; `primary` is the project's own. */
export type ProjectRepositoryListing = {
  id: string;
  path: string;
  default_branch: string;
  description: string;
  resolved_path: string;
  primary: boolean;
  exists: boolean;
};

const repositoriesUrl = (projectId: string, id?: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/repositories${id ? `/${encodeURIComponent(id)}` : ""}`;

export async function fetchProjectRepositories(projectId: string): Promise<ProjectRepositoryListing[]> {
  return (await requestJson<{ repositories: ProjectRepositoryListing[] }>(repositoriesUrl(projectId), undefined, "Failed to load repositories")).repositories;
}

export async function saveProjectRepository(
  projectId: string,
  repository: { id: string; path: string; default_branch?: string; description?: string },
): Promise<ProjectRepositoryListing[]> {
  const { id, ...body } = repository;
  return (await requestJson<{ repositories: ProjectRepositoryListing[] }>(repositoriesUrl(projectId, id), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, "Failed to save the repository")).repositories;
}

export async function removeProjectRepository(projectId: string, id: string): Promise<ProjectRepositoryListing[]> {
  return (await requestJson<{ repositories: ProjectRepositoryListing[] }>(repositoriesUrl(projectId, id), { method: "DELETE" }, "Failed to remove the repository")).repositories;
}
