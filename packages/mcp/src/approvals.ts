import {
  ActionClassSchema,
  ApprovalProvenanceSchema,
  classifyAction,
  type ActionClass,
  type ApprovalProvenance,
  type ApprovalRequest,
} from "@konductor/schema";
import {
  appendEvents,
  createApproval,
  getApproval,
  getSession,
  isAuthenticationRequired,
  readConfig,
  readHostState,
  readInstanceSettings,
  updateSession,
} from "@konductor/store";
const AGENT_API_PREFIX = "/agent/v1";
import { ToolAccessError, ToolError, type CallContext, type CallIdentity } from "./types.js";

/**
 * Approvals as agents see them.
 *
 * Agents never resolve approvals: they ask (`request_action`), check
 * (`approval_status`), and have destructive Konductor tools deferred on a server
 * (`gateToolCall`). Resolution happens only through the dashboard's cookie session
 * or `konductor approvals` after a device confirmation.
 */

export type ActionRequest = {
  class: ActionClass;
  summary?: string | null;
  payload?: Record<string, unknown>;
  provenance?: ApprovalProvenance[];
};

/** What the host's approval service lends the MCP layer; absent outside the host. */
export type ActionControl = {
  request(identity: CallIdentity, input: ActionRequest): Promise<ApprovalRequest>;
};

let actionControl: ActionControl | null = null;

export function setActionControl(control: ActionControl | null): void {
  actionControl = control;
}

export function parseActionRequest(body: unknown): ActionRequest {
  const record = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const parsed = ActionClassSchema.safeParse(record["class"]);
  if (!parsed.success) throw new ToolError({ error: "class must be git.push.branch, git.pull_request, review.publish, or external.write." });
  const provenance = Array.isArray(record["provenance"])
    ? record["provenance"].map((item) => ApprovalProvenanceSchema.safeParse(item)).filter((item) => item.success).map((item) => item.data!)
    : [];
  return {
    class: parsed.data,
    summary: typeof record["summary"] === "string" ? record["summary"] : null,
    payload: record["payload"] && typeof record["payload"] === "object" ? record["payload"] as Record<string, unknown> : {},
    provenance,
  };
}

/**
 * Ask for a boundary action. Inside the host the approval service handles it; a
 * stdio server on the host machine forwards to the host's agent API with its own
 * token, so the host repeats every check.
 */
export async function requestAction(token: string, identity: CallIdentity, input: ActionRequest): Promise<ApprovalRequest> {
  if (actionControl) return actionControl.request(identity, input);
  const state = await readHostState().catch(() => null);
  if (!state) throw new ToolError({ error: "The Konductor host is not running, so it cannot take action requests." }, { status: 503 });
  const response = await fetch(`http://127.0.0.1:${state.port}${AGENT_API_PREFIX}/projects/${encodeURIComponent(identity.project_id)}/actions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json().catch(() => null) as { approval?: ApprovalRequest; error?: string } | null;
  if (!response.ok || !data?.approval) throw new ToolError({ error: data?.error ?? `The host refused the request (${response.status}).` }, { status: response.status });
  return data.approval;
}

/** An agent may read approvals of its own session, or of its project when it has none. */
export async function approvalStatus(id: string, ctx: CallContext): Promise<ApprovalRequest> {
  const approval = await getApproval(id);
  const identity = ctx.identity;
  const visible = approval
    && approval.project_id === identity.project_id
    && (!identity.session_id || approval.session_id === identity.session_id);
  if (!approval || !visible) throw new ToolError({ error: `Approval ${id} not found.` }, { status: 404 });
  return approval;
}

/** What an agent sees of an approval: no other member's details. */
export function approvalView(approval: ApprovalRequest) {
  return {
    id: approval.id,
    class: approval.class,
    tier: approval.tier,
    status: approval.status,
    summary: approval.summary,
    payload: approval.payload,
    created_at: approval.created_at,
    expires_at: approval.expires_at,
    resolved_at: approval.resolved_at,
    reason: approval.reason,
    execution: approval.execution,
    supersedes: approval.supersedes,
  };
}

/** Konductor tools that settle something for the team: `konductor.destructive`. */
export const DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set([
  "resolve_decision",
  "delete_asset",
  "delete_asset_variation",
  "memory_forget",
]);

async function policyActive(): Promise<boolean> {
  try {
    if (readInstanceSettings().mode !== "server") return false;
  } catch {
    return false;
  }
  return isAuthenticationRequired().catch(() => false);
}

/**
 * On a server, an instance session's destructive tool call becomes a deferred
 * approval instead of running: the host runs exactly these arguments once someone
 * approves. Member-hosted (delegated) tokens never hold these capabilities, and
 * people's own tokens are not agents, so only session-bound identities are gated.
 */
export async function gateToolCall(toolName: string, args: Record<string, unknown>, ctx: CallContext, cwd: string): Promise<void> {
  if (!DESTRUCTIVE_TOOLS.has(toolName)) return;
  const identity = ctx.identity;
  if (identity.kind !== "internal" || !identity.session_id) return;
  if (!(await policyActive())) return;
  const session = await getSession(identity.session_id);
  if (!session) return;
  const config = await readConfig(cwd).catch(() => null);
  const verdict = classifyAction(config?.agent_policy, {
    class: "konductor.destructive",
    profile_id: session.profile_id,
    requester_user_id: session.owner_user_id,
  });
  if (verdict.tier === "T0") return;
  if (verdict.tier === "T3") throw new ToolAccessError(`Konductor's policy does not allow ${toolName} for agents in this project.`);
  const approval = await createApproval({
    project_id: identity.project_id,
    session_id: session.id,
    run_id: session.active_run_id,
    class: "konductor.destructive",
    tier: verdict.tier,
    origin: "tool_call",
    requested_by: { kind: "agent", user_id: null, token_id: identity.token_id, on_behalf_of_user_id: session.owner_user_id, label: identity.label },
    on_behalf_of_user_id: session.owner_user_id,
    summary: `${toolName} ${JSON.stringify(args).slice(0, 160)}`,
    payload: { tool: toolName, args },
    expiry_hours: verdict.expiry_hours,
  });
  await appendEvents(session.id, session.active_run_id, [{
    type: "approval.requested", approval_id: approval.id, class: approval.class, tier: approval.tier, summary: approval.summary, delivery: "deferred",
  }], approval.requested_by).catch(() => {});
  await updateSession(session.id, { waiting_approval: true }).catch(() => {});
  throw new ToolError({
    error: `Approval ${approval.id} requested: ${toolName} needs someone's approval on this server. Continue with other work; Konductor runs it and tells you once it is approved.`,
    approval_id: approval.id,
    status: "pending",
  }, { status: 202 });
}
