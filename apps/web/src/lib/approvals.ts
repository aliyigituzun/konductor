import type { AgentPolicySettings, ApprovalGrantScope, ApprovalRequest, ApprovalStatus } from "@konductor/schema";
import { SESSION_REQUIRED_EVENT } from "./registry.js";
import { apiErrorFromResponse, apiFetch } from "./errors.js";

/** Client for approvals, the agent policy, and offboarding. */

async function request<T>(input: string, init: RequestInit | undefined, fallback: string): Promise<T> {
  const res = await apiFetch(input, init);
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!res.ok) {
    const error = apiErrorFromResponse(res.status, parsed, fallback);
    if (res.status === 401 && error.code === "SESSION_REQUIRED") window.dispatchEvent(new Event(SESSION_REQUIRED_EVENT));
    throw error;
  }
  return parsed as T;
}

function send<T>(method: string, path: string, body: unknown, fallback: string): Promise<T> {
  return request<T>(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, fallback);
}

export async function listApprovals(filter: { project_id?: string; session_id?: string; status?: ApprovalStatus } = {}): Promise<ApprovalRequest[]> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
  const query = params.toString();
  return (await request<{ approvals: ApprovalRequest[] }>(`/api/approvals${query ? `?${query}` : ""}`, undefined, "Failed to load approvals")).approvals;
}

export interface ApprovalDetail {
  approval: ApprovalRequest;
  can_resolve: boolean;
  self: boolean;
  reason: string | null;
}

export function fetchApproval(id: string): Promise<ApprovalDetail> {
  return request<ApprovalDetail>(`/api/approvals/${encodeURIComponent(id)}`, undefined, "Failed to load the approval");
}

export function resolveApproval(id: string, input: { decision: "approve" | "deny"; grant_scope?: ApprovalGrantScope; reason?: string }): Promise<ApprovalRequest> {
  return send<ApprovalRequest>("POST", `/api/approvals/${encodeURIComponent(id)}/resolve`, input, "Failed to resolve the approval");
}

export function fetchAgentPolicy(projectId: string): Promise<AgentPolicySettings> {
  return request<AgentPolicySettings>(`/api/projects/${encodeURIComponent(projectId)}/agent-policy`, undefined, "Failed to load the agent policy");
}

export function saveAgentPolicy(projectId: string, policy: AgentPolicySettings): Promise<AgentPolicySettings> {
  return send<AgentPolicySettings>("PUT", `/api/projects/${encodeURIComponent(projectId)}/agent-policy`, policy, "Failed to save the agent policy");
}

export function pushSessionBranch(sessionId: string): Promise<ApprovalRequest> {
  return send<ApprovalRequest>("POST", `/api/sessions/${encodeURIComponent(sessionId)}/push`, {}, "Failed to push the branch");
}
