import type { AuthPrincipal, Session } from "@konductor/schema";
import { archiveMemory, getMemory, isAuthenticationRequired, latestDigest, listEnvironmentsByProject } from "@konductor/store";
import { createEnvironmentRegistry } from "@konductor/environments";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { ensureHostRunning, proxyToHost } from "../host-client.js";
import { requireProject } from "./projects.js";
import {
  canSeeSession,
  createMemoryEntry,
  environmentProviders,
  patchMemoryEntry,
  queryEvents,
  queryMemory,
  querySessions,
  requireSessionRecord,
  sessionBlob,
  sessionDetail,
} from "../sessions-shared.js";

/**
 * Sessions, project memory, and environments for the dashboard.
 *
 * Reads come from the store, so history stays browsable with the host stopped.
 * Anything that drives a harness or an environment is forwarded to the host, which
 * owns the live transports. Private sessions are visible to their owner and admins
 * once authentication is enabled.
 */

function author(principal: AuthPrincipal | null): string | null {
  return principal ? principal.user.display_name || principal.user.email : null;
}

async function visibleSession(id: string, principal: AuthPrincipal | null): Promise<Session> {
  const session = await requireSessionRecord(id);
  if (!canSeeSession(session, principal, await isAuthenticationRequired())) {
    throw new ApiError(`Session ${id} not found.`, { status: 404, code: "SESSION_NOT_FOUND" });
  }
  return session;
}

/** Forward to the host with the operator stamped as the actor. */
async function forward(path: string, body: Record<string, unknown>, method = "POST"): Promise<Response> {
  return proxyToHost(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function registerSessionRoutes(router: Router): void {
  // ---- sessions ------------------------------------------------------------------

  router.get("/api/projects/:id/sessions", async ({ params, url, principal }) => {
    const entry = await requireProject(params["id"]!);
    const authRequired = await isAuthenticationRequired();
    const sessions = await querySessions(entry.id, url);
    return json(sessions.filter((session) => canSeeSession(session, principal, authRequired)));
  });

  router.post("/api/projects/:id/sessions", async ({ params, request, principal }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<Record<string, unknown>>(request);
    await ensureHostRunning(entry.repo_path);
    return forward(`/projects/${encodeURIComponent(entry.id)}/sessions`, {
      ...body,
      source: "dashboard",
      owner_user_id: principal?.user.id ?? null,
    });
  });

  router.get("/api/sessions/:sid", async ({ params, principal }) =>
    json(await sessionDetail(await visibleSession(params["sid"]!, principal))));

  router.patch("/api/sessions/:sid", async ({ params, request, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    const body = await readJsonBody<{ title?: unknown; visibility?: unknown }>(request);
    return forward(`/sessions/${encodeURIComponent(session.id)}`, { title: body.title, visibility: body.visibility }, "PATCH");
  });

  router.get("/api/sessions/:sid/events", async ({ params, url, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    return json(await queryEvents(session.id, url));
  });

  router.get("/api/sessions/:sid/blobs", async ({ params, url, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    return new Response(await sessionBlob(session, url.searchParams.get("ref")), {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  });

  router.post("/api/sessions/:sid/messages", async ({ params, request, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    const body = await readJsonBody<{ text?: unknown }>(request);
    if (typeof body.text !== "string" || !body.text.trim()) {
      throw new ApiError("A message is required.", { status: 400, code: "MESSAGE_REQUIRED" });
    }
    return forward(`/sessions/${encodeURIComponent(session.id)}/messages`, { text: body.text, by: author(principal) });
  });

  for (const action of ["interrupt", "stop", "handback", "archive", "takeover"] as const) {
    router.post(`/api/sessions/:sid/${action}`, async ({ params, request, principal }) => {
      const session = await visibleSession(params["sid"]!, principal);
      const body = await readJsonBody<Record<string, unknown>>(request);
      return forward(`/sessions/${encodeURIComponent(session.id)}/${action}`, { ...body, by: author(principal) });
    });
  }

  router.post("/api/sessions/:sid/permissions/:requestId", async ({ params, request, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    const body = await readJsonBody<{ decision?: unknown; option_id?: unknown }>(request);
    if (body.decision !== "allow" && body.decision !== "deny") {
      throw new ApiError("Decision must be allow or deny.", { status: 400, code: "INVALID_DECISION" });
    }
    return forward(`/sessions/${encodeURIComponent(session.id)}/permissions/${encodeURIComponent(params["requestId"]!)}`, {
      decision: body.decision,
      option_id: typeof body.option_id === "string" ? body.option_id : null,
      by: author(principal),
    });
  });

  router.post("/api/sessions/:sid/resume", async ({ params, request, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    const entry = await requireProject(session.project_id);
    const body = await readJsonBody<{ prompt?: unknown }>(request);
    await ensureHostRunning(entry.repo_path);
    return forward(`/sessions/${encodeURIComponent(session.id)}/resume`, {
      prompt: typeof body.prompt === "string" ? body.prompt : null,
      by: author(principal),
    });
  });

  router.post("/api/sessions/:sid/fork", async ({ params, request, principal }) => {
    const session = await visibleSession(params["sid"]!, principal);
    const entry = await requireProject(session.project_id);
    const body = await readJsonBody<Record<string, unknown>>(request);
    await ensureHostRunning(entry.repo_path);
    return forward(`/sessions/${encodeURIComponent(session.id)}/fork`, { ...body, owner_user_id: principal?.user.id ?? null });
  });

  // ---- project memory ------------------------------------------------------------

  router.get("/api/projects/:id/memory", async ({ params, url }) => {
    const entry = await requireProject(params["id"]!);
    return json(await queryMemory(entry.id, url));
  });

  router.post("/api/projects/:id/memory", async ({ params, request, principal }) => {
    const entry = await requireProject(params["id"]!);
    return json(await createMemoryEntry(entry.id, await readJsonBody(request), author(principal) ?? "operator"), 201);
  });

  router.get("/api/projects/:id/memory/digest", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    return json(await latestDigest(entry.id));
  });

  router.post("/api/projects/:id/memory/consolidate", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    await ensureHostRunning(entry.repo_path);
    return forward(`/projects/${encodeURIComponent(entry.id)}/memory/consolidate`, {});
  });

  router.patch("/api/projects/:id/memory/:mid", async ({ params, request, principal }) => {
    const entry = await requireProject(params["id"]!);
    return json(await patchMemoryEntry(entry.id, params["mid"]!, await readJsonBody(request), author(principal) ?? "operator"));
  });

  router.post("/api/projects/:id/memory/:mid/archive", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    if (!(await getMemory(entry.id, params["mid"]!))) {
      throw new ApiError(`Memory entry ${params["mid"]} not found.`, { status: 404, code: "MEMORY_NOT_FOUND" });
    }
    return json(await archiveMemory(entry.id, params["mid"]!));
  });

  // ---- environments --------------------------------------------------------------

  router.get("/api/projects/:id/environments", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    return json(await listEnvironmentsByProject(entry.id));
  });

  router.get("/api/environments/providers", async () => json(await environmentProviders(createEnvironmentRegistry())));

  for (const action of ["suspend", "resume", "destroy"] as const) {
    router.post(`/api/environments/:envId/${action}`, async ({ params, request }) => {
      const body = await readJsonBody<{ force?: unknown }>(request);
      return forward(`/environments/${encodeURIComponent(params["envId"]!)}/${action}`, { force: body.force === true });
    });
  }
}
