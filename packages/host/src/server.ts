#!/usr/bin/env bun
import { notePollDemand, startGitHubSync } from "@konductor/github";
import { handleGitHubRequest } from "./github-routes.js";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerWebSocket } from "bun";
import { newErrorReference, toErrorEnvelope, type ErrorCode } from "@konductor/schema";
import {
  getPreview,
  getProject,
  getSession,
  hostGlobal,
  importantProjectPaths,
  isAuthenticationRequired,
  listPreviews,
  readGlobalRunSummary,
  readInstanceSettings,
  readRunLog,
  resolveAuthSession,
  writeHostState,
} from "@konductor/store";
import { PEER_ADDRESS_HEADER, SESSION_COOKIE, canSeeSession, createApiRouter, readCookie } from "@konductor/api";
import {
  AGENT_API_PREFIX,
  MCP_HTTP_PATH,
  TokenBucketLimiter,
  agentRateLimitFromEnv,
  createMcpHttpHandler,
  ensureHostLocalKey,
  handleAgentApiRequest,
  setActionControl,
  setSessionControl,
} from "@konductor/mcp";
import { adapterCatalog, defaultTransportDrivers } from "@konductor/agents";
import { createEnvironmentRegistry } from "@konductor/environments";
import { guardNativeRoute, nativeGuardActive, nativeRoute, type NativeTarget } from "./native-guard.js";
import { HostApiError } from "./errors.js";
import { createPreviewManager, type StartPreviewRequest } from "./previews.js";
import { proxyPreviewRequest, type PreviewSocketData, previewSocketHandlers } from "./preview-proxy.js";
import { EnvironmentManager } from "./sessions/environments.js";
import { SessionSupervisor, rememberManagedIds } from "./sessions/supervisor.js";
import { createHostRoutes } from "./sessions/routes.js";
import { createSessionStreams, type SessionSocketData } from "./sessions/stream.js";
import { MemoryConsolidator } from "./memory/consolidation.js";
import { ApprovalService } from "./approvals/service.js";
import { readHeadCommit } from "./approvals/executors.js";
import { createApprovalRoutes } from "./approvals/routes.js";
import { AgentRuntime } from "./agents/runtime.js";
import { createAgentRoutes } from "./agents/routes.js";

type TerminalSocketData = { kind: "terminal"; runId: string };
/** Interactive takeover terminal: keystrokes from a remote `konductor session attach`. */
type AttachSocketData = { kind: "attach"; runId: string };
type SocketData = TerminalSocketData | AttachSocketData | PreviewSocketData | SessionSocketData;

const PORT = parseInt(process.env["KONDUCTOR_HOST_PORT"] ?? "4096", 10);
// Loopback by default. The host spawns processes on behalf of callers; `konductor
// start --bind` only sets another address once authentication is enabled, and then
// the native routes below are token-guarded (native-guard.ts).
const HOSTNAME = process.env["KONDUCTOR_HOST_HOSTNAME"] ?? "127.0.0.1";
const HOST_ID = process.env["KONDUCTOR_HOST_ID"] ?? "local-host";
const HOST_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
let idleShutdownTimer: ReturnType<typeof setTimeout> | null = null;
const sockets = new Map<string, Set<ServerWebSocket<SocketData>>>();
const previewManager = createPreviewManager({ hostPort: PORT, onChange: () => scheduleIdleShutdown() });
const CLI_SCRIPT = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));

// Only a browser page served from loopback may call the host. Anything else gets no
// CORS headers, so the browser blocks it.
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function allowedOrigin(req: Request): string | null {
  const origin = req.headers.get("origin");
  if (!origin) return null;
  return LOOPBACK_ORIGIN.test(origin) ? origin : null;
}

function withCors(req: Request, response: Response): Response {
  const origin = allowedOrigin(req);
  if (!origin) return response;
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Vary", "Origin");
  return response;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(toErrorEnvelope(data, status), null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

/**
 * Host errors use the shared envelope (ApiErrorBodySchema). An unexpected throw is
 * logged in full under a reference and answered with a generic message, so internal
 * paths and stack fragments never reach a remote dashboard.
 */
function jsonError(error: unknown): Response {
  if (error instanceof HostApiError) {
    return json(
      {
        error: error.message,
        code: error.code,
        category: error.category,
        hint: error.hint,
        details: error.details,
        run_id: error.run_id,
      },
      error.status,
    );
  }
  const reference = newErrorReference();
  console.error(`[konductor-host] ${reference} unexpected error`, error);
  return json(
    {
      error: "Something went wrong in the Konductor host.",
      code: "HOST_ERROR" satisfies ErrorCode,
      category: "internal",
      hint: `Search ${hostGlobal().logFile} for ${reference}.`,
      details: [],
      reference,
    },
    500,
  );
}

function emitTerminal(runId: string, payload: unknown): void {
  const peers = sockets.get(runId);
  if (!peers) return;
  const message = JSON.stringify(payload);
  for (const socket of peers) socket.send(message);
}

// ---- sessions: supervisor, environments, memory -----------------------------

const environments = new EnvironmentManager(createEnvironmentRegistry());
// Agent ownership and approvals; a no-op unless this is a signed-in server.
const approvals = new ApprovalService({
  environments,
  headCommit: (session) => readHeadCommit(session, environments),
  startPreview: async (projectId, branch) => {
    const preview = await previewManager.start(projectId, { branch, source: "dashboard" });
    return { id: preview.id, port: preview.port ?? null };
  },
});
const supervisor = new SessionSupervisor({
  policy: approvals,
  drivers: defaultTransportDrivers({
    tmux: { tmuxSession: "konductor" },
    managed: { onProvisioned: (ids) => void rememberManagedIds(ids).catch(() => {}) },
  }),
  environments,
  hostPort: PORT,
  cliScript: CLI_SCRIPT,
  emitTerminal,
  onFleetChange: () => scheduleIdleShutdown(),
  // Persistent agents and task runs keep their tool rules when a session resumes.
  sessionPermissions: (sessionId) => agentRuntime.sessionPermissions(sessionId),
  sessionPermissionMode: (sessionId) => agentRuntime.sessionPermissionMode(sessionId),
});
const consolidator = new MemoryConsolidator(supervisor);
const sessionStreams = createSessionStreams(supervisor);
approvals.attach(supervisor);
const hostRoutes = createHostRoutes({ supervisor, environments, consolidator, json, jsonError });
const approvalRoutes = createApprovalRoutes({ service: approvals, supervisor, json, jsonError });
// Persistent agents: chat bots, task templates and runs, schedules.
const agentRuntime: AgentRuntime = new AgentRuntime({
  supervisor,
  approvals,
  dashboardUrl: () => {
    try {
      const settings = readInstanceSettings();
      if (settings.public_url) return settings.public_url;
    } catch {
      // No instance settings yet: a local host.
    }
    return `http://127.0.0.1:${PORT}`;
  },
});
const agentRoutes = createAgentRoutes({ runtime: agentRuntime, json, jsonError });
setActionControl({
  request: (identity, input) => approvals.requestAction({
    token_id: identity.token_id,
    label: identity.label,
    session_id: identity.session_id ?? null,
    on_behalf_of_user_id: identity.on_behalf_of_user_id ?? null,
    project_id: identity.project_id,
  }, input),
});
setSessionControl({
  async sendMessage(sessionId, text, author) {
    await supervisor.send(sessionId, text, author);
  },
});

/** Keep a manually or automatically started host around briefly between tasks. */
function scheduleIdleShutdown(): void {
  if (idleShutdownTimer) clearTimeout(idleShutdownTimer);
  // Headless, foreground, and server hosts (`konductor start`) stay up regardless.
  if (process.env["KONDUCTOR_HOST_KEEPALIVE"] === "1") {
    idleShutdownTimer = null;
    return;
  }
  // A live preview keeps the host up too: its ready/liveness polling has no other home.
  // So does a listening chat bot: persistent agents must answer when people write.
  if (supervisor.size > 0 || previewManager.liveCount() > 0 || agentRuntime.active) {
    idleShutdownTimer = null;
    return;
  }
  idleShutdownTimer = setTimeout(() => {
    idleShutdownTimer = null;
    if (supervisor.size === 0 && previewManager.liveCount() === 0 && !agentRuntime.active) void shutdownHost();
  }, HOST_IDLE_TIMEOUT_MS);
}

await writeHostState({
  schema_version: "0.2.0",
  host_id: HOST_ID,
  started_at: new Date().toISOString(),
  port: PORT,
  pid: process.pid,
});

/** Streams carry agent output, so they honour the dashboard's session once auth is on. */
async function streamAllowed(req: Request): Promise<Response | null> {
  if (await isAuthenticationRequired() && !(await resolveAuthSession(readCookie(req, SESSION_COOKIE)))) {
    return json({ error: "Sign in to continue.", code: "SESSION_REQUIRED" }, 401);
  }
  return null;
}

function upgrade(req: Request, serverRef: Bun.Server<SocketData>, data: SocketData): Response | undefined {
  if (serverRef.upgrade(req, { data })) return undefined;
  return json({ error: "WebSocket upgrade failed" }, 400);
}

async function handleRequest(req: Request, serverRef: Bun.Server<SocketData>): Promise<Response | undefined> {
  const url = new URL(req.url);

    // Anything under /preview/:id/ is the customer's view of a running dev server.
    const previewProxyMatch = url.pathname.match(/^\/preview\/([^/]+)(\/.*)?$/);
    if (previewProxyMatch) {
      return proxyPreviewRequest(req, serverRef, previewManager, {
        id: previewProxyMatch[1]!,
        rest: previewProxyMatch[2] ?? "/",
        search: url.search,
        method: req.method,
      });
    }

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      });
    }

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      });
    }

    // Read-only terminal mirror of a run.
    const wsMatch = url.pathname.match(/^\/runs\/([^/]+)\/stream$/);
    if (wsMatch) {
      const denied = await streamAllowed(req);
      if (denied) return denied;
      return upgrade(req, serverRef, { kind: "terminal", runId: decodeURIComponent(wsMatch[1]!) });
    }

    // Interactive takeover terminal: the mirror plus keystrokes.
    const attachMatch = url.pathname.match(/^\/runs\/([^/]+)\/attach$/);
    if (attachMatch) {
      const denied = await streamAllowed(req);
      if (denied) return denied;
      if (await isAuthenticationRequired()) {
        const principal = await resolveAuthSession(readCookie(req, SESSION_COOKIE));
        if (!principal?.permissions.includes("runs:manage")) return json({ error: "Not allowed.", code: "FORBIDDEN" }, 403);
      }
      return upgrade(req, serverRef, { kind: "attach", runId: decodeURIComponent(attachMatch[1]!) });
    }

    // Session event stream; the dashboard reaches it at the /api path unchanged.
    const streamMatch = url.pathname.match(/^(\/api)?\/sessions\/([^/]+)\/stream$/);
    if (streamMatch) {
      const denied = await streamAllowed(req);
      if (denied) return denied;
      const sessionId = decodeURIComponent(streamMatch[2]!);
      const session = await getSession(sessionId);
      if (!session) return json({ error: `Session ${sessionId} not found.`, code: "SESSION_NOT_FOUND" }, 404);
      if (streamMatch[1]) {
        const authRequired = await isAuthenticationRequired();
        const principal = authRequired ? await resolveAuthSession(readCookie(req, SESSION_COOKIE)) : null;
        if (authRequired && !principal?.permissions.includes("runs:read")) {
          return json({ error: "Not allowed.", code: "FORBIDDEN" }, 403);
        }
        if (!canSeeSession(session, principal, authRequired)) {
          return json({ error: `Session ${sessionId} not found.`, code: "SESSION_NOT_FOUND" }, 404);
        }
      }
      const after = Math.max(0, Number.parseInt(url.searchParams.get("after") ?? "0", 10) || 0);
      return upgrade(req, serverRef, { kind: "session", sessionId, after });
    }

    if (req.method === "GET" && url.pathname === "/previews") {
      return Promise.resolve()
        .then(() => listPreviews())
        .then((data) => json({ previews: data }))
        .catch(jsonError);
    }

    const projectPreviewsMatch = url.pathname.match(/^\/projects\/([^/]+)\/previews$/);
    if (projectPreviewsMatch) {
      const projectId = decodeURIComponent(projectPreviewsMatch[1]!);
      if (req.method === "GET") {
        return Promise.resolve()
          .then(() => listPreviews({ project_id: projectId }))
          .then((data) => json({ previews: data }))
          .catch(jsonError);
      }
      if (req.method === "POST") {
        return Promise.resolve(req.json() as Promise<StartPreviewRequest>)
          .then((body) => previewManager.start(projectId, body))
          .then((preview) => json(preview, 201))
          .catch(jsonError);
      }
    }

    const projectBranchesMatch = url.pathname.match(/^\/projects\/([^/]+)\/branches$/);
    if (req.method === "GET" && projectBranchesMatch) {
      return Promise.resolve()
        .then(() => previewManager.branches(decodeURIComponent(projectBranchesMatch[1]!)))
        .then((data) => json({ branches: data }))
        .catch(jsonError);
    }

    const previewStopMatch = url.pathname.match(/^\/previews\/([^/]+)\/stop$/);
    if (req.method === "POST" && previewStopMatch) {
      return Promise.resolve(req.text())
        .then((text) => (text ? (JSON.parse(text) as { remove_worktree?: boolean }) : {}))
        .then((body) => previewManager.stop(previewStopMatch[1]!, body.remove_worktree ?? false))
        .then((data) => json(data))
        .catch(jsonError);
    }

    const previewScreenMatch = url.pathname.match(/^\/previews\/([^/]+)\/screen$/);
    if (req.method === "GET" && previewScreenMatch) {
      return Promise.resolve()
        .then(() => previewManager.screen(previewScreenMatch[1]!))
        .then((data) => json(data))
        .catch(jsonError);
    }

    const previewMatch = url.pathname.match(/^\/previews\/([^/]+)$/);
    if (req.method === "GET" && previewMatch) {
      return Promise.resolve()
        .then(() => previewManager.get(previewMatch[1]!))
        .then((data) => json(data))
        .catch(jsonError);
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const live = supervisor.liveRuns();
      return json({
        ok: true,
        host_id: HOST_ID,
        pid: process.pid,
        port: PORT,
        running_runs: live.map((run) => run.runId),
        running_sessions: live.map((run) => run.sessionId),
        running_previews: previewManager.liveCount(),
        tmux_session: live.find((run) => run.tmux)?.tmux?.handle.session_name ?? null,
      });
    }

    const infoMatch = url.pathname.match(/^\/projects\/([^/]+)\/info$/);
    if (req.method === "GET" && infoMatch) {
      return Promise.resolve()
        .then(async () => {
          const projectId = infoMatch[1]!;
          const entry = await getProject(projectId);
          if (!entry) {
            throw new HostApiError("Project not found.", {
              status: 404,
              code: "PROJECT_NOT_FOUND",
            });
          }
          return json(importantProjectPaths(entry.repo_path));
        })
        .catch((error) => jsonError(error));
    }

    if (req.method === "GET" && url.pathname === "/adapters") {
      return Promise.resolve()
        .then(() => adapterCatalog(url.searchParams.get("repo") ?? undefined))
        .then((data) => json(data))
        .catch(jsonError);
    }

    const agentRouted = await agentRoutes.handle(req, url);
    if (agentRouted) return agentRouted;
    const approvalRouted = await approvalRoutes.handle(req, url);
    if (approvalRouted) return approvalRouted;
    const routed = await hostRoutes.handle(req, url);
    if (routed) return routed;

    // The dashboard's own API, shared verbatim with the Vite dev server.
    if (url.pathname.startsWith("/api/")) {
      // The local GitHub poller runs only while someone has the dashboard open.
      notePollDemand();
      return apiRouter.handle(req).then((response) => response ?? json({ error: "Not found" }, 404));
    }

    if (req.method === "GET") {
      return serveDashboard(url.pathname).then(
        (response) => response ?? json({ error: "Not found" }, 404),
      );
    }

    return json({ error: "Not found" }, 404);
}

/**
 * The dashboard's API and static build, served by the host itself.
 *
 * This is what lets Konductor be installed rather than cloned: with the API and the
 * built assets both served here, the dashboard no longer needs a Vite dev server at
 * runtime.
 */
const apiRouter = createApiRouter();

/** Where the built dashboard lives. Overridable so a packaged build can relocate it. */
const DASHBOARD_DIR =
  process.env["KONDUCTOR_DASHBOARD_DIR"] ?? join(import.meta.dir, "../../../apps/web/dist");

async function serveDashboard(pathname: string): Promise<Response | null> {
  if (!existsSync(DASHBOARD_DIR)) return null;

  // Resolve inside the build directory only; a request path must never escape it.
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = resolve(DASHBOARD_DIR, relative);
  const root = resolve(DASHBOARD_DIR);
  if (target !== root && !target.startsWith(root + sep)) return null;

  const file = Bun.file(target);
  if (await file.exists()) return new Response(file);

  // Unknown paths fall back to index.html so client-side routes deep-link.
  const index = Bun.file(join(root, "index.html"));
  return (await index.exists()) ? new Response(index) : null;
}

// ---- remote access: agent API, Streamable HTTP MCP, native-route guard -------
//
// Kept together and ahead of `handleRequest` so the launch path stays untouched.
// `/agent/v1/*` and `/mcp` authenticate bearer tokens themselves; the native CLI
// routes are guarded only on a server-mode or non-loopback host (see
// guard-policy.ts), so a local loopback host behaves exactly as before.

const agentLimiter = new TokenBucketLimiter(agentRateLimitFromEnv());
const mcpHttp = createMcpHttpHandler({ limiter: agentLimiter });

async function nativeTargetProject(target: NativeTarget): Promise<string | null> {
  switch (target.kind) {
    case "project":
      return target.id;
    case "run":
      return (await readGlobalRunSummary(target.id))?.project_id ?? null;
    case "agent":
      return supervisor.liveBySlug(target.id)?.projectId ?? null;
    case "session":
      return (await getSession(target.id))?.project_id ?? null;
    case "environment": {
      const { getEnvironment } = await import("@konductor/store");
      return (await getEnvironment(target.id))?.project_id ?? null;
    }
    case "preview":
      return (await getPreview(target.id).catch(() => null))?.project_id ?? null;
    case "global":
      return null;
  }
}

/** The real socket peer, for loopback-only routes; a client-supplied copy is dropped. */
function stampPeerAddress(req: Request, serverRef: Bun.Server<SocketData>): void {
  req.headers.delete(PEER_ADDRESS_HEADER);
  const peer = serverRef.requestIP(req)?.address;
  if (peer) req.headers.set(PEER_ADDRESS_HEADER, peer);
}

/** A response for the remote-access surfaces, or null to continue to `handleRequest`. */
async function remoteAccess(req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname === MCP_HTTP_PATH) return mcpHttp.handle(req);
  if (url.pathname.startsWith("/github/")) {
    const github = await handleGitHubRequest(req);
    if (github) return github;
  }
  if (url.pathname === AGENT_API_PREFIX || url.pathname.startsWith(`${AGENT_API_PREFIX}/`)) {
    return handleAgentApiRequest(req, { limiter: agentLimiter });
  }
  if (req.method === "OPTIONS") return null;
  const route = nativeRoute(req.method, url.pathname);
  if (!route || !(await nativeGuardActive(HOSTNAME))) return null;
  const decision = await guardNativeRoute(req, route, nativeTargetProject);
  return decision.allowed ? null : decision.response;
}

// GitHub: one resync at startup; local instances (no App) then poll while the dashboard is open.
void startGitHubSync().catch(() => undefined);

await ensureHostLocalKey().catch((error) => {
  process.stderr.write(`[konductor host] could not create the host-local key: ${error instanceof Error ? error.message : String(error)}\n`);
});

const server = Bun.serve<SocketData>({
  port: PORT,
  hostname: HOSTNAME,
  async fetch(req, serverRef) {
    stampPeerAddress(req, serverRef);
    const remote = await remoteAccess(req);
    if (remote) return withCors(req, remote);
    const response = await handleRequest(req, serverRef);
    // undefined means the request was consumed by a WebSocket upgrade.
    if (!response) return undefined;
    return withCors(req, response);
  },
  websocket: {
    async open(socket) {
      const data = socket.data;
      if (data.kind === "preview") {
        previewSocketHandlers.open(socket as ServerWebSocket<PreviewSocketData>);
        return;
      }
      if (data.kind === "session") {
        await sessionStreams.open(socket as ServerWebSocket<SessionSocketData>);
        return;
      }
      const runId = data.runId;
      const peers = sockets.get(runId) ?? new Set<ServerWebSocket<SocketData>>();
      peers.add(socket);
      sockets.set(runId, peers);
      const run = await readGlobalRunSummary(runId);
      const log = await readRunLog(runId);
      // A pane agent's output lives on its screen, not in the log, so a fresh
      // subscriber gets the current screen alongside the lifecycle log.
      const screen = await supervisor.screen(runId).catch(() => null);
      socket.send(JSON.stringify({ type: "snapshot", run, log, screen }));
    },
    message(socket, message) {
      const data = socket.data;
      if (data.kind === "preview") {
        previewSocketHandlers.message(socket as ServerWebSocket<PreviewSocketData>, message);
        return;
      }
      // Only the takeover terminal carries keystrokes; the mirror and the event stream are read-only.
      if (data.kind === "attach") {
        const bytes = typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
        void supervisor.sendRawKeys(data.runId, bytes).catch(() => {});
      }
    },
    close(socket, code, reason) {
      const data = socket.data;
      if (data.kind === "preview") {
        previewSocketHandlers.close(socket as ServerWebSocket<PreviewSocketData>, code, reason);
        return;
      }
      if (data.kind === "session") {
        sessionStreams.close(socket as ServerWebSocket<SessionSocketData>);
        return;
      }
      const peers = sockets.get(data.runId);
      if (!peers) return;
      peers.delete(socket);
      if (peers.size === 0) sockets.delete(data.runId);
    },
  },
});

async function shutdownHost(): Promise<void> {
  consolidator.stop();
  await agentRuntime.stop().catch(() => {});
  approvals.stop();
  await supervisor.shutdown().catch(() => {});
  await mcpHttp.closeAll().catch(() => {});
  server.stop(true);
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdownHost();
});

process.on("SIGINT", () => {
  void shutdownHost();
});

await supervisor.adopt();
await previewManager.adopt();
consolidator.start();
await approvals.start();
await agentRuntime.start().catch((error) => {
  process.stderr.write(`[konductor host] persistent agents did not start: ${error instanceof Error ? error.message : String(error)}\n`);
});
scheduleIdleShutdown();
process.stderr.write(`[konductor host] listening on ${HOSTNAME}:${PORT}\n`);
