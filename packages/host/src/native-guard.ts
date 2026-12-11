import { timingSafeEqual } from "node:crypto";
import { toErrorEnvelope, type AuthPermission, type TokenPermission } from "@konductor/schema";
import {
  authenticateAccessToken,
  isAuthenticationRequired,
  readInstanceSettings,
  recordTokenAuditEvent,
  resolveAuthSession,
} from "@konductor/store";
import { SESSION_COOKIE, readCookie } from "@konductor/api";
import {
  HOST_LOCAL_HEADER,
  attemptedActorKind,
  authenticationFailure,
  bearerToken,
  grantedProjects,
  readHostLocalKey,
} from "@konductor/mcp";
import { nativeGuardRequired } from "./guard-policy.js";

/** What a native route addresses, so a project-scoped token can be checked against it. */
export type NativeTarget =
  | { kind: "project"; id: string }
  | { kind: "run"; id: string }
  | { kind: "agent"; id: string }
  | { kind: "preview"; id: string }
  | { kind: "session"; id: string }
  | { kind: "environment"; id: string }
  | { kind: "global" };

export type NativeRoute = {
  target: NativeTarget;
  permission: TokenPermission;
  /** Dashboard sessions may read (GET, terminal stream); writes go through `/api`. */
  sessionPermission: AuthPermission | null;
};

/** Classify a request as one of the host's native CLI routes, or null for anything else. */
export function nativeRoute(method: string, pathname: string): NativeRoute | null {
  const read = (target: NativeTarget): NativeRoute => ({ target, permission: "runs.read", sessionPermission: "runs:read" });
  const write = (target: NativeTarget, permission: TokenPermission): NativeRoute => ({ target, permission, sessionPermission: null });
  const id = (value: string) => decodeURIComponent(value);
  let match: RegExpMatchArray | null;

  if (pathname === "/health" || pathname === "/agents" || pathname === "/adapters" || pathname === "/previews" || pathname === "/environments/providers") {
    return read({ kind: "global" });
  }
  if ((match = pathname.match(/^\/projects\/([^/]+)\/(previews|branches|info|agents|runs)$/))) {
    const target: NativeTarget = { kind: "project", id: id(match[1]!) };
    return method === "POST" ? write(target, "runs.launch") : read(target);
  }
  if ((match = pathname.match(/^\/projects\/([^/]+)\/sessions$/))) {
    const target: NativeTarget = { kind: "project", id: id(match[1]!) };
    return method === "POST" ? write(target, "runs.launch") : read(target);
  }
  if ((match = pathname.match(/^\/projects\/([^/]+)\/environments$/))) {
    return read({ kind: "project", id: id(match[1]!) });
  }
  if ((match = pathname.match(/^\/projects\/([^/]+)\/memory(\/digest|\/consolidate|\/[^/]+|\/[^/]+\/archive)?$/))) {
    const target: NativeTarget = { kind: "project", id: id(match[1]!) };
    if (method === "GET") return { target, permission: "memory.read", sessionPermission: "projects:read" };
    if (match[2] === "/consolidate" || match[2]?.endsWith("/archive")) return write(target, "memory.manage");
    return write(target, "memory.write");
  }
  if ((match = pathname.match(/^\/sessions\/([^/]+)(\/[a-z]+)?(\/[^/]+)?$/))) {
    const target: NativeTarget = { kind: "session", id: id(match[1]!) };
    const action = match[2] ?? "";
    // The takeover preview names the host's SSH destination; dashboard users reach it through `/api`.
    if (method === "GET" && action !== "/takeover") return read(target);
    if (action === "/messages" || action === "/permissions" || action === "/interrupt") return write(target, "runs.message");
    if (action === "/stop" || action === "/archive") return write(target, "runs.stop");
    return write(target, "runs.launch");
  }
  if ((match = pathname.match(/^\/environments\/([^/]+)\/(suspend|resume|destroy)$/))) {
    return write({ kind: "environment", id: id(match[1]!) }, "runs.stop");
  }
  if ((match = pathname.match(/^\/runs\/([^/]+)\/attach$/))) {
    return write({ kind: "run", id: id(match[1]!) }, "runs.message");
  }
  if ((match = pathname.match(/^\/previews\/([^/]+)(\/stop|\/screen)?$/))) {
    const target: NativeTarget = { kind: "preview", id: id(match[1]!) };
    return match[2] === "/stop" ? write(target, "runs.stop") : read(target);
  }
  if ((match = pathname.match(/^\/runs\/([^/]+)(\/stop|\/terminal|\/stream)?$/))) {
    const target: NativeTarget = { kind: "run", id: id(match[1]!) };
    return match[2] === "/stop" ? write(target, "runs.stop") : read(target);
  }
  if ((match = pathname.match(/^\/agents\/([^/]+)(\/send|\/respond|\/stop|\/read|\/explain)?$/))) {
    const target: NativeTarget = { kind: "agent", id: id(match[1]!) };
    if (match[2] === "/send" || match[2] === "/respond") return write(target, "runs.message");
    if (match[2] === "/stop") return write(target, "runs.stop");
    return read(target);
  }
  return null;
}

let cachedActive: { value: boolean; at: number } | null = null;

/** Whether the guard applies right now; settings are re-read every few seconds. */
export async function nativeGuardActive(bindHost: string): Promise<boolean> {
  if (cachedActive && Date.now() - cachedActive.at < 3000) return cachedActive.value;
  let mode: "local" | "server" = "local";
  try {
    mode = readInstanceSettings().mode;
  } catch {
    // No host database yet: a local instance.
  }
  const value = nativeGuardRequired({
    bindHost,
    mode,
    authenticationEnabled: await isAuthenticationRequired().catch(() => false),
    force: process.env["KONDUCTOR_HOST_GUARD"],
  });
  cachedActive = { value, at: Date.now() };
  return value;
}

function json(data: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(toErrorEnvelope(data, status)), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type GuardDecision =
  | { allowed: true }
  | { allowed: false; response: Response };

/**
 * Authorize a native-route request on a guarded host. Accepted credentials:
 * the host-local key (processes on this machine: the CLI, the dashboard API proxy),
 * a dashboard session with the matching permission for reads, or an access token
 * whose project grant covers the run, agent, preview, or project addressed.
 *
 * `resolveProject` maps a run, agent slug, or preview id to its project.
 */
export async function guardNativeRoute(
  request: Request,
  route: NativeRoute,
  resolveProject: (target: NativeTarget) => Promise<string | null>,
): Promise<GuardDecision> {
  const local = request.headers.get(HOST_LOCAL_HEADER);
  if (local) {
    const key = await readHostLocalKey().catch(() => null);
    if (key && sameSecret(local, key)) return { allowed: true };
  }

  if (route.sessionPermission && (request.method === "GET" || request.method === "HEAD")) {
    const principal = await resolveAuthSession(readCookie(request, SESSION_COOKIE)).catch(() => null);
    if (principal?.permissions.includes(route.sessionPermission)) return { allowed: true };
  }

  const token = bearerToken(request);
  const pathname = new URL(request.url).pathname;
  if (!token) {
    // Health checks from load balancers get liveness only.
    if (pathname === "/health" && request.method === "GET") {
      return { allowed: false, response: json({ ok: true }, 200) };
    }
    return {
      allowed: false,
      response: json({
        error: "This host requires an access token or a signed-in session for this route.",
        code: "HOST_AUTH_REQUIRED",
      }, 401, { "WWW-Authenticate": "Bearer" }),
    };
  }

  const projects = route.target.kind === "global"
    // TODO(remote): list routes (/agents, /previews) are not yet filtered to the token's projects.
    ? await grantedProjects(token)
    : [await resolveProject(route.target)].filter((id): id is string => Boolean(id));
  let lastError: unknown = new Error("The access token does not grant this route.");
  for (const projectId of projects) {
    try {
      const identity = await authenticateAccessToken(token, projectId, route.permission);
      if (route.permission !== "runs.read") {
        await recordTokenAuditEvent({
          actor_token_id: identity.token_id,
          actor_kind: identity.kind,
          actor_label: identity.label,
          project_id: projectId,
          agent_profile_id: identity.agent_profile_id,
          action: `host.${request.method} ${pathname}`,
          permission: route.permission,
          outcome: "allowed",
          target: pathname,
          metadata: {},
        }).catch(() => {});
      }
      return { allowed: true };
    } catch (error) {
      lastError = error;
    }
  }
  const failure = authenticationFailure(lastError);
  await recordTokenAuditEvent({
    actor_token_id: failure.actor?.token_id ?? null,
    actor_kind: failure.actor?.kind ?? attemptedActorKind(token),
    actor_label: failure.actor?.label ?? "unrecognized-token",
    project_id: projects[0] ?? null,
    agent_profile_id: failure.actor?.agent_profile_id ?? null,
    action: `host.${request.method} ${pathname}`,
    permission: route.permission,
    outcome: "denied",
    target: pathname,
    metadata: { reason: failure.reason },
  }).catch(() => {});
  if (projects.length === 0 && route.target.kind !== "global") {
    return { allowed: false, response: json({ error: "Not found.", code: "NOT_FOUND" }, 404) };
  }
  const status = failure.reason === "permission_denied" || failure.reason === "wrong_project" ? 403 : 401;
  return { allowed: false, response: json({ error: failure.message, code: failure.reason }, status) };
}
