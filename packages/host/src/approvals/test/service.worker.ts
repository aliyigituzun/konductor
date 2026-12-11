/**
 * ApprovalService scenarios in an isolated KONDUCTOR_HOME (the parent sets it):
 * approver rights, separation of duties, and the "always" rule path. Prints JSON.
 */
import * as store from "@konductor/store";
import { ApprovalService } from "../service.js";
import type { SessionSupervisor } from "../../sessions/supervisor.js";

const out: Record<string, unknown> = {};
const sent: string[] = [];
const badge: Record<string, boolean> = {};
const supervisor = {
  setWaitingApproval: async (id: string, waiting: boolean) => { badge[id] = waiting; },
  liveBySession: () => null,
  send: async (_id: string, text: string) => { sent.push(text); return { session: null, resumed: false }; },
} as unknown as SessionSupervisor;

const service = new ApprovalService({
  environments: {} as never,
  headCommit: async () => "abcdef1",
  startPreview: async () => ({ id: "pv", port: null }),
});
service.attach(supervisor);

const scope = { scope_type: "project" as const, scope_id: "project" };
await store.createAuthUser({ ...scope, display_name: "Ada", email: "ada@example.test", password: "correct horse battery staple" });
const set = (permissions: string[]) => [{ id: crypto.randomUUID(), name: "Set", permissions, project_ids: ["p1"] }];
await store.createAuthUser({ ...scope, display_name: "Mo", email: "mo@example.test", password: "correct horse battery staple", role: "member", permission_sets: set(["agents.remote.use", "agents.remote.approve"]) as never });
const state = await store.createAuthUser({ ...scope, display_name: "Lu", email: "lu@example.test", password: "correct horse battery staple", role: "member", permission_sets: set(["agents.remote.use"]) as never });
await store.setAuthenticationEnabled("project", "project", true);
const user = (email: string) => state.users.find((entry) => entry.email === email)!;
const ada = user("ada@example.test");
const mo = user("mo@example.test");
const lu = user("lu@example.test");

const session = await store.createSession({ project_id: "p1", profile_id: "claude", adapter_id: "claude_code", title: "Work", transport: "claude_agent_sdk", owner_user_id: mo.id });
const agent = { kind: "agent" as const, user_id: null, token_id: null, on_behalf_of_user_id: mo.id, label: "agent" };
const request = () => store.createApproval({
  project_id: "p1", session_id: session.id, class: "external.write", tier: "T2", origin: "tool_call",
  requested_by: agent, on_behalf_of_user_id: mo.id, summary: "Post", payload: { tool: "none", args: {} }, expiry_hours: 24,
});

const first = await request();
out["lu"] = await service.authority(first, await store.getAuthUser(lu.id));
out["mo_self"] = await service.authority(first, await store.getAuthUser(mo.id));
out["ada_self_flag"] = await service.authority(first, await store.getAuthUser(ada.id));
try {
  await service.resolve(first.id, { decision: "approve", user_id: mo.id });
  out["mo_resolve"] = "allowed";
} catch (error) {
  out["mo_resolve"] = (error as { code?: string }).code;
}
const denied = await service.resolve(first.id, { decision: "deny", user_id: ada.id, reason: "Not now" });
out["denied"] = { status: denied.status, by: denied.resolved_by_user_id, reason: denied.reason };
out["badge_after"] = badge[session.id];

const ownByAdmin = await store.createApproval({
  project_id: "p1", session_id: session.id, class: "external.write", tier: "T2", origin: "tool_call",
  requested_by: agent, on_behalf_of_user_id: ada.id, summary: "Own", payload: {}, expiry_hours: 24,
});
const self = await service.resolve(ownByAdmin.id, { decision: "approve", user_id: ada.id });
out["admin_self"] = { status: self.status, self_approved: self.self_approved };

console.log(JSON.stringify(out));
process.exit(0);
