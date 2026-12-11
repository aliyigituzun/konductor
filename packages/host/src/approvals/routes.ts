import { ApprovalGrantScopeSchema, ApprovalStatusSchema } from "@konductor/schema";
import { getApproval, getAuthUser, getSession, listApprovals, offboardUserRecords } from "@konductor/store";
import { HostApiError } from "../errors.js";
import { callerOf, hasHostLocalKey, requireHostLocal } from "../caller.js";
import type { SessionSupervisor } from "../sessions/supervisor.js";
import type { ApprovalService } from "./service.js";

/**
 * Native host routes for approvals and offboarding. Only the dashboard API reaches
 * them (host-local key): it has already authenticated the person by cookie, and
 * passes their user id. Agent tokens never reach a resolve route.
 */
export function createApprovalRoutes(ctx: {
  service: ApprovalService;
  supervisor: SessionSupervisor;
  json: (data: unknown, status?: number) => Response;
  jsonError: (error: unknown) => Response;
}) {
  const { service, supervisor, json } = ctx;

  async function body(req: Request): Promise<Record<string, unknown>> {
    const text = await req.text();
    if (!text.trim()) return {};
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new HostApiError("Request body must be JSON.", { status: 400, code: "INVALID_JSON" });
    }
  }
  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

  type Handler = (m: RegExpMatchArray, req: Request, url: URL) => Promise<Response>;
  const routes: Array<{ method: string; pattern: RegExp; handler: Handler }> = [
    {
      method: "GET", pattern: /^\/approvals$/, handler: async (_m, _req, url) => {
        const status = ApprovalStatusSchema.safeParse(url.searchParams.get("status"));
        const projectId = url.searchParams.get("project_id");
        const sessionId = url.searchParams.get("session_id");
        return json({
          approvals: await listApprovals({
            ...(projectId ? { project_id: projectId } : {}),
            ...(sessionId ? { session_id: sessionId } : {}),
            ...(status.success ? { status: status.data } : {}),
            limit: Number.parseInt(url.searchParams.get("limit") ?? "200", 10) || 200,
          }),
        });
      },
    },
    {
      method: "GET", pattern: /^\/approvals\/([^/]+)$/, handler: async (m, _req, url) => {
        const approval = await getApproval(decodeURIComponent(m[1]!));
        if (!approval) throw new HostApiError("Approval not found.", { status: 404, code: "APPROVAL_NOT_FOUND" });
        const userId = url.searchParams.get("user_id");
        const authority = await service.authority(approval, userId ? await getAuthUser(userId) : null);
        return json({ approval, can_resolve: authority.allowed, self: authority.self, reason: authority.reason });
      },
    },
    {
      method: "POST", pattern: /^\/approvals\/([^/]+)\/resolve$/, handler: async (m, req) => {
        const data = await body(req);
        if (data["decision"] !== "approve" && data["decision"] !== "deny") {
          throw new HostApiError("decision must be approve or deny.", { status: 400, code: "INVALID_DECISION" });
        }
        const scope = ApprovalGrantScopeSchema.safeParse(data["grant_scope"]);
        return json(await service.resolve(decodeURIComponent(m[1]!), {
          decision: data["decision"],
          user_id: str(data["user_id"]),
          grant_scope: scope.success ? scope.data : null,
          reason: str(data["reason"]),
        }));
      },
    },
    {
      method: "POST", pattern: /^\/users\/([^/]+)\/offboard$/, handler: async (m, req) => {
        const data = await body(req);
        const adminId = str(data["admin_user_id"]);
        const admin = adminId ? await getAuthUser(adminId) : null;
        // No admin id at all means the scope's last user is leaving (the dashboard API
        // has checked that); an id that is not an administrator is still refused.
        if (adminId && admin?.role !== "admin") throw new HostApiError("Only an administrator offboards members.", { status: 403, code: "ADMIN_REQUIRED" });
        const userId = decodeURIComponent(m[1]!);
        const heir = { user_id: admin?.id ?? null, label: admin ? admin.display_name || admin.email : "Local operator" };
        // Pause first so nothing runs on the departing member's authority meanwhile.
        const paused: string[] = [];
        for (const live of supervisor.liveRuns()) {
          const session = await getSession(live.sessionId);
          if (session?.owner_user_id !== userId) continue;
          await supervisor.stop(session.id, "suspend", { kind: "human", user_id: heir.user_id, token_id: null, on_behalf_of_user_id: null, label: heir.label }).catch(() => {});
          paused.push(session.id);
        }
        const result = await offboardUserRecords(userId, heir);
        for (const approval of result.cancelled_approvals) if (approval.session_id) await service.refreshBadge(approval.session_id);
        return json({
          paused_sessions: paused,
          reassigned_sessions: result.sessions.map((session) => session.id),
          revoked_tokens: result.revoked_tokens,
          cancelled_approvals: result.cancelled_approvals.map((approval) => approval.id),
        });
      },
    },
    {
      // A person pushes a session's branch: R4 steering is checked by the dashboard
      // API; this still goes through the same bound executor as an agent request.
      method: "POST", pattern: /^\/sessions\/([^/]+)\/push$/, handler: async (m, req) => {
        const data = await body(req);
        const session = await getSession(decodeURIComponent(m[1]!));
        if (!session) throw new HostApiError("Session not found.", { status: 404, code: "SESSION_NOT_FOUND" });
        return json(await service.pushForPerson(session, str(data["user_id"])), 201);
      },
    },
  ];

  /**
   * Reading approvals from a member's CLI on another machine: their own token
   * (external, acting for them) on the approval's project. Resolving never takes a
   * token; the CLI sends the person to the dashboard for that.
   */
  async function requirePersonToken(req: Request, url: URL, match: RegExpMatchArray): Promise<void> {
    const approvalId = url.pathname.startsWith("/approvals/") ? decodeURIComponent(match[1]!) : null;
    const projectId = approvalId ? (await getApproval(approvalId))?.project_id ?? null : url.searchParams.get("project_id");
    if (!projectId) throw new HostApiError("Name the project with ?project_id=.", { status: 400, code: "PROJECT_REQUIRED" });
    const caller = await callerOf(req, projectId).catch(() => null);
    if (!caller || caller.kind !== "token" || caller.actor.kind !== "human") {
      throw new HostApiError("Sign in with your own token to read approvals.", { status: 403, code: "PERSON_TOKEN_REQUIRED" });
    }
    if (!approvalId) url.searchParams.set("project_id", projectId);
  }

  return {
    async handle(req: Request, url: URL): Promise<Response | null> {
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = url.pathname.match(route.pattern);
        if (!match) continue;
        try {
          if (req.method === "GET" && !(await hasHostLocalKey(req))) await requirePersonToken(req, url, match);
          else await requireHostLocal(req);
          return await route.handler(match, req, url);
        } catch (error) {
          return ctx.jsonError(error);
        }
      }
      return null;
    },
  };
}
