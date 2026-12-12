import {
  MemorySearchSchema,
  MemoryWriteSchema,
  newErrorReference,
  toErrorEnvelope,
  type TokenPermission,
} from "@konductor/schema";
import {
  AccessTokenAuthenticationError,
  authenticateAccessToken,
  getProject,
  readRegistry,
} from "@konductor/store";
import { LocalBackend } from "./backend-local.js";
import { bearerToken } from "./run-context.js";
import type { RateLimiter } from "./rate-limit.js";
import { CONSOLIDATION_PROFILE_ID, findTool, toolAuthorization, toolModuleOff } from "./tools/index.js";
import { ToolError, type CallContext, type ToolAuthorization } from "./types.js";
import { DESTRUCTIVE_TOOLS, approvalStatus, approvalView, gateToolCall, parseActionRequest, requestAction } from "./approvals.js";

/**
 * The host's token-authenticated agent API.
 *
 * `RemoteBackend` calls it; the host's `/mcp` endpoint shares its backend. It lives
 * in its own namespace so it never inherits the dashboard's cookie-session guard and
 * the dashboard never inherits token semantics. Every route re-authenticates the
 * bearer for the project and capability, applies the asset policy and the per-token
 * rate limit, and audits through `LocalBackend.authorize`. Nothing about the run
 * context is read from the request: it comes from the token.
 */
export const AGENT_API_PREFIX = "/agent/v1";

/** Ordinary JSON bodies. */
export const AGENT_API_BODY_LIMIT = 1024 * 1024;
/** Asset uploads carry base64 bytes: the store's 25 MB cap, encoded, plus slack. */
export const AGENT_API_UPLOAD_BODY_LIMIT = Math.ceil((25 * 1024 * 1024 * 4) / 3) + 64 * 1024;

// The JSON route bodies are untyped until a backend method validates them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

export type AgentRoute = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path below `/agent/v1/projects/:id`, with `:name` parameters. */
  path: string;
  /** The tool whose permission, asset policy, and audit action this route shares. */
  tool: string | ToolAuthorization;
  upload?: boolean;
  status?: number;
  /** The tool-shaped arguments of this request, for deferring a destructive call. */
  toolArgs?: (params: Record<string, string>, body: Body) => Record<string, unknown>;
  handler: (backend: LocalBackend, ctx: CallContext, params: Record<string, string>, body: Body, url: URL) => Promise<unknown>;
};

function memory(backend: LocalBackend) {
  if (!backend.memory) throw new ToolError({ error: "Project memory is not available on this host yet." }, { status: 501 });
  return backend.memory;
}

/**
 * What the host's session supervisor lends the agent API. The host installs it at
 * startup; without it the message route answers 501.
 */
export type SessionControl = {
  sendMessage(sessionId: string, text: string, author: string | null): Promise<void>;
};

let sessionControl: SessionControl | null = null;

export function setSessionControl(control: SessionControl | null): void {
  sessionControl = control;
}

const SESSION_MESSAGE: ToolAuthorization = { name: "session_message", permission: "runs.message", assets: false, local: false };

/** `/agent/v1/projects/:id/sessions…`: list, get, events (read-only), and message. */
export function sessionRoutes(): AgentRoute[] {
  const sessions = (backend: LocalBackend) => backend.sessions;
  return [
    {
      method: "GET", path: "/sessions", tool: "session_list",
      handler: (b, ctx, _p, _body, url) => {
        const status = (url.searchParams.get("status") ?? "").split(",").filter(Boolean) as never[];
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        return sessions(b).list({ ...(status.length ? { status } : {}), limit: Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 50 }, ctx)
          .then((list) => ({ sessions: list }));
      },
    },
    {
      method: "GET", path: "/sessions/:sessionId", tool: "session_list",
      handler: async (b, ctx, p) => {
        const found = (await sessions(b).list({ limit: 10_000 }, ctx)).find((session) => session.id === p["sessionId"]);
        if (!found) throw new ToolError({ error: `Session ${p["sessionId"]} not found` }, { status: 404 });
        return { session: found };
      },
    },
    {
      method: "GET", path: "/sessions/:sessionId/events", tool: "session_events",
      handler: (b, ctx, p, _body, url) => {
        const after = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const types = (url.searchParams.get("types") ?? "").split(",").filter(Boolean);
        return sessions(b).events(p["sessionId"]!, {
          after: Number.isFinite(after) ? after : 0,
          limit: Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 500) : 100,
          ...(types.length ? { types } : {}),
        }, ctx).then((events) => ({ events }));
      },
    },
    {
      method: "POST", path: "/sessions/:sessionId/messages", tool: SESSION_MESSAGE,
      handler: async (b, ctx, p, body) => {
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (!text) throw new ToolError({ error: "text is required" });
        // Visibility applies to writers as well: the session must be listable to this caller.
        const found = (await sessions(b).list({ limit: 10_000 }, ctx)).some((session) => session.id === p["sessionId"]);
        if (!found) throw new ToolError({ error: `Session ${p["sessionId"]} not found` }, { status: 404 });
        if (!sessionControl) throw new ToolError({ error: "This host cannot deliver session messages." }, { status: 501 });
        await sessionControl.sendMessage(p["sessionId"]!, text, ctx.identity.label);
        return { success: true };
      },
    },
  ];
}

const GET_CONFIG: ToolAuthorization = { name: "get_config", permission: "project.read", assets: false, local: false };

export const AGENT_ROUTES: AgentRoute[] = [
  { method: "GET", path: "/config", tool: GET_CONFIG, handler: (b, ctx) => b.getConfig(ctx).then((config) => ({ config })) },
  { method: "GET", path: "/context", tool: "get_project_context", handler: (b, ctx) => b.getProjectContext(ctx) },
  { method: "GET", path: "/status", tool: "get_current_status", handler: (b, ctx) => b.getStatus(ctx).then((current) => ({ current })) },
  { method: "PUT", path: "/status", tool: "write_status", handler: (b, ctx, _p, body) => b.writeStatus(body, ctx) },
  { method: "POST", path: "/updates", tool: "write_update", status: 201, handler: (b, ctx, _p, body) => b.writeUpdate(body ?? {}, ctx) },
  { method: "POST", path: "/todos", tool: "create_todo", status: 201, handler: (b, ctx, _p, body) => b.createTodo(body ?? {}, ctx).then((todo) => ({ todo })) },
  { method: "PATCH", path: "/todos/:todoId", tool: "update_todo", handler: (b, ctx, p, body) => b.updateTodo(p["todoId"]!, body ?? {}, ctx).then((todo) => ({ todo })) },
  {
    method: "GET", path: "/decisions", tool: "list_decisions",
    handler: (b, ctx, _p, _body, url) => b.listDecisions({
      ...(url.searchParams.get("status") === "open" || url.searchParams.get("status") === "resolved"
        ? { status: url.searchParams.get("status") as "open" | "resolved" } : {}),
      ...(url.searchParams.get("feature_item_id") ? { feature_item_id: url.searchParams.get("feature_item_id")! } : {}),
    }).then((decisions) => ({ decisions })),
  },
  { method: "POST", path: "/decisions", tool: "create_decision", status: 201, handler: (b, ctx, _p, body) => b.createDecision(body ?? {}, ctx).then((decision) => ({ decision })) },
  { method: "POST", path: "/decisions/:decisionId/resolve", tool: "resolve_decision", toolArgs: (p, body) => ({ ...(body ?? {}), id: p["decisionId"] }), handler: (b, ctx, p, body) => b.resolveDecision(p["decisionId"]!, body ?? {}, ctx).then((decision) => ({ decision })) },
  { method: "GET", path: "/assets", tool: "get_asset_context", handler: (b, ctx) => b.assets.context(ctx) },
  { method: "POST", path: "/assets/requests", tool: "request_asset", status: 201, handler: (b, ctx, _p, body) => b.assets.request(body ?? {}, ctx) },
  { method: "POST", path: "/assets", tool: "create_asset", upload: true, status: 201, handler: (b, ctx, _p, body) => b.assets.create(body ?? {}, ctx) },
  { method: "PUT", path: "/assets/metadata", tool: "update_asset_metadata", handler: (b, ctx, _p, body) => b.assets.updateMetadata(body ?? {}, ctx) },
  { method: "POST", path: "/assets/:assetId/variations", tool: "add_asset_variation", upload: true, status: 201, handler: (b, ctx, p, body) => b.assets.addVariation(p["assetId"]!, body ?? {}, ctx) },
  {
    method: "PUT", path: "/assets/:assetId/variations/:variationId/used", tool: "set_asset_variation_used",
    handler: (b, ctx, p, body) => {
      if (typeof body?.used !== "boolean") throw new ToolError({ error: "asset_id, variation_id, and used are required" });
      return b.assets.setVariationUsed(p["assetId"]!, p["variationId"]!, body.used, ctx);
    },
  },
  { method: "DELETE", path: "/assets/:assetId/variations/:variationId", tool: "delete_asset_variation", toolArgs: (p) => ({ asset_id: p["assetId"], variation_id: p["variationId"] }), handler: (b, ctx, p) => b.assets.deleteVariation(p["assetId"]!, p["variationId"]!, ctx).then(() => ({ success: true, deleted: p["variationId"] })) },
  { method: "DELETE", path: "/assets/:assetId", tool: "delete_asset", toolArgs: (p) => ({ asset_id: p["assetId"] }), handler: (b, ctx, p) => b.assets.delete(p["assetId"]!, ctx).then(() => ({ success: true, deleted: p["assetId"] })) },
  // Project memory.
  {
    method: "GET", path: "/usage/report", tool: "usage_report",
    handler: (b, ctx, _p, _body, url) => {
      const period = url.searchParams.get("period");
      if (period !== null && !/^\d{4}-\d{2}$/.test(period)) throw new ToolError({ error: "period must look like 2026-12.", code: "REQUEST_INVALID" }, { status: 400 });
      return b.usageReport(period, ctx);
    },
  },
  { method: "POST", path: "/memory/search", tool: "memory_search", handler: (b, ctx, _p, body) => memory(b).search(MemorySearchSchema.parse(body ?? {}), ctx).then((entries) => ({ entries })) },
  { method: "POST", path: "/memory", tool: "memory_write", status: 201, handler: (b, ctx, _p, body) => memory(b).write(MemoryWriteSchema.parse(body ?? {}), ctx).then((entry) => ({ entry })) },
  { method: "GET", path: "/memory/:entryId", tool: "memory_get", handler: (b, ctx, p) => memory(b).get(p["entryId"]!, ctx).then((entry) => ({ entry })) },
  {
    method: "POST", path: "/memory/digest", tool: "memory_write_digest", status: 201,
    handler: async (b, ctx, _p, body) => {
      if (ctx.identity.kind !== "internal" || ctx.identity.agent_profile_id !== CONSOLIDATION_PROFILE_ID) {
        throw new ToolError({ error: "Only the memory consolidation session may write the digest." }, { status: 403 });
      }
      const text = typeof body?.body === "string" ? body.body.trim() : "";
      if (!text) throw new ToolError({ error: "body is required" });
      const ids = Array.isArray(body?.entry_ids) ? body.entry_ids.filter((id: unknown) => typeof id === "string") : [];
      return { digest: await memory(b).writeDigest!(text, ids, ctx) };
    },
  },
  { method: "POST", path: "/memory/:entryId/forget", tool: "memory_forget", toolArgs: (p, body) => ({ id: p["entryId"], ...(typeof body?.reason === "string" ? { reason: body.reason } : {}) }), handler: (b, ctx, p, body) => memory(b).forget(p["entryId"]!, typeof body?.reason === "string" ? body.reason : null, ctx).then(() => ({ success: true })) },
  ...sessionRoutes(),
  // Boundary actions: ask, and read back. Never resolve.
  {
    method: "POST", path: "/actions", tool: "request_action", status: 201,
    handler: async (b, ctx, _p, body) => ({ approval: approvalView(await requestAction(b.token, ctx.identity, parseActionRequest(body))) }),
  },
  {
    method: "GET", path: "/actions/:approvalId", tool: "approval_status",
    handler: async (_b, ctx, p) => ({ approval: approvalView(await approvalStatus(p["approvalId"]!, ctx)) }),
  },
];

type CompiledRoute = AgentRoute & { pattern: RegExp; keys: string[] };

function compile(route: AgentRoute): CompiledRoute {
  const keys: string[] = [];
  const source = route.path.replace(/:([A-Za-z]+)/g, (_match, key: string) => {
    keys.push(key);
    return "([^/]+)";
  });
  return { ...route, pattern: new RegExp(`^${source}$`), keys };
}

const COMPILED = AGENT_ROUTES.map(compile);

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(toErrorEnvelope(data, status) ?? null), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function authorizationFor(tool: string | ToolAuthorization): ToolAuthorization {
  if (typeof tool !== "string") return tool;
  const definition = findTool(tool);
  if (!definition) throw new Error(`Agent route references unknown tool ${tool}.`);
  return toolAuthorization(definition);
}

export function authenticationResponse(error: unknown): Response {
  if (error instanceof AccessTokenAuthenticationError) {
    const status = error.reason === "permission_denied" || error.reason === "wrong_project" ? 403 : 401;
    return json({ error: error.message, code: error.reason }, status, status === 401 ? { "WWW-Authenticate": "Bearer" } : {});
  }
  return json({ error: error instanceof Error ? error.message : String(error), code: "AUTHENTICATION_FAILED" }, 401);
}

/** Projects this token holds a live grant for, by trying each registered project. */
export async function grantedProjects(token: string): Promise<string[]> {
  const registry = await readRegistry();
  const granted: string[] = [];
  for (const project of registry.projects) {
    try {
      await authenticateAccessToken(token, project.id, undefined, { record_use: false });
      granted.push(project.id);
    } catch {
      // Not granted, revoked, or expired: not listed.
    }
  }
  return granted;
}

/**
 * The project a token addresses: the requested one, or the only one it can see.
 * Throws a `ToolError` that explains which flag is missing.
 */
export async function resolveTokenProject(token: string, requested: string | null): Promise<string> {
  if (requested) return requested;
  const projects = await grantedProjects(token);
  if (projects.length === 1) return projects[0]!;
  if (projects.length === 0) {
    throw new ToolError({ error: "This access token does not grant any project on this host.", code: "NO_PROJECT" }, { status: 403 });
  }
  throw new ToolError({
    error: "This access token can see several projects; name one with --project <id>.",
    code: "PROJECT_REQUIRED",
    projects,
  });
}

async function readBody(request: Request, limit: number): Promise<Body> {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "DELETE") return undefined;
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > limit) {
    throw new ToolError({ error: `Request body exceeds ${limit} bytes.`, code: "BODY_TOO_LARGE" }, { status: 413 });
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > limit) {
    throw new ToolError({ error: `Request body exceeds ${limit} bytes.`, code: "BODY_TOO_LARGE" }, { status: 413 });
  }
  if (bytes.byteLength === 0) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ToolError({ error: "Request body is not valid JSON.", code: "INVALID_JSON" });
  }
}

export type AgentApiOptions = {
  limiter?: RateLimiter;
};

/** Open a host-side backend for a bearer token and project (authentication audited). */
export async function openHostBackend(
  token: string,
  projectId: string,
  options: AgentApiOptions & { transport: "agent_api" | "mcp_http" },
): Promise<LocalBackend> {
  const backend = await LocalBackend.open({
    cwd: "",
    projectId,
    token,
    ...(options.limiter ? { limiter: options.limiter } : {}),
    auditMetadata: { transport: options.transport },
  });
  // Authenticate before looking the project up, so an unauthenticated caller cannot
  // probe which project ids exist.
  const entry = await getProject(projectId);
  if (!entry) throw new ToolError({ error: `Project ${projectId} is not registered on this host.`, code: "PROJECT_NOT_FOUND" }, { status: 404 });
  return backend.withCwd(entry.repo_path);
}

/** Handle one request under `/agent/v1`. */
export async function handleAgentApiRequest(request: Request, options: AgentApiOptions = {}): Promise<Response> {
  const url = new URL(request.url);
  const token = bearerToken(request);
  if (!token) {
    return json({ error: "An access token is required (Authorization: Bearer <token>).", code: "TOKEN_REQUIRED" }, 401, {
      "WWW-Authenticate": "Bearer",
    });
  }
  const rest = url.pathname.slice(AGENT_API_PREFIX.length);
  try {
    // Who am I, and which projects can I see.
    if (request.method === "GET" && rest === "/session") {
      const projectId = await resolveTokenProject(token, url.searchParams.get("project"));
      return await sessionResponse(token, projectId, url, options);
    }
    const match = rest.match(/^\/projects\/([^/]+)(\/.*)$/);
    if (!match) return json({ error: "Not found", code: "NOT_FOUND" }, 404);
    const projectId = decodeURIComponent(match[1]!);
    const subpath = match[2]!;
    if (request.method === "GET" && subpath === "/session") {
      return await sessionResponse(token, projectId, url, options);
    }
    const route = COMPILED.find((entry) => entry.method === request.method && entry.pattern.test(subpath));
    if (!route) {
      const known = COMPILED.some((entry) => entry.pattern.test(subpath));
      return json({ error: known ? "Method not allowed" : "Not found", code: known ? "METHOD_NOT_ALLOWED" : "NOT_FOUND" }, known ? 405 : 404);
    }
    const body = await readBody(request, route.upload ? AGENT_API_UPLOAD_BODY_LIMIT : AGENT_API_BODY_LIMIT);
    const values = subpath.match(route.pattern)!.slice(1).map((value) => decodeURIComponent(value));
    const params = Object.fromEntries(route.keys.map((key, index) => [key, values[index]!]));
    const backend = await openHostBackend(token, projectId, { ...options, transport: "agent_api" });
    const authorization = authorizationFor(route.tool);
    const ctx = await backend.authorize(authorization);
    const definition = findTool(authorization.name);
    if (definition && toolModuleOff(definition, await backend.getConfig(ctx))) {
      return json({ error: `The ${definition.module} module is switched off in this project.`, code: "MODULE_DISABLED" }, 404);
    }
    if (DESTRUCTIVE_TOOLS.has(authorization.name)) {
      await gateToolCall(authorization.name, route.toolArgs?.(params, body) ?? {}, ctx, backend.cwd);
    }
    const result = await route.handler(backend, ctx, params, body, url);
    return json(result, route.status ?? 200);
  } catch (error) {
    return errorResponse(error);
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof AccessTokenAuthenticationError) return authenticationResponse(error);
  if (error instanceof ToolError) {
    const retry = error.status === 429 ? /retry in (\d+)s/.exec(error.message)?.[1] : undefined;
    return json({ ...error.body, ...(error.compact ? { compact: true } : {}) }, error.status, retry ? { "Retry-After": retry } : {});
  }
  if (error instanceof Error && error.name === "ZodError") {
    const issues = (error as Error & { errors?: Array<{ path?: PropertyKey[]; message?: string }> }).errors ?? [];
    return json({
      error: "Request body is invalid.",
      code: "REQUEST_INVALID",
      category: "invalid",
      details: issues.map((issue) => `${(issue.path ?? []).map(String).join(".") || "body"}: ${issue.message ?? "invalid"}`),
    }, 400);
  }
  // A fault, not an answer: log it under a reference and keep internals out of the response.
  const reference = newErrorReference();
  console.error(`[konductor-agent-api] ${reference} unexpected error`, error);
  return json({ error: "Something went wrong in the agent API.", code: "AGENT_API_ERROR", category: "internal", reference }, 500);
}

async function sessionResponse(token: string, projectId: string, url: URL, options: AgentApiOptions): Promise<Response> {
  const backend = await openHostBackend(token, projectId, { ...options, transport: "agent_api" });
  // A tool that answers without a data call (get_run_context, get_status_schema) is
  // authorized here, so a remote client still gets a per-call check and audit.
  const toolName = url.searchParams.get("tool");
  const tool = toolName ? findTool(toolName) : undefined;
  if (toolName && (!tool || !tool.local)) {
    throw new ToolError({ error: `Tool ${toolName} is not authorized through the session endpoint.`, code: "INVALID_TOOL" });
  }
  const ctx = tool ? await backend.authorize(toolAuthorization(tool)) : await backend.authorize(SESSION_AUTH);
  const projects = await grantedProjects(token);
  return json({
    project_id: projectId,
    projects,
    identity: {
      token_id: ctx.identity.token_id,
      kind: ctx.identity.kind,
      label: ctx.identity.label,
      agent_profile_id: ctx.identity.agent_profile_id,
      project_id: ctx.identity.project_id,
      permissions: ctx.identity.permissions,
    },
    run_context: ctx.run,
  });
}

const SESSION_AUTH: ToolAuthorization = {
  name: "session",
  permission: "project.read" satisfies TokenPermission,
  assets: false,
  local: false,
};
