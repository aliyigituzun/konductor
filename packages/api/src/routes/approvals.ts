import type { AuthPrincipal } from "@konductor/schema";
import { AgentPolicySettingsSchema } from "@konductor/schema";
import { getApproval, isAuthenticationRequired, listApprovals, readConfig, writeConfig } from "@konductor/store";
import { principalHas } from "../auth/project-policy.js";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { ensureHostRunning, proxyToHost } from "../host-client.js";
import { requireProject } from "./projects.js";

/**
 * Approvals for people: the inbox, one request, and resolving it. Resolution is
 * only reachable with a dashboard session (cookie); agents' tokens never get here,
 * and the host repeats the approver and separation-of-duties checks.
 */

async function requireAuthOrLocal(principal: AuthPrincipal | null): Promise<void> {
  if (!principal && await isAuthenticationRequired()) {
    throw new ApiError("Sign in to continue.", { status: 401, code: "SESSION_REQUIRED" });
  }
}

export function registerApprovalRoutes(router: Router): void {
  router.get("/api/approvals", async ({ url, principal }) => {
    await requireAuthOrLocal(principal);
    const projectId = url.searchParams.get("project_id");
    const sessionId = url.searchParams.get("session_id");
    const status = url.searchParams.get("status");
    const approvals = await listApprovals({
      ...(projectId ? { project_id: projectId } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(status === "pending" || status === "approved" || status === "denied" || status === "expired" || status === "cancelled" || status === "superseded" ? { status } : {}),
      limit: Math.min(Number.parseInt(url.searchParams.get("limit") ?? "200", 10) || 200, 500),
    });
    // Every member reads every project, and approvals carry no more than it does.
    return json({ approvals });
  });

  router.get("/api/approvals/:id", async ({ params, principal }) => {
    await requireAuthOrLocal(principal);
    const approval = await getApproval(params["id"]!);
    if (!approval) {
      throw new ApiError("Approval not found.", { status: 404, code: "APPROVAL_NOT_FOUND" });
    }
    const entry = await requireProject(approval.project_id);
    await ensureHostRunning(entry.repo_path);
    // The host decides whether this person may resolve it.
    const query = principal ? `?user_id=${encodeURIComponent(principal.user.id)}` : "";
    return proxyToHost(`/approvals/${encodeURIComponent(approval.id)}${query}`);
  });

  router.post("/api/approvals/:id/resolve", async ({ params, request, principal }) => {
    await requireAuthOrLocal(principal);
    const approval = await getApproval(params["id"]!);
    if (!approval) throw new ApiError("Approval not found.", { status: 404, code: "APPROVAL_NOT_FOUND" });
    const body = await readJsonBody<{ decision?: unknown; grant_scope?: unknown; reason?: unknown }>(request);
    const entry = await requireProject(approval.project_id);
    await ensureHostRunning(entry.repo_path);
    return proxyToHost(`/approvals/${encodeURIComponent(approval.id)}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision: body.decision,
        grant_scope: body.grant_scope,
        reason: body.reason,
        user_id: principal?.user.id ?? null,
      }),
    });
  });

  // ---- policy and budgets -------------------------------------------------------------

  router.get("/api/projects/:id/agent-policy", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    const config = await readConfig(entry.repo_path);
    return json(config?.agent_policy ?? AgentPolicySettingsSchema.parse({}));
  });

  router.put("/api/projects/:id/agent-policy", async ({ params, request, principal }) => {
    const entry = await requireProject(params["id"]!);
    const config = await readConfig(entry.repo_path);
    if (!config) throw new ApiError("The project has no configuration.", { status: 409, code: "CONFIG_MISSING" });
    const parsed = AgentPolicySettingsSchema.safeParse(await readJsonBody(request));
    if (!parsed.success) {
      throw new ApiError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "), { status: 400, code: "AGENT_POLICY_INVALID" });
    }
    const next = parsed.data;
    const before = config.agent_policy;
    const { budgets: nextBudgets, ...nextRest } = next;
    const { budgets: beforeBudgets, ...beforeRest } = before;
    const rulesChanged = JSON.stringify(nextRest) !== JSON.stringify(beforeRest);
    const budgetsChanged = JSON.stringify(nextBudgets) !== JSON.stringify(beforeBudgets);
    if (rulesChanged && !principalHas(principal, entry.id, "agents.remote.policy.edit")) {
      throw new ApiError("Editing approval rules needs agents.remote.policy.edit on this project.", { status: 403, code: "PROJECT_PERMISSION_DENIED" });
    }
    if (budgetsChanged && !principalHas(principal, entry.id, "agents.remote.budgets.edit")) {
      throw new ApiError("Editing budgets needs agents.remote.budgets.edit on this project.", { status: 403, code: "PROJECT_PERMISSION_DENIED" });
    }
    await writeConfig(entry.repo_path, { ...config, agent_policy: next });
    return json(next);
  });
}
