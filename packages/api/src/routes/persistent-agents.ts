import { getProject, readRegistry } from "@konductor/store";
import { ApiError, readJsonBody, type Router } from "../router.js";
import { ensureHostRunning, proxyToHost } from "../host-client.js";

/**
 * Persistent agents, chat bots, chat-account links, task templates and task runs
 * for the dashboard. Every call is forwarded to the host with the signed-in
 * person's id; the host decides what they may do (administrators manage agents
 * and bots, every member links their own chat account).
 */

async function hostFor(projectId: string | null): Promise<void> {
  const entry = projectId ? await getProject(projectId) : (await readRegistry()).projects[0];
  if (projectId && !entry) throw new ApiError("Project not found.", { status: 404, code: "PROJECT_NOT_FOUND" });
  if (entry) await ensureHostRunning(entry.repo_path);
}

function withUser(path: string, userId: string | null): string {
  if (!userId) return path;
  return `${path}${path.includes("?") ? "&" : "?"}user_id=${encodeURIComponent(userId)}`;
}

export function registerPersistentAgentRoutes(router: Router): void {
  const forward = async (method: string, path: string, request: Request, userId: string | null, projectId: string | null) => {
    await hostFor(projectId);
    if (method === "GET" || method === "DELETE") return proxyToHost(withUser(path, userId), { method });
    const body = await readJsonBody<Record<string, unknown>>(request).catch(() => ({}));
    return proxyToHost(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, user_id: userId }),
    });
  };
  const user = (principal: { user: { id: string } } | null) => principal?.user.id ?? null;

  router.post("/api/chat-links", async ({ request, principal }) => forward("POST", "/chat-links", request, user(principal), null));
  router.get("/api/chat-links", async ({ request, principal }) => forward("GET", "/chat-links", request, user(principal), null));
  router.delete("/api/chat-links/:channel/:external", async ({ params, request, principal }) =>
    forward("DELETE", `/chat-links/${encodeURIComponent(params["channel"]!)}/${encodeURIComponent(params["external"]!)}`, request, user(principal), null));

  router.get("/api/projects/:id/persistent-agents", async ({ params, request, principal }) =>
    forward("GET", `/persistent-agents?project_id=${encodeURIComponent(params["id"]!)}`, request, user(principal), params["id"]!));
  router.post("/api/projects/:id/persistent-agents", async ({ params, request, principal }) => {
    await hostFor(params["id"]!);
    const body = await readJsonBody<Record<string, unknown>>(request).catch(() => ({}));
    return proxyToHost("/persistent-agents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, project_id: params["id"], user_id: user(principal) }),
    });
  });
  router.get("/api/persistent-agents/:agent", async ({ params, request, principal }) =>
    forward("GET", `/persistent-agents/${encodeURIComponent(params["agent"]!)}`, request, user(principal), null));
  router.patch("/api/persistent-agents/:agent", async ({ params, request, principal }) =>
    forward("PATCH", `/persistent-agents/${encodeURIComponent(params["agent"]!)}`, request, user(principal), null));
  router.delete("/api/persistent-agents/:agent", async ({ params, request, principal }) =>
    forward("DELETE", `/persistent-agents/${encodeURIComponent(params["agent"]!)}`, request, user(principal), null));
  router.post("/api/persistent-agents/:agent/:action", async ({ params, request, principal }) => {
    const action = params["action"]!;
    if (!["publish", "test", "pause", "resume", "suspend", "retire", "rollback", "telegram-bot", "sync-commands"].includes(action)) {
      throw new ApiError("Unknown agent action.", { status: 404, code: "NOT_FOUND" });
    }
    return forward("POST", `/persistent-agents/${encodeURIComponent(params["agent"]!)}/${action}`, request, user(principal), null);
  });
  router.get("/api/persistent-agents/:agent/runs", async ({ params, request, principal }) =>
    forward("GET", `/persistent-agents/${encodeURIComponent(params["agent"]!)}/runs`, request, user(principal), null));

  router.get("/api/chat-bots/slack/manifest", async ({ request, principal, url }) => {
    const name = url.searchParams.get("name");
    return forward("GET", `/chat-bots/slack/manifest${name ? `?name=${encodeURIComponent(name)}` : ""}`, request, user(principal), null);
  });
  router.get("/api/chat-bots", async ({ request, principal }) => forward("GET", "/chat-bots", request, user(principal), null));
  router.post("/api/chat-bots/:kind", async ({ params, request, principal }) => {
    if (params["kind"] !== "telegram" && params["kind"] !== "slack") throw new ApiError("Unknown bot kind.", { status: 404, code: "NOT_FOUND" });
    return forward("POST", `/chat-bots/${params["kind"]}`, request, user(principal), null);
  });
  router.patch("/api/chat-bots/:bot", async ({ params, request, principal }) =>
    forward("PATCH", `/chat-bots/${encodeURIComponent(params["bot"]!)}`, request, user(principal), null));
  router.delete("/api/chat-bots/:bot", async ({ params, request, principal }) =>
    forward("DELETE", `/chat-bots/${encodeURIComponent(params["bot"]!)}`, request, user(principal), null));

  router.get("/api/task-starters", async ({ request, principal }) => forward("GET", "/task-starters", request, user(principal), null));
  router.get("/api/projects/:id/task-templates", async ({ params, request, principal }) =>
    forward("GET", `/projects/${encodeURIComponent(params["id"]!)}/task-templates`, request, user(principal), params["id"]!));
  router.post("/api/projects/:id/task-templates/install", async ({ params, request, principal }) =>
    forward("POST", `/projects/${encodeURIComponent(params["id"]!)}/task-templates/install`, request, user(principal), params["id"]!));
  router.get("/api/projects/:id/task-runs", async ({ params, request, principal, url }) =>
    forward("GET", `/projects/${encodeURIComponent(params["id"]!)}/task-runs${url.search}`, request, user(principal), params["id"]!));
  router.post("/api/projects/:id/task-runs", async ({ params, request, principal }) =>
    forward("POST", `/projects/${encodeURIComponent(params["id"]!)}/task-runs`, request, user(principal), params["id"]!));
  router.post("/api/projects/:id/task-events", async ({ params, request, principal }) =>
    forward("POST", `/projects/${encodeURIComponent(params["id"]!)}/task-events`, request, user(principal), params["id"]!));
  router.get("/api/task-runs/:run", async ({ params, request, principal }) =>
    forward("GET", `/task-runs/${encodeURIComponent(params["run"]!)}`, request, user(principal), null));
  router.post("/api/task-runs/:run/stop", async ({ params, request, principal }) =>
    forward("POST", `/task-runs/${encodeURIComponent(params["run"]!)}/stop`, request, user(principal), null));
}
