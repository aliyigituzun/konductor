import { readFileSync } from "node:fs";
import {
  AUTH_SESSION_TTL_MS,
  applyServerSetup,
  createAccessToken,
  createAuthSession,
  findAuthCredential,
  isAuthenticationRequired,
  isLoopbackHost,
  readInstanceSettings,
  readRegistry,
  recordTokenAuditEvent,
  resolveRootSession,
  type ServerSetupInput,
} from "@konductor/store";
import {
  DELEGATED_TOKEN_PERMISSIONS,
  EnvironmentKindSchema,
  FeatureFlagsSchema,
  HOST_SCOPE_ID,
  InstanceTlsSchema,
  type AuthPrincipal,
  type InstanceInfo,
  type TokenRole,
} from "@konductor/schema";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { ROOT_SESSION_COOKIE, readCookie, sessionCookie } from "../auth/cookies.js";

/**
 * The socket peer address, set by the serving adapter (host server, Vite dev
 * middleware) after it strips any client-supplied copy. Requests never carry a
 * trustworthy peer otherwise.
 */
export const PEER_ADDRESS_HEADER = "x-konductor-peer-address";

const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"];

let cachedVersion: string | null = null;
function productVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { version?: string };
    cachedVersion = pkg.version ?? "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}

/**
 * A request reached the host directly over loopback: the peer (when the adapter
 * reports it) is loopback, the Host header names loopback, and no proxy forwarded it.
 * A reverse proxy or SSH tunnel on the same machine still adds forwarding headers or a
 * public Host, so an exposed instance is never treated as local.
 */
export function isLoopbackRequest(request: Request): boolean {
  const peer = request.headers.get(PEER_ADDRESS_HEADER);
  if (peer !== null && !isLoopbackHost(peer)) return false;
  if (FORWARDING_HEADERS.some((name) => request.headers.has(name))) return false;
  const host = request.headers.get("host") ?? new URL(request.url).host;
  const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return isLoopbackHost(hostname);
}

export async function instanceInfo(): Promise<InstanceInfo> {
  const settings = readInstanceSettings();
  const publicUrl = settings.mode === "server" ? settings.public_url : null;
  return {
    mode: settings.mode,
    public_url: publicUrl,
    configured: settings.configured_at !== null,
    authentication_enabled: await isAuthenticationRequired(),
    version: productVersion(),
    mcp_url: publicUrl ? `${publicUrl.replace(/\/+$/, "")}/mcp` : null,
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseSetupBody(body: Record<string, unknown>): ServerSetupInput {
  const input: ServerSetupInput = {};
  if ("public_url" in body) {
    const url = text(body["public_url"]);
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
      } catch {
        throw new ApiError("Public URL must be an http(s) URL.", { status: 400, code: "INSTANCE_URL_INVALID" });
      }
    }
    input.public_url = url ? url.replace(/\/+$/, "") : null;
  }
  if (typeof body["bind_host"] === "string" && body["bind_host"].trim()) input.bind_host = body["bind_host"].trim();
  if ("bind_port" in body) {
    const port = body["bind_port"];
    if (port === null || port === "") input.bind_port = null;
    else if (Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535) input.bind_port = Number(port);
    else throw new ApiError("Port must be between 1 and 65535.", { status: 400, code: "INSTANCE_PORT_INVALID" });
  }
  if ("tls" in body) {
    const tls = InstanceTlsSchema.safeParse(body["tls"]);
    if (!tls.success) throw new ApiError("Unknown TLS mode.", { status: 400, code: "INSTANCE_TLS_INVALID" });
    input.tls = tls.data;
  }
  const admin = body["admin"] as Record<string, unknown> | null | undefined;
  if (admin) {
    const email = text(admin["email"]);
    const displayName = text(admin["display_name"]);
    const password = typeof admin["password"] === "string" ? admin["password"] : "";
    if (!email || !displayName || !password) {
      throw new ApiError("The admin needs a name, email, and password.", { status: 400, code: "INSTANCE_ADMIN_REQUIRED" });
    }
    input.admin = { email, display_name: displayName, password };
  }
  if ("default_environment" in body) {
    const kind = EnvironmentKindSchema.safeParse(body["default_environment"]);
    if (!kind.success) throw new ApiError("Unknown environment.", { status: 400, code: "INSTANCE_ENVIRONMENT_INVALID" });
    input.default_environment = kind.data;
  }
  const credentials = body["credentials"] as Record<string, unknown> | undefined;
  if (credentials && typeof credentials === "object") {
    input.credentials = {
      e2b: text(credentials["e2b"]) || null,
      daytona: text(credentials["daytona"]) || null,
      modal: text(credentials["modal"]) || null,
      anthropic: text(credentials["anthropic"]) || null,
    };
  }
  if (body["features"] !== undefined) {
    const features = FeatureFlagsSchema.safeParse(body["features"]);
    if (!features.success) throw new ApiError("Invalid feature settings.", { status: 400, code: "INSTANCE_FEATURES_INVALID" });
    input.features = features.data;
  }
  return input;
}

/**
 * Who may run setup: a root session or a signed-in admin at any time; before the
 * instance is configured, anyone who reached the host directly over loopback; after,
 * the loopback operator only while authentication is off (the dashboard is open then).
 */
async function setupAllowed(request: Request, principal: AuthPrincipal | null): Promise<boolean> {
  if (resolveRootSession(readCookie(request, ROOT_SESSION_COOKIE))) return true;
  if (principal?.user.role === "admin") return true;
  if (!isLoopbackRequest(request)) return false;
  if (readInstanceSettings().configured_at === null) return true;
  return !(await isAuthenticationRequired());
}

const CLI_TOKEN_ROLE: Record<AuthPrincipal["user"]["role"], TokenRole> = {
  admin: "administrator",
  member: "operator",
};

export function registerInstanceRoutes(router: Router): void {
  router.get("/api/instance", async () => json(await instanceInfo()));

  router.post("/api/instance/setup", async ({ request, principal }) => {
    if (!(await setupAllowed(request, principal))) {
      throw new ApiError("Instance setup is only available from this machine or to an administrator.", {
        status: 403,
        code: "INSTANCE_SETUP_FORBIDDEN",
      });
    }
    const input = parseSetupBody(await readJsonBody<Record<string, unknown>>(request));
    let result;
    try {
      result = await applyServerSetup(input);
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), {
        status: 400,
        code: "INSTANCE_SETUP_FAILED",
      });
    }
    const response = json({ ...result, instance: await instanceInfo() });
    // Sign the browser in as the new admin so the rest of onboarding keeps working
    // once authentication is on.
    if (input.admin && !principal) {
      const credential = await findAuthCredential("host", HOST_SCOPE_ID, input.admin.email);
      if (credential && credential.user.role === "admin") {
        const { cookie_value } = await createAuthSession(credential.user, { user_agent: request.headers.get("user-agent") });
        response.headers.append("Set-Cookie", sessionCookie(request, cookie_value, AUTH_SESSION_TTL_MS / 1000));
      }
    }
    return response;
  });

  /**
   * `konductor connect`: mint a personal external token for the signed-in user,
   * granted on every registered project at the role their account carries. The token
   * is returned once and never stored in plaintext.
   */
  router.post("/api/auth/cli-token", async ({ request, principal }) => {
    if (!principal) throw new ApiError("Sign in to continue.", { status: 401, code: "SESSION_REQUIRED" });
    const body = await readJsonBody<{ name?: unknown; project_ids?: unknown; agent?: unknown }>(request);
    const registry = await readRegistry();
    const requested = Array.isArray(body.project_ids)
      ? body.project_ids.filter((id): id is string => typeof id === "string")
      : null;
    const projects = registry.projects
      .map((project) => project.id)
      .filter((id) => !requested || requested.includes(id));
    if (projects.length === 0) {
      throw new ApiError("No projects to grant access to.", {
        status: 409,
        code: "CLI_TOKEN_NO_PROJECTS",
        hint: "Add a project on the server, then connect again.",
      });
    }
    const role = CLI_TOKEN_ROLE[principal.user.role];
    const name = text(body.name) || `CLI: ${principal.user.email}`;
    // The person's own token acts for them (R1): each call is also bounded by what
    // their account may do on that project right now.
    const issued = await createAccessToken({
      kind: "external",
      name: name.slice(0, 120),
      grants: projects.map((project_id) => ({ project_id, role })),
      created_by: `user:${principal.user.id}`,
      on_behalf_of_user_id: principal.user.id,
    });
    // A separate, narrower token for agents this person runs on their own machine
    // (`konductor mcp config --remote`): contributor rights, never resolution.
    const agent = body.agent === false ? null : await createAccessToken({
      kind: "delegated",
      name: `Agents of ${principal.user.email}`.slice(0, 120),
      grants: projects.map((project_id) => ({ project_id, role: "custom" as const, permissions: [...DELEGATED_TOKEN_PERMISSIONS] })),
      created_by: `user:${principal.user.id}`,
      on_behalf_of_user_id: principal.user.id,
    });
    await recordTokenAuditEvent({
      actor_token_id: null,
      actor_kind: "local_operator",
      actor_label: principal.user.email,
      project_id: null,
      agent_profile_id: null,
      action: "auth.cli_token",
      permission: null,
      outcome: "allowed",
      target: issued.record.id,
      metadata: { user_id: principal.user.id, projects, agent_token_id: agent?.record.id ?? null },
    });
    return json({
      token: issued.token,
      record: issued.record,
      agent_token: agent?.token ?? null,
      agent_record: agent?.record ?? null,
      user: { id: principal.user.id, email: principal.user.email, display_name: principal.user.display_name },
      default_project_id: projects.length === 1 ? projects[0] : null,
    }, 201);
  });
}
