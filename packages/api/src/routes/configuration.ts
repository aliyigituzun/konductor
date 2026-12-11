import { randomUUID } from "node:crypto";
import {
  ConfigurationScopeTypeSchema,
  EnvironmentProviderSettingsSchema,
  FeatureFlagsSchema,
  HOST_SCOPE_ID,
  RemoteAccessSettingsSchema,
  SshAccessSchema,
  ThemePreferenceSchema,
  TokenPermissionSchema,
  TokenRoleSchema,
  UserPermissionSetSchema,
  validatePermissionSets,
  type ConfigurationScopeType,
  type TokenPermission,
  type UserPermissionSet,
} from "@konductor/schema";
import {
  createAccessToken,
  createAuthUser,
  connectGitHub,
  disconnectGitHub,
  getProject,
  listAccessTokens,
  listPreviews,
  PortSettingsError,
  updatePortSettings,
  validatePortSettings,
  readConfigurationState,
  revokeAccessToken,
  setAuthenticationEnabled,
  setAuthUserStatus,
  deleteAuthUser,
  assertAuthUserRemovable,
  AuthUserRemovalError,
  offboardUserRecords,
  updateFeatureFlags,
  updateGeneralConfiguration,
  updateRemoteConfiguration,
  updateAuthUserPermissionSets,
  updateAuthUserTodoPins,
  updateAuthUserProfile,
  removeProviderSecret,
  writeProviderSecret,
  writeEnvironmentProviderSettings,
  writeInstanceSettings,
  writeSecret,
  readGitHubApp,
} from "@konductor/store";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { verifyGitHubToken } from "../github.js";
import { profileApiError, readProfilePatch } from "./user-profile-helpers.js";
import { principalHas } from "../auth/project-policy.js";
import { fetchHostHealth, proxyToHost } from "../host-client.js";
import type { AuthPrincipal } from "@konductor/schema";

/**
 * Offboarding (R6): pause the member's live sessions, revoke their tokens, cancel
 * their pending approvals, and hand their sessions to an administrator: whoever is
 * doing it, or another active one when they are removing themselves or nobody is
 * signed in (authentication off). The last user leaves their sessions unowned.
 * The host does all of it when it runs (it owns live sessions); otherwise only
 * records exist. The guard has already authorized the request.
 */
async function offboard(scopeType: ConfigurationScopeType, scopeId: string, userId: string, principal: AuthPrincipal | null): Promise<unknown> {
  const actor = principal?.user;
  const admin = actor?.role === "admin" && actor.id !== userId
    ? actor
    : (await readConfigurationState(scopeType, scopeId)).users
      .find((user) => user.id !== userId && user.role === "admin" && user.status === "active") ?? null;
  const health = await fetchHostHealth().catch(() => null);
  if (health?.ok) {
    const response = await proxyToHost(`/users/${encodeURIComponent(userId)}/offboard`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ admin_user_id: admin?.id ?? null }),
    });
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) throw new ApiError(String(body?.["error"] ?? "The host could not offboard the member."), { status: response.status, code: "OFFBOARD_FAILED" });
    return body;
  }
  const result = await offboardUserRecords(userId, { user_id: admin?.id ?? null, label: admin ? admin.display_name || admin.email : "Local operator" });
  return {
    paused_sessions: [],
    reassigned_sessions: result.sessions.map((session) => session.id),
    revoked_tokens: result.revoked_tokens,
    cancelled_approvals: result.cancelled_approvals.map((approval) => approval.id),
  };
}

async function resolveScope(rawType: string, scopeId: string): Promise<ConfigurationScopeType> {
  const parsed = ConfigurationScopeTypeSchema.safeParse(rawType);
  if (!parsed.success) {
    throw new ApiError("Configuration scope must be project, project_space, or host.", {
      status: 400,
      code: "CONFIG_SCOPE_INVALID",
    });
  }
  if (parsed.data === "project" && !(await getProject(scopeId))) {
    throw new ApiError(`Project ${scopeId} not found.`, {
      status: 404,
      code: "PROJECT_NOT_FOUND",
    });
  }
  if (parsed.data === "host" && scopeId !== HOST_SCOPE_ID) {
    throw new ApiError(`The host scope id is always "${HOST_SCOPE_ID}".`, {
      status: 400,
      code: "HOST_SCOPE_INVALID",
    });
  }
  if (parsed.data === "project_space" && !/^[a-z0-9][a-z0-9-]*$/.test(scopeId)) {
    throw new ApiError("Project-space id is invalid.", {
      status: 400,
      code: "PROJECT_SPACE_INVALID",
    });
  }
  return parsed.data;
}

/** Authentication and remote access belong to a Project Space, never to one project. */
function requireProjectSpace(scopeType: ConfigurationScopeType, what: string): void {
  if (scopeType === "project") {
    throw new ApiError(`${what} is configured per Project Space, not per project.`, {
      status: 400,
      code: "SCOPE_PROJECT_SPACE_REQUIRED",
      hint: "Open the Project Space configuration from the portfolio page.",
    });
  }
}

function scopedProjectIds(
  scopeType: ConfigurationScopeType,
  scopeId: string,
  rawProjects: string | null,
): string[] {
  if (scopeType === "project") return [scopeId];
  return (rawProjects ?? "").split(",").map((id) => id.trim()).filter(Boolean);
}

/**
 * Validates the permission sets a user form submits. Ids are assigned here when the
 * client omits them, projects must be registered, and no project may sit in two sets.
 */
async function resolvePermissionSets(raw: unknown): Promise<UserPermissionSet[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ApiError("Permission sets must be a list.", { status: 400, code: "PERMISSION_SETS_INVALID" });
  }
  const sets: UserPermissionSet[] = [];
  const details: string[] = [];
  raw.forEach((entry, index) => {
    const candidate = typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : {};
    const parsed = UserPermissionSetSchema.safeParse({ id: randomUUID(), ...candidate });
    if (parsed.success) sets.push(parsed.data);
    else details.push(...parsed.error.errors.map((issue) => `Set ${index + 1} ${issue.path.join(".")}: ${issue.message}`));
  });
  details.push(...validatePermissionSets(sets));
  if (details.length > 0) {
    throw new ApiError("Permission sets are invalid.", { status: 400, code: "PERMISSION_SETS_INVALID", details });
  }
  const projectIds = [...new Set(sets.flatMap((set) => set.project_ids))];
  const missing = (await Promise.all(projectIds.map(async (id) => await getProject(id) ? null : id)))
    .filter((id): id is string => id !== null);
  if (missing.length > 0) {
    throw new ApiError("One or more permission-set projects are not registered.", {
      status: 400,
      code: "PERMISSION_SET_PROJECT_INVALID",
      details: missing,
    });
  }
  return sets;
}

function githubSecretScope(scopeType: ConfigurationScopeType, scopeId: string): string {
  return `integration-${scopeType}-${scopeId}`;
}

export function registerConfigurationRoutes(router: Router): void {
  router.get("/api/config/:scopeType/:scopeId", async ({ params }) => {
    const scopeType = await resolveScope(params["scopeType"]!, params["scopeId"]!);
    return json(await readConfigurationState(scopeType, params["scopeId"]!));
  });

  router.put("/api/config/:scopeType/:scopeId/general", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    const body = await readJsonBody<{ theme?: unknown }>(request);
    const theme = ThemePreferenceSchema.safeParse(body.theme);
    if (!theme.success) {
      throw new ApiError("Theme must be system, light, or dark.", {
        status: 400,
        code: "THEME_INVALID",
      });
    }
    return json(await updateGeneralConfiguration(scopeType, scopeId, theme.data));
  });

  router.put("/api/config/:scopeType/:scopeId/remote", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "Remote access");
    const parsed = RemoteAccessSettingsSchema.safeParse(await readJsonBody<unknown>(request));
    if (!parsed.success) {
      throw new ApiError("Remote port-forwarding settings are invalid.", {
        status: 400,
        code: "REMOTE_SETTINGS_INVALID",
        details: parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      });
    }
    try {
      return json(await updateRemoteConfiguration(scopeType, scopeId, parsed.data));
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), {
        status: 409,
        code: "REMOTE_AUTH_REQUIRED",
      });
    }
  });

  // Ports are a property of the machine, so only the host scope accepts them.
  router.put("/api/config/:scopeType/:scopeId/ports", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    if (scopeType !== "host") {
      throw new ApiError("Port reservations are host-wide; use the host/local scope.", {
        status: 400,
        code: "PORTS_SCOPE_INVALID",
      });
    }
    let ports;
    try {
      ports = validatePortSettings(await readJsonBody<unknown>(request));
    } catch (error) {
      if (error instanceof PortSettingsError) {
        throw new ApiError(error.message, { status: 400, code: "PORT_SETTINGS_INVALID" });
      }
      throw error;
    }
    const clash = (await listPreviews({ live: true })).find((preview) =>
      ports.reserved.some((range) => preview.port >= range.start && preview.port <= range.end));
    if (clash) {
      throw new ApiError(`Port ${clash.port} is in use by a running preview (${clash.branch}).`, {
        status: 409,
        code: "PORT_IN_USE",
        hint: "Stop that preview first, then reserve the port.",
        details: [`Preview: ${clash.id}`],
      });
    }
    return json(await updatePortSettings(scopeType, scopeId, ports));
  });

  // How people reach this machine over SSH, for takeover commands. `ssh: null` clears it.
  router.put("/api/config/:scopeType/:scopeId/ssh", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    if (scopeType !== "host") {
      throw new ApiError("SSH access is host-wide; use the host/local scope.", { status: 400, code: "SSH_SCOPE_INVALID" });
    }
    const body = await readJsonBody<{ ssh?: unknown }>(request);
    const parsed = SshAccessSchema.nullable().safeParse(body.ssh);
    if (!parsed.success) {
      const labels: Record<string, string> = { host: "SSH host", user: "SSH user", port: "SSH port", container: "Container" };
      throw new ApiError("SSH settings are invalid.", {
        status: 400,
        code: "SSH_SETTINGS_INVALID",
        details: parsed.error.errors.map((issue) => `${labels[String(issue.path[0])] ?? "SSH"}: ${issue.message}`),
      });
    }
    writeInstanceSettings({ ssh_access: parsed.data });
    return json(await readConfigurationState(scopeType, scopeId));
  });

  // Which tabs show up in the dashboard is host-wide, same as ports.
  router.put("/api/config/:scopeType/:scopeId/features", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    if (scopeType !== "host") {
      throw new ApiError("Feature toggles are host-wide; use the host/local scope.", {
        status: 400,
        code: "FEATURES_SCOPE_INVALID",
      });
    }
    const parsed = FeatureFlagsSchema.safeParse(await readJsonBody<unknown>(request));
    if (!parsed.success) {
      throw new ApiError("Feature toggles are invalid.", {
        status: 400,
        code: "FEATURES_INVALID",
        details: parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      });
    }
    return json(await updateFeatureFlags(scopeType, scopeId, parsed.data));
  });

  // Environment providers are host-wide. Credential values are written to host secret
  // storage once; settings and responses only ever carry the refs.
  router.put("/api/config/:scopeType/:scopeId/environments", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    if (scopeType !== "host") {
      throw new ApiError("Environment providers are host-wide; use the host/local scope.", {
        status: 400,
        code: "ENVIRONMENTS_SCOPE_INVALID",
      });
    }
    const body = await readJsonBody<{ settings?: unknown; credentials?: Record<string, unknown> }>(request);
    const settings = (body.settings && typeof body.settings === "object" ? body.settings : {}) as Record<string, unknown>;
    const parsed = EnvironmentProviderSettingsSchema.partial().safeParse(settings);
    if (!parsed.success) {
      throw new ApiError("Environment settings are invalid.", {
        status: 400,
        code: "ENVIRONMENTS_INVALID",
        details: parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      });
    }
    // Only keys the client sent; zod defaults must not reset untouched blocks.
    const patch: Record<string, unknown> = {};
    for (const key of Object.keys(settings)) {
      if (key in parsed.data) patch[key] = (settings as Record<string, unknown>)[key];
    }
    const credentials = body.credentials ?? {};
    const slots: Array<[string, string, string, string]> = [
      ["e2b", "e2b-api-key", "e2b", "api_key_secret_ref"],
      ["daytona", "daytona-api-key", "daytona", "api_key_secret_ref"],
      ["modal", "modal-token", "modal", "token_secret_ref"],
      ["managed", "anthropic-api-key", "managed", "api_key_secret_ref"],
    ];
    for (const [field, secretName, block, refKey] of slots) {
      const value = credentials[field];
      if (typeof value !== "string" || !value.trim()) continue;
      const ref = await writeSecret(secretName, value);
      patch[block] = { ...(patch[block] as Record<string, unknown> | undefined), [refKey]: ref };
    }
    if (typeof credentials["git_token"] === "string" && credentials["git_token"].trim()) {
      patch["git_token_secret_ref"] = await writeSecret("git-token", credentials["git_token"]);
    }
    // Secret refs are only set from credentials above, never from client-supplied refs.
    for (const [, , block, refKey] of slots) {
      const value = patch[block] as Record<string, unknown> | undefined;
      if (value && refKey in value && !(typeof credentials[block === "managed" ? "managed" : block] === "string")) {
        delete value[refKey];
      }
    }
    if ("git_token_secret_ref" in settings && typeof credentials["git_token"] !== "string") delete patch["git_token_secret_ref"];
    let saved;
    try {
      saved = writeEnvironmentProviderSettings(patch as Parameters<typeof writeEnvironmentProviderSettings>[0]);
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "ENVIRONMENTS_INVALID" });
    }
    // The instance default follows the provider default so launches agree with the form.
    if (patch["default_kind"]) writeInstanceSettings({ default_environment: saved.default_kind });
    return json(await readConfigurationState(scopeType, scopeId));
  });

  router.put("/api/config/:scopeType/:scopeId/auth", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "Authentication");
    const body = await readJsonBody<{ enabled?: unknown }>(request);
    if (typeof body.enabled !== "boolean") {
      throw new ApiError("Authentication enabled must be a boolean.", {
        status: 400,
        code: "AUTH_SETTINGS_INVALID",
      });
    }
    try {
      return json(await setAuthenticationEnabled(scopeType, scopeId, body.enabled));
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), {
        status: 409,
        code: "AUTH_ADMIN_REQUIRED",
      });
    }
  });

  router.post("/api/config/:scopeType/:scopeId/integrations/github", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    // Stored personal access tokens are retired once the instance has a GitHub App.
    if (await readGitHubApp()) {
      throw new ApiError("This instance uses its GitHub App; connect repositories from the project's GitHub settings.", { status: 409, code: "GITHUB_APP_REQUIRED" });
    }
    const body = await readJsonBody<{ token?: unknown }>(request);
    const { token, account } = await verifyGitHubToken(body.token);
    const connection = {
      login: account.login,
      name: account.name,
      avatar_url: account.avatar_url,
      connected_at: account.connected_at,
    };
    const state = await connectGitHub(scopeType, scopeId, connection);
    try {
      await writeProviderSecret(githubSecretScope(scopeType, scopeId), "github", token);
    } catch (error) {
      await disconnectGitHub(scopeType, scopeId);
      throw new ApiError("GitHub was verified, but Konductor could not store its token.", {
        status: 500,
        code: "GITHUB_SECRET_STORE_FAILED",
      });
    }
    return json(state, 201);
  });

  router.delete("/api/config/:scopeType/:scopeId/integrations/github", async ({ params }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    await removeProviderSecret(githubSecretScope(scopeType, scopeId), "github");
    return json(await disconnectGitHub(scopeType, scopeId));
  });

  router.post("/api/config/:scopeType/:scopeId/auth/users", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "User management");
    const body = await readJsonBody<{
      display_name?: string;
      email?: string;
      password?: string;
      role?: "admin" | "member";
      permission_sets?: unknown;
      profile?: unknown;
    }>(request);
    if (!body.display_name?.trim() || !body.email?.trim() || !body.password) {
      throw new ApiError("Name, email, and password are required.", {
        status: 400,
        code: "AUTH_USER_FIELDS_REQUIRED",
      });
    }
    const permissionSets = await resolvePermissionSets(body.permission_sets);
    try {
      return json(await createAuthUser({
        scope_type: scopeType,
        scope_id: scopeId,
        display_name: body.display_name,
        email: body.email,
        password: body.password,
        ...(body.role ? { role: body.role } : {}),
        permission_sets: permissionSets,
        ...(body.profile !== undefined ? { profile: readProfilePatch({ profile: body.profile }).profile ?? {} } : {}),
      }), 201);
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), {
        status: 400,
        code: "AUTH_USER_INVALID",
      });
    }
  });

  router.put("/api/config/:scopeType/:scopeId/auth/users/:userId/permission-sets", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "User management");
    const body = await readJsonBody<{ permission_sets?: unknown }>(request);
    const permissionSets = await resolvePermissionSets(body.permission_sets ?? []);
    try {
      return json(await updateAuthUserPermissionSets({
        scope_type: scopeType,
        scope_id: scopeId,
        user_id: params["userId"]!,
        permission_sets: permissionSets,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(message, message.includes("not found")
        ? { status: 404, code: "AUTH_USER_NOT_FOUND" }
        : { status: 400, code: "PERMISSION_SETS_INVALID" });
    }
  });

  /** Disable (offboards) or re-enable a member. */
  router.put("/api/config/:scopeType/:scopeId/auth/users/:userId/status", async ({ params, request, principal }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "User management");
    const body = await readJsonBody<{ status?: unknown }>(request);
    if (body.status !== "active" && body.status !== "disabled") {
      throw new ApiError("Status must be active or disabled.", { status: 400, code: "AUTH_USER_STATUS_INVALID" });
    }
    if (body.status === "disabled" && principal?.user.id === params["userId"]) {
      throw new ApiError("You cannot disable yourself.", { status: 400, code: "OFFBOARD_SELF" });
    }
    let result: Awaited<ReturnType<typeof setAuthUserStatus>>;
    try {
      result = await setAuthUserStatus({ scope_type: scopeType, scope_id: scopeId, user_id: params["userId"]!, status: body.status });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(message, message.includes("not found") ? { status: 404, code: "AUTH_USER_NOT_FOUND" } : { status: 400, code: "AUTH_USER_STATUS_INVALID" });
    }
    const offboarding = body.status === "disabled" && result.changed ? await offboard(scopeType, scopeId, params["userId"]!, principal) : null;
    return json({ state: result.state, offboarding });
  });

  /** Remove a user: check it is allowed, offboard, then delete the account and its sign-ins. */
  router.delete("/api/config/:scopeType/:scopeId/auth/users/:userId", async ({ params, principal }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "User management");
    const target = { scope_type: scopeType, scope_id: scopeId, user_id: params["userId"]! };
    try {
      await assertAuthUserRemovable(target);
      const offboarding = await offboard(scopeType, scopeId, target.user_id, principal);
      const result = await deleteAuthUser(target);
      return json({ state: result.state, offboarding });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof AuthUserRemovalError) throw new ApiError(error.message, { status: 409, code: error.code });
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(message, message.includes("not found") ? { status: 404, code: "AUTH_USER_NOT_FOUND" } : { status: 400, code: "AUTH_USER_DELETE_INVALID" });
    }
  });

  /** Administrators edit a member's names and profile details within their space. */
  router.patch("/api/config/:scopeType/:scopeId/auth/users/:userId/profile", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "User management");
    const patch = readProfilePatch(await readJsonBody<unknown>(request));
    try {
      await updateAuthUserProfile(params["userId"]!, patch, { scope_type: scopeType, scope_id: scopeId });
    } catch (error) {
      throw profileApiError(error);
    }
    return json(await readConfigurationState(scopeType, scopeId));
  });

  router.put("/api/config/:scopeType/:scopeId/auth/users/:userId/todo-pins", async ({ params, request }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    requireProjectSpace(scopeType, "User management");
    const body = await readJsonBody<{ pinned_todo_phase_ids?: unknown }>(request);
    if (!Array.isArray(body.pinned_todo_phase_ids) || body.pinned_todo_phase_ids.some((id) => typeof id !== "string")) {
      throw new ApiError("Pinned to-do phases must be a list of phase IDs.", { status: 400, code: "TODO_PINS_INVALID" });
    }
    try {
      return json(await updateAuthUserTodoPins({
        scope_type: scopeType,
        scope_id: scopeId,
        user_id: params["userId"]!,
        pinned_todo_phase_ids: body.pinned_todo_phase_ids,
      }));
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), { status: 404, code: "AUTH_USER_NOT_FOUND" });
    }
  });

  router.get("/api/config/:scopeType/:scopeId/tokens", async ({ params, url }) => {
    const scopeId = params["scopeId"]!;
    const scopeType = await resolveScope(params["scopeType"]!, scopeId);
    const projectIds = scopedProjectIds(scopeType, scopeId, url.searchParams.get("projects"));
    const records = await listAccessTokens();
    return json({
      tokens: projectIds.length === 0
        ? []
        : records.filter((token) => token.grants.some((grant) => projectIds.includes(grant.project_id))),
    });
  });

  router.post("/api/config/:scopeType/:scopeId/tokens", async ({ params, request, principal }) => {
    const scopeId = params["scopeId"]!;
    await resolveScope(params["scopeType"]!, scopeId);
    const body = await readJsonBody<{
      name?: string;
      project_ids?: string[];
      role?: string;
      permissions?: string[];
      expires_at?: string | null;
    }>(request);
    if (!body.name?.trim() || !body.project_ids?.length) {
      throw new ApiError("Token name and at least one valid project are required.", {
        status: 400,
        code: "TOKEN_FIELDS_REQUIRED",
      });
    }
    const role = TokenRoleSchema.safeParse(body.role ?? "contributor");
    const permissions = (body.permissions ?? []).map((permission) => TokenPermissionSchema.safeParse(permission));
    if (!role.success || permissions.some((permission) => !permission.success)) {
      throw new ApiError("Token role or permissions are invalid.", {
        status: 400,
        code: "TOKEN_GRANT_INVALID",
      });
    }
    if (role.data === "custom" && permissions.length === 0) {
      throw new ApiError("A custom token role needs at least one permission.", {
        status: 400,
        code: "TOKEN_PERMISSIONS_REQUIRED",
      });
    }
    if (role.data !== "custom" && permissions.length > 0) {
      throw new ApiError("Explicit permissions require the custom token role.", {
        status: 400,
        code: "TOKEN_ROLE_INVALID",
      });
    }
    const projectIds = [...new Set(body.project_ids)];
    const missing = (await Promise.all(projectIds.map(async (id) => await getProject(id) ? null : id)))
      .filter((id): id is string => id !== null);
    if (missing.length > 0) {
      throw new ApiError("One or more token projects are not registered.", {
        status: 400,
        code: "TOKEN_PROJECT_INVALID",
        details: missing,
      });
    }
    // A member mints only for projects their sets let them manage tokens on, and the
    // token acts for them (R1), so it can never outgrow their own permissions.
    const denied = projectIds.filter((id) => !principalHas(principal, id, "tokens.manage"));
    if (denied.length > 0) {
      throw new ApiError("You can only create tokens for projects where you manage tokens.", {
        status: 403,
        code: "PROJECT_PERMISSION_DENIED",
        details: denied,
      });
    }
    const expiresAt = body.expires_at ?? null;
    if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now())) {
      throw new ApiError("Token expiry must be a future date/time.", {
        status: 400,
        code: "TOKEN_EXPIRY_INVALID",
      });
    }
    const issued = await createAccessToken({
      kind: "external",
      name: body.name.trim(),
      grants: projectIds.map((projectId) => ({
        project_id: projectId,
        role: role.data,
        permissions: permissions.map((permission) => permission.data as TokenPermission),
      })),
      created_by: principal ? `user:${principal.user.id}` : "local-dashboard",
      on_behalf_of_user_id: principal && principal.user.role !== "admin" ? principal.user.id : null,
      expires_at: expiresAt,
    });
    return json(issued, 201);
  });

  router.delete("/api/access-tokens/:tokenId", async ({ params, principal }) => {
    const record = (await listAccessTokens()).find((token) => token.id === params["tokenId"]);
    if (record && principal && principal.user.role !== "admin") {
      const manageable = record.kind !== "internal"
        && record.grants.every((grant) => principalHas(principal, grant.project_id, "tokens.manage"));
      if (!manageable) {
        throw new ApiError("You can only revoke tokens for projects where you manage tokens.", {
          status: 403,
          code: "PROJECT_PERMISSION_DENIED",
        });
      }
    }
    const revoked = await revokeAccessToken(params["tokenId"]!, {
      revoked_by: principal ? `user:${principal.user.id}` : "local-dashboard",
      reason: "Revoked from configuration UI.",
    });
    if (!revoked) {
      throw new ApiError("Access token not found.", {
        status: 404,
        code: "TOKEN_NOT_FOUND",
      });
    }
    return json({ token: revoked });
  });
}
