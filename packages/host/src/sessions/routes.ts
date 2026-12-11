import type { Actor, RunSummary, Session } from "@konductor/schema";
import { ActorSchema } from "@konductor/schema";
import {
  archiveMemory,
  getMemory,
  getProject,
  latestDigest,
  listEnvironmentsByProject,
  listProjectRuns,
  readConfig,
  readGlobalRunSummary,
  readRunLog,
} from "@konductor/store";
import {
  createMemoryEntry,
  patchMemoryEntry,
  queryEvents,
  queryMemory,
  querySessions,
  requireSessionRecord,
  sessionBlob,
  sessionDetail,
} from "@konductor/api";
import { TmuxTransport } from "@konductor/agents";
import { HostApiError } from "../errors.js";
import { assertTokenSteers, callerOf } from "../caller.js";
import type { MemoryConsolidator } from "../memory/consolidation.js";
import type { EnvironmentManager } from "./environments.js";
import { requireProjectEntry, type LaunchRunRequest } from "./launch-plan.js";
import type { LiveRun, SessionSupervisor } from "./supervisor.js";

/**
 * The host's native HTTP routes for sessions, project memory, environments, and the
 * v1 run/agent routes, which map onto sessions. Each handler returns a Response, or
 * null when the path is not one of these.
 */
export type HostRouteContext = {
  supervisor: SessionSupervisor;
  environments: EnvironmentManager;
  consolidator: MemoryConsolidator;
  json: (data: unknown, status?: number) => Response;
  jsonError: (error: unknown) => Response;
};

type Handler = (match: RegExpMatchArray, req: Request, url: URL) => Promise<Response>;
type Route = { method: string; pattern: RegExp; handler: Handler };

async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  const text = await req.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HostApiError("Request body must be JSON.", { status: 400, code: "INVALID_JSON" });
  }
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function createHostRoutes(ctx: HostRouteContext) {
  const { supervisor, environments, json } = ctx;
  const tmux = new TmuxTransport();
  const d = (value: string) => decodeURIComponent(value);

  function liveAgent(slug: string): LiveRun {
    const live = supervisor.liveBySlug(slug);
    if (!live) {
      throw new HostApiError(`No live agent named "${slug}".`, {
        status: 404,
        code: "AGENT_NOT_FOUND",
        hint: "Run `konductor agent list` to see live agents.",
      });
    }
    return live;
  }

  async function fleetRow(live: LiveRun) {
    const run = await readGlobalRunSummary(live.runId);
    let status: string = live.status;
    let reason = live.reason;
    if (live.tmux) {
      const classification = await tmux.status(live.tmux.handle, live.manifest).catch(() => null);
      if (classification) {
        status = classification.status;
        reason = classification.reason;
      }
    }
    return {
      slug: live.slug,
      run_id: live.runId,
      session_id: live.sessionId,
      project_id: live.projectId,
      profile_id: run?.profile_id ?? null,
      profile_title: run?.profile_title ?? null,
      adapter_id: live.manifest.id,
      adapter_title: live.manifest.title,
      provider: run?.provider ?? null,
      model: run?.model ?? null,
      transport: live.kind,
      run_kind: run?.run_kind ?? "launch",
      session_name: live.tmux?.handle.session_name ?? null,
      window_id: live.tmux?.handle.window_id ?? null,
      pane_id: live.tmux?.handle.pane_id ?? null,
      attach_command: supervisor.attachCommand(live),
      agent_status: status,
      reason,
      cwd: run?.working_directory ?? null,
      worktree_path: run?.worktree_path ?? null,
      branch: run?.branch ?? null,
      feature_item_title: run?.feature_item_title ?? null,
      started_at: run?.started_at ?? null,
    };
  }

  async function fleet() {
    const rows = await Promise.all(supervisor.liveRuns().map(fleetRow));
    rows.sort((a, b) => a.slug.localeCompare(b.slug));
    return { agents: rows };
  }

  /**
   * A launch body with its owner and actor settled: the dashboard API (host-local
   * key) states them; a bearer-token caller is who its token says, whatever the body
   * claims (R1, R3).
   */
  async function launchBody(req: Request, projectId: string): Promise<LaunchRunRequest> {
    const data = await body<LaunchRunRequest>(req);
    const launch = { ...data, prompt: typeof data.prompt === "string" ? data.prompt : "" };
    const caller = await callerOf(req, projectId);
    if (caller.kind === "token") return { ...launch, owner_user_id: caller.user?.id ?? null, actor: caller.actor };
    const actor = ActorSchema.safeParse(data.actor);
    return { ...launch, actor: actor.success ? actor.data : null };
  }

  /** The actor for a session mutation, after R4 for token callers. */
  async function sessionActor(req: Request, sessionId: string, data: Record<string, unknown> = {}): Promise<Actor | null> {
    const session: Session = await requireSessionRecord(sessionId);
    const caller = await callerOf(req, session.project_id);
    if (caller.kind === "token") {
      assertTokenSteers(caller, session);
      return caller.actor;
    }
    const actor = ActorSchema.safeParse(data["actor"]);
    return actor.success ? actor.data : null;
  }

  async function liveActor(req: Request, live: LiveRun): Promise<Actor | null> {
    return sessionActor(req, live.sessionId);
  }

  const routes: Route[] = [
    // ---- v1 runs and fleet ---------------------------------------------------------
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/runs$/, handler: async (m, req) => {
        const { run } = await supervisor.launch(d(m[1]!), await launchBody(req, d(m[1]!)));
        return json(run, 201);
      },
    },
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/agents$/, handler: async (m) => {
        const entry = await requireProjectEntry(d(m[1]!));
        const [config, runs] = await Promise.all([readConfig(entry.repo_path), listProjectRuns(entry.repo_path)]);
        return json({
          config,
          active_runs: runs.filter((run) => run.status === "running" || run.status === "queued"),
          past_runs: runs.filter((run) => run.status !== "running" && run.status !== "queued"),
        });
      },
    },
    {
      method: "GET", pattern: /^\/runs\/([^/]+)$/, handler: async (m) => {
        const run = await readGlobalRunSummary(d(m[1]!));
        if (!run) throw new HostApiError("Run not found.", { status: 404, code: "RUN_NOT_FOUND" });
        return json(run);
      },
    },
    {
      method: "POST", pattern: /^\/runs\/([^/]+)\/stop$/, handler: async (m, req) => {
        const live = supervisor.liveByRun(d(m[1]!));
        if (live) await supervisor.stop(live.sessionId, "stop", await liveActor(req, live));
        return json(await supervisor.stopRun(d(m[1]!)));
      },
    },
    {
      method: "GET", pattern: /^\/runs\/([^/]+)\/terminal$/, handler: async (m) => {
        const run = await readGlobalRunSummary(d(m[1]!));
        if (!run) throw new HostApiError("Run not found.", { status: 404, code: "RUN_NOT_FOUND" });
        return json({ run, log: await readRunLog(run.id) });
      },
    },
    { method: "GET", pattern: /^\/agents$/, handler: async () => json(await fleet()) },
    {
      method: "POST", pattern: /^\/agents\/([^/]+)\/send$/, handler: async (m, req) => {
        const { text } = await body<{ text?: unknown }>(req);
        const message = str(text);
        if (!message) throw new HostApiError("A message is required.", { status: 400, code: "MESSAGE_REQUIRED" });
        const live = liveAgent(d(m[1]!));
        await supervisor.send(live.sessionId, message, null, await liveActor(req, live));
        return json({ slug: live.slug, sent: message });
      },
    },
    {
      method: "POST", pattern: /^\/agents\/([^/]+)\/respond$/, handler: async (m, req) => {
        const { action } = await body<{ action?: unknown }>(req);
        if (action !== "accept" && action !== "cancel") {
          throw new HostApiError("Response action must be accept or cancel.", { code: "INVALID_DIALOG_ACTION" });
        }
        const live = liveAgent(d(m[1]!));
        const actor = await liveActor(req, live);
        if (live.tmux) {
          const status = await tmux.status(live.tmux.handle, live.manifest);
          if (status.status !== "blocked") throw new HostApiError("The agent is not waiting on a recognized dialog.", { code: "AGENT_NOT_BLOCKED" });
          if (action === "accept") await tmux.submit(live.tmux.handle, live.manifest);
          else await tmux.cancelDialog(live.tmux.handle);
        } else {
          // A structured run's "dialog" is its oldest open permission request.
          const pending = supervisor.pendingPermissions(live.sessionId).sort((a, b) => a.seq - b.seq)[0];
          if (!pending) throw new HostApiError("The agent is not waiting on a permission request.", { code: "AGENT_NOT_BLOCKED" });
          await supervisor.respondPermission(live.sessionId, pending.request_id, action === "accept" ? "allow" : "deny", null, null, actor);
        }
        return json({ slug: live.slug, action });
      },
    },
    {
      method: "GET", pattern: /^\/agents\/([^/]+)\/read$/, handler: async (m, _req, url) => {
        const live = liveAgent(d(m[1]!));
        const lines = Number.parseInt(url.searchParams.get("lines") ?? "", 10);
        const text = await supervisor.readText(live, {
          source: url.searchParams.get("source") === "scrollback" ? "scrollback" : "visible",
          ...(Number.isFinite(lines) ? { lines } : {}),
          ansi: url.searchParams.get("ansi") === "1",
        });
        return json({ slug: live.slug, text });
      },
    },
    {
      method: "GET", pattern: /^\/agents\/([^/]+)\/explain$/, handler: async (m) => {
        const live = liveAgent(d(m[1]!));
        const text = await supervisor.readText(live, { source: "visible" });
        const classification = live.tmux ? await tmux.status(live.tmux.handle, live.manifest) : null;
        return json({
          slug: live.slug,
          run_id: live.runId,
          session_id: live.sessionId,
          adapter_id: live.manifest.id,
          transport: live.kind,
          pane_id: live.tmux?.handle.pane_id ?? null,
          window_id: live.tmux?.handle.window_id ?? null,
          attach_command: supervisor.attachCommand(live),
          status: classification?.status ?? live.status,
          reason: classification?.reason ?? live.reason,
          matched_pattern: classification?.matched ?? null,
          screen_tail: text.split("\n").slice(-12).join("\n"),
        });
      },
    },
    {
      method: "POST", pattern: /^\/agents\/([^/]+)\/stop$/, handler: async (m, req) => {
        const live = liveAgent(d(m[1]!));
        await supervisor.stop(live.sessionId, "stop", await liveActor(req, live));
        return json(await supervisor.stopRun(live.runId));
      },
    },
    {
      method: "GET", pattern: /^\/agents\/([^/]+)$/, handler: async (m) => json(await fleetRow(liveAgent(d(m[1]!)))),
    },

    // ---- sessions -----------------------------------------------------------------
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/sessions$/, handler: async (m, _req, url) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await querySessions(entry.id, url));
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/sessions$/, handler: async (m, req) => {
        const { session } = await supervisor.launch(d(m[1]!), await launchBody(req, d(m[1]!)));
        return json(session, 201);
      },
    },
    { method: "GET", pattern: /^\/sessions\/([^/]+)$/, handler: async (m) => json(await sessionDetail(await requireSessionRecord(d(m[1]!)))) },
    {
      method: "PATCH", pattern: /^\/sessions\/([^/]+)$/, handler: async (m, req) => {
        const data = await body(req);
        await sessionActor(req, d(m[1]!), data);
        return json(await supervisor.patch(d(m[1]!), data));
      },
    },
    {
      method: "GET", pattern: /^\/sessions\/([^/]+)\/events$/, handler: async (m, _req, url) => {
        const session = await requireSessionRecord(d(m[1]!));
        return json(await queryEvents(session.id, url));
      },
    },
    {
      method: "GET", pattern: /^\/sessions\/([^/]+)\/blobs$/, handler: async (m, _req, url) => {
        const session = await requireSessionRecord(d(m[1]!));
        return new Response(await sessionBlob(session, url.searchParams.get("ref")), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/messages$/, handler: async (m, req) => {
        const data = await body<{ text?: unknown; by?: unknown }>(req);
        const text = str(data.text);
        if (!text) throw new HostApiError("A message is required.", { status: 400, code: "MESSAGE_REQUIRED" });
        const actor = await sessionActor(req, d(m[1]!), data);
        return json((await supervisor.send(d(m[1]!), text, str(data.by), actor)).session);
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/interrupt$/, handler: async (m, req) => {
        await sessionActor(req, d(m[1]!), await body(req));
        return json(await supervisor.interrupt(d(m[1]!)));
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/stop$/, handler: async (m, req) =>
        json(await supervisor.stop(d(m[1]!), "stop", await sessionActor(req, d(m[1]!), await body(req)))),
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/archive$/, handler: async (m, req) =>
        json(await supervisor.archive(d(m[1]!), await sessionActor(req, d(m[1]!), await body(req)))),
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/permissions\/([^/]+)$/, handler: async (m, req) => {
        const data = await body<{ decision?: unknown; option_id?: unknown; by?: unknown }>(req);
        if (data.decision !== "allow" && data.decision !== "deny") {
          throw new HostApiError("Decision must be allow or deny.", { status: 400, code: "INVALID_DECISION" });
        }
        const actor = await sessionActor(req, d(m[1]!), data);
        return json(await supervisor.respondPermission(d(m[1]!), d(m[2]!), data.decision, str(data.option_id), str(data.by), actor));
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/resume$/, handler: async (m, req) => {
        const data = await body<{ prompt?: unknown; by?: unknown }>(req);
        const actor = await sessionActor(req, d(m[1]!), data);
        return json(await supervisor.resume(d(m[1]!), { prompt: str(data.prompt), author: str(data.by), actor }));
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/fork$/, handler: async (m, req) => {
        const data = await body<{ seq?: unknown; title?: unknown; prompt?: unknown; start?: unknown; owner_user_id?: unknown; actor?: unknown }>(req);
        const seq = typeof data.seq === "number" ? data.seq : Number.NaN;
        // R5: the forker owns the fork. A token caller is whoever its token acts for.
        const source = await requireSessionRecord(d(m[1]!));
        const caller = await callerOf(req, source.project_id);
        if (caller.kind === "token") {
          data.owner_user_id = caller.user?.id ?? null;
          data.actor = caller.actor;
        }
        const actor = ActorSchema.safeParse(data.actor);
        return json(await supervisor.fork(d(m[1]!), {
          actor: actor.success ? actor.data : null,
          seq,
          ...(str(data.title) ? { title: str(data.title)! } : {}),
          ...(str(data.prompt) ? { prompt: str(data.prompt)! } : {}),
          start: data.start !== false,
          ...(data.owner_user_id !== undefined ? { owner_user_id: str(data.owner_user_id) } : {}),
        }), 201);
      },
    },
    {
      // Names the machine and its SSH destination, so it is for those who may steer.
      method: "GET", pattern: /^\/sessions\/([^/]+)\/takeover$/, handler: async (m, req) => {
        await sessionActor(req, d(m[1]!));
        return json(await supervisor.takeoverStatus(d(m[1]!)));
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/takeover$/, handler: async (m, req) => {
        const data = await body<{ interrupt?: unknown; by?: unknown }>(req);
        const actor = await sessionActor(req, d(m[1]!), data);
        return json(await supervisor.takeover(d(m[1]!), { interrupt: data.interrupt === true, by: str(data.by), actor }));
      },
    },
    {
      method: "POST", pattern: /^\/sessions\/([^/]+)\/handback$/, handler: async (m, req) => {
        const data = await body<{ by?: unknown }>(req);
        const actor = await sessionActor(req, d(m[1]!), data);
        return json(await supervisor.handback(d(m[1]!), str(data.by), actor));
      },
    },

    // ---- project memory -------------------------------------------------------------
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/memory$/, handler: async (m, _req, url) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await queryMemory(entry.id, url));
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/memory$/, handler: async (m, req) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await createMemoryEntry(entry.id, await body(req), "operator"), 201);
      },
    },
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/memory\/digest$/, handler: async (m) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await latestDigest(entry.id));
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/memory\/consolidate$/, handler: async (m) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await ctx.consolidator.consolidate(entry.id, entry.repo_path, "manual"));
      },
    },
    {
      method: "PATCH", pattern: /^\/projects\/([^/]+)\/memory\/([^/]+)$/, handler: async (m, req) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await patchMemoryEntry(entry.id, d(m[2]!), await body(req), "operator"));
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/memory\/([^/]+)\/archive$/, handler: async (m) => {
        const entry = await requireProjectEntry(d(m[1]!));
        if (!(await getMemory(entry.id, d(m[2]!)))) throw new HostApiError("Memory entry not found.", { status: 404, code: "MEMORY_NOT_FOUND" });
        return json(await archiveMemory(entry.id, d(m[2]!)));
      },
    },

    // ---- environments ----------------------------------------------------------------
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/environments$/, handler: async (m) => {
        const entry = await requireProjectEntry(d(m[1]!));
        return json(await listEnvironmentsByProject(entry.id));
      },
    },
    { method: "GET", pattern: /^\/environments\/providers$/, handler: async () => json(await environments.providers()) },
    { method: "POST", pattern: /^\/environments\/([^/]+)\/suspend$/, handler: async (m) => json(await environments.suspend(d(m[1]!))) },
    { method: "POST", pattern: /^\/environments\/([^/]+)\/resume$/, handler: async (m) => json(await environments.resume(d(m[1]!))) },
    {
      method: "POST", pattern: /^\/environments\/([^/]+)\/destroy$/, handler: async (m, req) => {
        const data = await body<{ force?: unknown }>(req);
        const id = d(m[1]!);
        if (supervisor.liveRuns().some((live) => live.environment?.record.id === id)) {
          throw new HostApiError("A live session is using this environment; stop it first.", { status: 409, code: "ENVIRONMENT_IN_USE" });
        }
        const { getEnvironment } = await import("@konductor/store");
        const record = await getEnvironment(id);
        const repoPath = record ? (await getProject(record.project_id))?.repo_path ?? null : null;
        return json(await environments.destroy(id, repoPath, data.force === true));
      },
    },
  ];

  return {
    fleet,
    /** A response for one of these routes, or null to fall through. */
    async handle(req: Request, url: URL): Promise<Response | null> {
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = url.pathname.match(route.pattern);
        if (!match) continue;
        try {
          return await route.handler(match, req, url);
        } catch (error) {
          return ctx.jsonError(error);
        }
      }
      return null;
    },
  };
}

export type HostRoutes = ReturnType<typeof createHostRoutes>;
export type { RunSummary };
