import { removeChatLinksForUser } from "./persistent-agents.js";
import type { ApprovalRequest, Session } from "@konductor/schema";
import { listApprovals, resolveApprovalRecord } from "./approvals.js";
import { recordTokenAuditEvent, revokeSessionTokens, revokeUserTokens } from "./access-tokens.js";
import { listSessionsOwnedBy, updateSession } from "./sessions.js";

/**
 * The record side of offboarding a member (R6): their tokens are revoked, their
 * pending approval requests cancelled, and their sessions reassigned to the
 * administrator doing it, who then decides whether to stop or continue them. The
 * host pauses live sessions before calling this; with the host stopped nothing is
 * live, so the records are all there is. `user_id` is null when the last user of a
 * scope leaves: their sessions then have no owner.
 */
export async function offboardUserRecords(userId: string, admin: { user_id: string | null; label: string }): Promise<{
  sessions: Session[];
  revoked_tokens: number;
  cancelled_approvals: ApprovalRequest[];
}> {
  const revoked = await revokeUserTokens(userId, admin.user_id ? `user:${admin.user_id}` : "local_operator", "The member was offboarded.");
  const sessions: Session[] = [];
  for (const session of await listSessionsOwnedBy(userId)) {
    await revokeSessionTokens(session.id, "The session's owner was offboarded.");
    if (session.status === "archived") continue;
    const updated = await updateSession(session.id, { owner_user_id: admin.user_id });
    if (updated) sessions.push(updated);
  }
  // Their chat accounts stop speaking for them at once.
  await removeChatLinksForUser(userId).catch(() => 0);
  const cancelled: ApprovalRequest[] = [];
  for (const approval of await listApprovals({ status: "pending", limit: 1000 })) {
    if (approval.on_behalf_of_user_id !== userId) continue;
    const done = await resolveApprovalRecord(approval.id, { status: "cancelled", reason: "The requester was offboarded." }).catch(() => null);
    if (done) cancelled.push(done);
  }
  await recordTokenAuditEvent({
    actor_token_id: null,
    actor_kind: "local_operator",
    actor_label: admin.label,
    project_id: null,
    agent_profile_id: null,
    action: "user.offboarded",
    permission: null,
    outcome: "allowed",
    target: userId,
    metadata: { reassigned_sessions: sessions.map((session) => session.id), revoked_tokens: revoked, cancelled_approvals: cancelled.map((item) => item.id) },
  }).catch(() => {});
  return { sessions, revoked_tokens: revoked, cancelled_approvals: cancelled };
}
