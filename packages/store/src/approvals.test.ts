import { afterEach, beforeEach, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-approvals-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const STORE_INDEX = fileURLToPath(new URL("./index.ts", import.meta.url));

// Approvals, tokens, and users are global state: each case runs in a child with
// its own KONDUCTOR_HOME.
async function worker(code: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(STORE_INDEX)};
    import { expect } from "bun:test";
    const agent = { kind: "agent", user_id: null, token_id: null, on_behalf_of_user_id: "u1", label: "agent" };
    const request = (patch = {}) => ({
      project_id: "p1", session_id: "s1", class: "git.push.branch", tier: "T2", origin: "request_action",
      requested_by: agent, on_behalf_of_user_id: "u1", summary: "Push", payload: { branch: "b", commit: "abc" },
      expiry_hours: 24, ...patch,
    });
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("an approval resolves once, and execution is claimed once", async () => {
  await worker(`
    const created = await store.createApproval(request());
    expect(created.id.startsWith("apr_")).toBe(true);
    expect(created.status).toBe("pending");
    expect(created.payload_hash).toBe(store.payloadHash({ commit: "abc", branch: "b" }));
    const approved = await store.resolveApprovalRecord(created.id, { status: "approved", resolved_by_user_id: "u2", resolved_by_label: "Bea" });
    expect(approved.status).toBe("approved");
    await expect(store.resolveApprovalRecord(created.id, { status: "denied" })).rejects.toThrow();
    expect((await store.listApprovedUnexecuted()).map((item) => item.id)).toEqual([created.id]);
    expect(await store.claimApprovalExecution(created.id)).not.toBeNull();
    expect(await store.claimApprovalExecution(created.id)).toBeNull();
  `);
});

test("expired requests are listed, and harness grants are consumed by hash", async () => {
  await worker(`
    const old = await store.createApproval(request({ expiry_hours: 0.0000001 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await store.listExpiredApprovals()).map((item) => item.id)).toContain(old.id);

    const payload = { tool_name: "Bash", input: { command: "curl x" } };
    const prompt = await store.createApproval(request({ class: "network.egress", tier: "T1", origin: "harness_prompt", payload }));
    expect(await store.consumeHarnessGrant("s1", store.payloadHash(payload))).toBeNull();
    await store.resolveApprovalRecord(prompt.id, { status: "approved", grant_scope: "once" });
    expect(await store.consumeHarnessGrant("s1", store.payloadHash(payload))).not.toBeNull();
    expect(await store.consumeHarnessGrant("s1", store.payloadHash(payload))).toBeNull();

    const budget = await store.createApproval(request({ class: "spend.over_budget", origin: "budget", payload: {} }));
    expect(await store.hasSessionGrant("s1", "spend.over_budget")).toBe(false);
    await store.resolveApprovalRecord(budget.id, { status: "approved", grant_scope: "session" });
    expect(await store.hasSessionGrant("s1", "spend.over_budget")).toBe(true);
  `);
});

test("a branch has one holder at a time", async () => {
  await worker(`
    expect((await store.acquireBranchLease("p1", "agent/x", "s1")).ok).toBe(true);
    expect((await store.acquireBranchLease("p1", "agent/x", "s1")).ok).toBe(true);
    const taken = await store.acquireBranchLease("p1", "agent/x", "s2");
    expect(taken.ok).toBe(false);
    expect(taken.holder.session_id).toBe("s1");
    await store.releaseBranchLeases("s1");
    expect((await store.acquireBranchLease("p1", "agent/x", "s2")).ok).toBe(true);
  `);
});

test("a member's token is bounded by their current permissions (R1)", async () => {
  await worker(`
    await store.createAuthUser({ scope_type: "project", scope_id: "project", display_name: "Admin", email: "a@example.test", password: "correct horse battery staple" });
    const state = await store.createAuthUser({
      scope_type: "project", scope_id: "project", display_name: "Mo", email: "m@example.test", password: "correct horse battery staple", role: "member",
      permission_sets: [{ id: crypto.randomUUID(), name: "Docs", permissions: ["assets.upload"], project_ids: ["p1"] }],
    });
    const member = state.users.find((user) => user.email === "m@example.test");
    const issued = await store.createAccessToken({
      kind: "external", name: "CLI", created_by: "user:" + member.id, on_behalf_of_user_id: member.id,
      grants: [{ project_id: "p1", role: "operator" }],
    });
    const identity = await store.authenticateAccessToken(issued.token, "p1", "status.write");
    expect(identity.on_behalf_of_user_id).toBe(member.id);
    expect(identity.permissions).not.toContain("runs.launch");
    expect(identity.permissions).not.toContain("decisions.resolve");
    await expect(store.authenticateAccessToken(issued.token, "p1", "runs.launch")).rejects.toThrow();

    await store.setAuthUserStatus({ scope_type: "project", scope_id: "project", user_id: member.id, status: "disabled" });
    await expect(store.authenticateAccessToken(issued.token, "p1", "status.write")).rejects.toThrow();
  `);
});

test("offboarding revokes tokens, cancels requests, and hands sessions over", async () => {
  await worker(`
    const base = { project_id: "p1", profile_id: "claude", adapter_id: "claude_code", title: "Work", transport: "claude_agent_sdk" };
    const session = await store.createSession({ ...base, owner_user_id: "u1" });
    const token = await store.createAccessToken({ kind: "external", name: "CLI", created_by: "user:u1", on_behalf_of_user_id: "u1", grants: [{ project_id: "p1", role: "observer" }] });
    const pending = await store.createApproval(request({ session_id: session.id }));
    const result = await store.offboardUserRecords("u1", { user_id: "admin", label: "Admin" });
    expect(result.revoked_tokens).toBeGreaterThanOrEqual(1);
    expect(result.cancelled_approvals.map((item) => item.id)).toEqual([pending.id]);
    expect((await store.getApproval(pending.id)).status).toBe("cancelled");
    expect((await store.getSession(session.id)).owner_user_id).toBe("admin");
    await expect(store.authenticateAccessToken(token.token, "p1", "status.read")).rejects.toThrow();
  `);
});
