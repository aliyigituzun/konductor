import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { authenticateAccessToken } from "@konductor/store";
import {
  AGENT_API_BODY_LIMIT,
  AGENT_API_UPLOAD_BODY_LIMIT,
  errorResponse,
  openHostBackend,
  resolveTokenProject,
} from "./agent-api.js";
import { bearerToken } from "./run-context.js";
import type { RateLimiter } from "./rate-limit.js";
import { createMcpServer } from "./server.js";

export const MCP_HTTP_PATH = "/mcp";
/** Sessions with no traffic for this long are closed; the client re-initializes. */
const SESSION_IDLE_MS = 60 * 60 * 1000;

type McpHttpSession = {
  id: string;
  tokenId: string;
  tokenHash: Buffer;
  projectId: string;
  transport: WebStandardStreamableHTTPServerTransport;
  server: Server;
  lastSeen: number;
};

function hash(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function rpcError(status: number, message: string, code = -32000): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}) },
  });
}

export type McpHttpHandler = {
  handle(request: Request): Promise<Response>;
  /** Close every session (host shutdown). */
  closeAll(): Promise<void>;
  /** Number of live sessions, for health output and tests. */
  size(): number;
};

/**
 * Streamable HTTP MCP on the host, backed by `LocalBackend`.
 *
 * One session per token: initializing again closes the token's previous session.
 * Every request must carry the bearer the session was opened with, and that token
 * is re-authenticated each time; once it is revoked or expired, the session is
 * closed. Each tool call is then authorized again by `LocalBackend.authorize`.
 */
export function createMcpHttpHandler(options: { limiter?: RateLimiter } = {}): McpHttpHandler {
  const sessions = new Map<string, McpHttpSession>();
  const byToken = new Map<string, string>();

  async function close(session: McpHttpSession): Promise<void> {
    sessions.delete(session.id);
    if (byToken.get(session.tokenId) === session.id) byToken.delete(session.tokenId);
    await session.transport.close().catch(() => {});
    await session.server.close().catch(() => {});
  }

  const sweeper = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const session of sessions.values()) if (session.lastSeen < cutoff) void close(session);
  }, 60_000);
  sweeper.unref?.();

  async function existing(request: Request, token: string, sessionId: string): Promise<Response> {
    const session = sessions.get(sessionId);
    if (!session) return rpcError(404, "Session not found.", -32001);
    const presented = hash(token);
    if (presented.length !== session.tokenHash.length || !timingSafeEqual(presented, session.tokenHash)) {
      return rpcError(403, "This session belongs to a different access token.");
    }
    try {
      await authenticateAccessToken(token, session.projectId, undefined, { record_use: false });
    } catch (error) {
      await close(session);
      return rpcError(401, error instanceof Error ? error.message : "Access token is no longer valid.");
    }
    session.lastSeen = Date.now();
    return session.transport.handleRequest(request);
  }

  async function initialize(request: Request, token: string): Promise<Response> {
    const url = new URL(request.url);
    try {
      const projectId = await resolveTokenProject(
        token,
        url.searchParams.get("project") ?? request.headers.get("x-konductor-project"),
      );
      const backend = await openHostBackend(token, projectId, {
        ...(options.limiter ? { limiter: options.limiter } : {}),
        transport: "mcp_http",
      });
      const tokenId = backend.session.identity.token_id;
      const previous = byToken.get(tokenId);
      if (previous && sessions.has(previous)) await close(sessions.get(previous)!);
      const server = createMcpServer(backend);
      let session: McpHttpSession | null = null;
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          session = { id, tokenId, tokenHash: hash(token), projectId, transport, server, lastSeen: Date.now() };
          sessions.set(id, session);
          byToken.set(tokenId, id);
        },
        onsessionclosed: (id) => {
          const found = sessions.get(id);
          if (found) void close(found);
        },
      });
      await server.connect(transport);
      const response = await transport.handleRequest(request);
      if (!session) await server.close().catch(() => {});
      return response;
    } catch (error) {
      return errorResponse(error);
    }
  }

  return {
    async handle(request) {
      const token = bearerToken(request);
      if (!token) return rpcError(401, "An access token is required (Authorization: Bearer <token>).");
      const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
      // Asset uploads travel as base64 inside tool arguments.
      if (Number.isFinite(declared) && declared > AGENT_API_UPLOAD_BODY_LIMIT + AGENT_API_BODY_LIMIT) {
        return rpcError(413, "Request body is too large.");
      }
      const sessionId = request.headers.get("mcp-session-id");
      if (sessionId) return existing(request, token, sessionId);
      if (request.method !== "POST") return rpcError(400, "Initialize a session with POST first.");
      return initialize(request, token);
    },
    async closeAll() {
      clearInterval(sweeper);
      for (const session of [...sessions.values()]) await close(session);
    },
    size() {
      return sessions.size;
    },
  };
}
