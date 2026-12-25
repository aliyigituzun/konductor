import type {
  ActionClass,
  Actor,
  AgentProfile,
  AgentPolicySettings,
  ApprovalGrantScope,
  ApprovalProvenance,
  ApprovalRequest,
  AuthUser,
  EnvironmentKind,
  KonductorConfig,
  Session,
} from "@konductor/schema";
import {
  AgentPolicyRuleSchema,
  AgentPolicySettingsSchema,
  classifyAction,
  userProjectPermissions,
} from "@konductor/schema";
import {
  ApprovalStateError,
  acquireBranchLease,
  appendEvents,
  claimApprovalExecution,
  consumeHarnessGrant,
  createApproval,
  ensureSessionToken,
  getApproval,
  getAuthUser,
  getProject,
  getSession,
  hasSessionGrant,
  isAuthenticationRequired,
  listApprovals,
  listApprovedUnexecuted,
  listExpiredApprovals,
  patchApproval,
  payloadHash,
  readConfig,
  readInstanceSettings,
  recordTokenAuditEvent,
  resolveApprovalRecord,
  spendSince,
  writeConfig,
  type CreateApprovalInput,
} from "@konductor/store";
import { HostApiError } from "../errors.js";
import type { LaunchRunRequest } from "../sessions/launch-plan.js";
import type { LiveRun, PermissionRequested, SessionPolicy, SessionSupervisor } from "../sessions/supervisor.js";
import { classifyHarnessAction, isIsolatedEnvironment, protectedBranches } from "./classify.js";
import { executeApproval, type ExecutionResult, type ExecutorDeps } from "./executors.js";
import { boundIssueWrite } from "./github.js";

/**
 * Agent ownership and approvals for a server instance (AGENT_OWNERSHIP in the docs).
 *
 * Active only in server mode with authentication enabled: a local instance, or a
 * server nobody signs in to, has a single operator and keeps v2 behaviour. The
 * service is the supervisor's `SessionPolicy` (launch checks, harness prompts,
 * budgets, session identities) and owns every approval after creation:
 * resolution, expiry, execution, and the session's `waiting_approval` badge.
 */

const TICK_MS = 2000;

/** Raised by a launch that needs approval first; the route answers 202 with it. */
export class ApprovalRequiredError extends HostApiError {
  constructor(readonly approval: ApprovalRequest) {
    super(`This needs approval first (${approval.id}).`, { status: 202, code: "APPROVAL_REQUIRED", details: [approval.id] });
  }
}

export type ResolveInput = {
  decision: "approve" | "deny";
  /** The signed-in person resolving it; null only while authentication is off. */
  user_id: string | null;
  grant_scope?: ApprovalGrantScope | null;
  reason?: string | null;
};

export type ActionRequestInput = {
  class: ActionClass;
  summary?: string | null;
  payload?: Record<string, unknown>;
  provenance?: ApprovalProvenance[];
};

export type AgentIdentity = {
  token_id: string;
  label: string;
  session_id: string | null;
  on_behalf_of_user_id: string | null;
  project_id: string;
};

function deferredMessage(approval: ApprovalRequest): string {
  return `Approval ${approval.id} requested (${approval.summary}). Continue with other work or end your turn; Konductor will tell you when it is decided.`;
}

function startOfUtcDay(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function startOfUtcMonth(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function humanLabel(user: AuthUser | null): string | null {
  return user ? user.display_name || user.email : null;
}

export class ApprovalService implements SessionPolicy {
  private supervisor: SessionSupervisor | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** request id → approval id for inline (T1) harness prompts. */
  private readonly inline = new Map<string, { approvalId: string; timer: ReturnType<typeof setTimeout> | null }>();
  private ticking = false;

  constructor(private readonly deps: ExecutorDeps) {}

  attach(supervisor: SessionSupervisor): void {
    this.supervisor = supervisor;
  }

  private get sessions(): SessionSupervisor {
    if (!this.supervisor) throw new Error("ApprovalService is not attached to a supervisor.");
    return this.supervisor;
  }

  /** Server mode with sign-in: the only configuration that has members to keep apart. */
  async active(): Promise<boolean> {
    let mode: "local" | "server" = "local";
    try {
      mode = readInstanceSettings().mode;
    } catch {
      return false;
    }
    return mode === "server" && await isAuthenticationRequired().catch(() => false);
  }

  private async projectConfig(projectId: string): Promise<{ config: KonductorConfig | null; policy: AgentPolicySettings; repoPath: string | null }> {
    const entry = await getProject(projectId);
    const config = entry ? await readConfig(entry.repo_path) : null;
    return { config, policy: config?.agent_policy ?? AgentPolicySettingsSchema.parse({}), repoPath: entry?.repo_path ?? null };
  }

  // ---- lifecycle --------------------------------------------------------------

  /** After a restart no harness is waiting: inline requests become deferred. */
  async start(): Promise<void> {
    for (const approval of await listApprovals({ status: "pending", limit: 1000 })) {
      if (approval.delivery === "inline") {
        await patchApproval(approval.id, { delivery: "deferred" });
        if (approval.session_id) await this.refreshBadge(approval.session_id);
      }
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const entry of this.inline.values()) if (entry.timer) clearTimeout(entry.timer);
    this.inline.clear();
  }

  /** Expire overdue requests, then run approved ones that have not run yet. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const approval of await listExpiredApprovals()) {
        const expired = await resolveApprovalRecord(approval.id, { status: "expired", reason: "No decision before expiry." }).catch(() => null);
        if (expired) await this.afterResolution(expired, null);
      }
      for (const approval of await listApprovedUnexecuted()) await this.execute(approval.id);
    } catch (error) {
      process.stderr.write(`[konductor host] approval tick failed: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      this.ticking = false;
    }
  }

  // ---- creation -----------------------------------------------------------------

  private async create(input: Omit<CreateApprovalInput, "expiry_hours"> & { expiry_hours?: number }, expiryHours: number): Promise<ApprovalRequest> {
    const approval = await createApproval({ ...input, expiry_hours: input.expiry_hours ?? expiryHours });
    await recordTokenAuditEvent({
      actor_token_id: approval.requested_by.token_id,
      actor_kind: approval.requested_by.kind === "agent" ? "internal" : approval.requested_by.kind === "human" ? "local_operator" : "system",
      actor_label: approval.requested_by.label ?? approval.requested_by.kind,
      project_id: approval.project_id,
      agent_profile_id: null,
      action: "approval.created",
      permission: null,
      outcome: approval.status === "denied" ? "denied" : "allowed",
      target: approval.id,
      metadata: { class: approval.class, tier: approval.tier, origin: approval.origin, session_id: approval.session_id, status: approval.status },
    }).catch(() => {});
    if (approval.session_id && approval.status === "pending") {
      await appendEvents(approval.session_id, approval.run_id, [{
        type: "approval.requested",
        approval_id: approval.id,
        class: approval.class,
        tier: approval.tier,
        summary: approval.summary,
        delivery: approval.delivery,
      }], approval.requested_by).catch(() => {});
      await this.refreshBadge(approval.session_id);
    }
    return approval;
  }

  /** Keep the session's `waiting_approval` flag in step with its deferred requests. */
  async refreshBadge(sessionId: string): Promise<void> {
    const pending = await listApprovals({ session_id: sessionId, status: "pending" });
    await this.sessions.setWaitingApproval(sessionId, pending.some((approval) => approval.delivery === "deferred")).catch(() => {});
  }

  // ---- SessionPolicy -------------------------------------------------------------

  async beforeLaunch(input: { projectId: string; body: LaunchRunRequest; profile: AgentProfile; environmentKind: EnvironmentKind; config: KonductorConfig }): Promise<void> {
    if (!(await this.active())) return;
    const { projectId, body, profile, environmentKind, config } = input;
    const policy = config.agent_policy;
    const ownerId = body.owner_user_id ?? null;
    const owner = ownerId ? await getAuthUser(ownerId) : null;
    const isolated = isIsolatedEnvironment(environmentKind);
    if ((profile.permission_mode ?? "ask") === "bypass" && !isolated) {
      throw new HostApiError("Bypass permissions are only allowed in isolated environments on a server.", {
        status: 400,
        code: "BYPASS_REQUIRES_ISOLATION",
        hint: "Use a docker, sandbox, or managed environment, or switch the profile to ask.",
      });
    }
    const requester: Actor = body.actor ?? { kind: owner ? "human" : "system", user_id: ownerId, token_id: null, on_behalf_of_user_id: null, label: humanLabel(owner) };
    const launchPayload = { project_id: projectId, environment_kind: environmentKind, body: { ...body, actor: undefined } };

    if (!isolated) {
      if (owner && owner.role !== "admin" && !userProjectPermissions(owner, projectId).has("agents.remote.host_environments")) {
        throw new HostApiError(`Members launch only in isolated environments on a server; ${environmentKind} runs on the server itself.`, {
          status: 403,
          code: "ENVIRONMENT_NOT_ALLOWED",
          hint: "Pick a docker, sandbox, or managed environment.",
        });
      }
      const verdict = classifyAction(policy, { class: "environment.host", environment_kind: environmentKind, profile_id: profile.id, requester_user_id: ownerId });
      await this.gateLaunch(verdict, "environment.host", `Launch ${profile.title || profile.id} on the server (${environmentKind})`, launchPayload, requester, ownerId, projectId);
    }

    if ((body.provider && body.provider !== profile.provider) || (body.model && body.model !== profile.model)) {
      const verdict = classifyAction(policy, { class: "provider.escalate", environment_kind: environmentKind, profile_id: profile.id, requester_user_id: ownerId });
      await this.gateLaunch(verdict, "provider.escalate", `Launch with ${body.provider ?? profile.provider ?? "the default provider"} ${body.model ?? ""}`.trim(), launchPayload, requester, ownerId, projectId);
    }

    const reached = await this.budgetReached(projectId, null, ownerId, policy);
    if (reached) {
      throw new HostApiError(`${reached} New sessions wait until an administrator raises the budget.`, { status: 402, code: "BUDGET_REACHED" });
    }
  }

  private async gateLaunch(
    verdict: ReturnType<typeof classifyAction>,
    actionClass: ActionClass,
    summary: string,
    payload: Record<string, unknown>,
    requester: Actor,
    ownerId: string | null,
    projectId: string,
  ): Promise<void> {
    if (verdict.tier === "T0") return;
    if (verdict.tier === "T3") {
      throw new HostApiError(`Konductor's policy does not allow ${actionClass} here.`, { status: 403, code: "POLICY_DENIED" });
    }
    const approval = await this.create({
      project_id: projectId,
      class: actionClass,
      tier: verdict.tier,
      origin: "launch",
      requested_by: requester,
      on_behalf_of_user_id: ownerId,
      summary,
      payload,
    }, verdict.expiry_hours);
    throw new ApprovalRequiredError(approval);
  }

  async sessionIdentity(input: { projectId: string; profile: { id: string; title: string }; sessionId: string; ownerUserId: string | null }): Promise<{ token: string; profileId: string } | null> {
    if (!(await this.active())) return null;
    const issued = await ensureSessionToken({
      project_id: input.projectId,
      profile_id: input.profile.id,
      profile_title: input.profile.title,
      session_id: input.sessionId,
      on_behalf_of_user_id: input.ownerUserId,
    });
    return { token: issued.token, profileId: input.profile.id };
  }

  async onPermissionRequested(live: LiveRun, request: PermissionRequested): Promise<{ decision: "allow" | "deny"; message: string | null } | null> {
    if (!(await this.active())) return null;
    const session = await getSession(live.sessionId);
    if (!session) return null;
    const { config, policy } = await this.projectConfig(session.project_id);
    const environmentKind = live.environment?.record.kind ?? null;
    const action = classifyHarnessAction({
      tool_name: request.tool_name,
      tool_input: request.input,
      environment_kind: environmentKind,
      protected_branches: protectedBranches(config?.default_branch),
      session_branch: session.branch,
    });
    const payload = { tool_name: request.tool_name, input: request.input ?? null };
    // An approved deferred request for this exact call lets it through once.
    if (await consumeHarnessGrant(session.id, payloadHash(payload))) return { decision: "allow", message: null };
    const verdict = classifyAction(policy, {
      class: action.class,
      environment_kind: environmentKind,
      profile_id: session.profile_id,
      requester_user_id: session.owner_user_id,
      target: action.target,
    });
    if (verdict.tier === "T0") return { decision: "allow", message: null };
    const agent: Actor = { kind: "agent", user_id: null, token_id: null, on_behalf_of_user_id: session.owner_user_id, label: live.profile.title || live.profile.id };
    const summary = action.summary ?? request.summary;
    if (verdict.tier === "T3") {
      await this.create({
        project_id: session.project_id, session_id: session.id, run_id: live.runId, class: action.class, tier: "T3",
        origin: "harness_prompt", requested_by: agent, on_behalf_of_user_id: session.owner_user_id, summary, payload, status: "denied",
      }, verdict.expiry_hours);
      return { decision: "deny", message: `Konductor's policy never allows this (${action.class}). Do not retry it.` };
    }
    const approval = await this.create({
      project_id: session.project_id, session_id: session.id, run_id: live.runId, class: action.class, tier: verdict.tier,
      origin: "harness_prompt", delivery: verdict.tier === "T1" ? "inline" : "deferred",
      requested_by: agent, on_behalf_of_user_id: session.owner_user_id, summary, payload,
    }, verdict.expiry_hours);
    if (verdict.tier === "T2") return { decision: "deny", message: deferredMessage(approval) };
    // T1: the requester answers live; after the timeout the harness is released.
    const timer = setTimeout(() => void this.deferInline(live, request.request_id), policy.inline_timeout_seconds * 1000);
    this.inline.set(request.request_id, { approvalId: approval.id, timer });
    return null;
  }

  private async deferInline(live: LiveRun, requestId: string): Promise<void> {
    const entry = this.inline.get(requestId);
    if (!entry) return;
    this.inline.delete(requestId);
    const approval = await patchApproval(entry.approvalId, { delivery: "deferred" });
    if (!approval || approval.status !== "pending") return;
    if (approval.session_id) {
      await appendEvents(approval.session_id, live.runId, [{
        type: "approval.requested", approval_id: approval.id, class: approval.class, tier: approval.tier, summary: approval.summary, delivery: "deferred",
      }]).catch(() => {});
      await this.refreshBadge(approval.session_id);
    }
    if (live.pending.has(requestId)) {
      live.answeredBy.set(requestId, "konductor policy");
      await live.transport.respondPermission(requestId, "deny", null, deferredMessage(approval)).catch(() => {});
    }
  }

  async onPermissionAnswered(live: LiveRun, requestId: string, decision: "allow" | "deny", actor: Actor | null): Promise<void> {
    const entry = this.inline.get(requestId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.inline.delete(requestId);
    const resolved = await resolveApprovalRecord(entry.approvalId, {
      status: decision === "allow" ? "approved" : "denied",
      resolved_by_user_id: actor?.user_id ?? null,
      resolved_by_label: actor?.label ?? null,
      grant_scope: "once",
    }).catch(() => null);
    if (!resolved) return;
    // Answered while the harness waited: nothing left to run.
    const done = await patchApproval(resolved.id, {
      consumed_at: decision === "allow" ? new Date().toISOString() : null,
      execution: { ok: true, detail: "Answered inline.", at: new Date().toISOString() },
    });
    await this.afterResolution(done ?? resolved, actor, false);
    void live;
  }

  async onRunEnded(live: LiveRun, openRequestIds: string[]): Promise<void> {
    for (const requestId of openRequestIds) {
      const entry = this.inline.get(requestId);
      if (!entry) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.inline.delete(requestId);
      const approval = await patchApproval(entry.approvalId, { delivery: "deferred" });
      if (approval?.status === "pending" && approval.session_id) await this.refreshBadge(approval.session_id);
    }
    void live;
  }

  /** Budgets: per session, per member per UTC day, per project per UTC month. */
  private async budgetReached(projectId: string, session: Session | null, ownerId: string | null, policy: AgentPolicySettings): Promise<string | null> {
    const budgets = policy.budgets;
    if (session && budgets.session_usd !== null && (session.usage.cost_usd ?? 0) >= budgets.session_usd) {
      return `This session reached its $${budgets.session_usd} budget.`;
    }
    if (ownerId && budgets.member_daily_usd !== null && await spendSince({ owner_user_id: ownerId, since: startOfUtcDay() }) >= budgets.member_daily_usd) {
      return `The requester reached today's $${budgets.member_daily_usd} budget.`;
    }
    if (budgets.project_monthly_usd !== null && await spendSince({ project_id: projectId, since: startOfUtcMonth() }) >= budgets.project_monthly_usd) {
      return `The project reached this month's $${budgets.project_monthly_usd} budget.`;
    }
    return null;
  }

  async onUsage(live: LiveRun): Promise<string | null> {
    if (!(await this.active())) return null;
    const session = await getSession(live.sessionId);
    if (!session) return null;
    const { policy } = await this.projectConfig(session.project_id);
    const reached = await this.budgetReached(session.project_id, session, session.owner_user_id, policy);
    if (!reached || await hasSessionGrant(session.id, "spend.over_budget")) return null;
    const verdict = classifyAction(policy, { class: "spend.over_budget", profile_id: session.profile_id, requester_user_id: session.owner_user_id, cost_usd: session.usage.cost_usd });
    if (verdict.tier === "T0") return null;
    const open = await listApprovals({ session_id: session.id, status: "pending" });
    if (!open.some((approval) => approval.class === "spend.over_budget") && verdict.tier !== "T3") {
      await this.create({
        project_id: session.project_id, session_id: session.id, run_id: live.runId, class: "spend.over_budget", tier: verdict.tier,
        origin: "budget", requested_by: { kind: "system", user_id: null, token_id: null, on_behalf_of_user_id: session.owner_user_id, label: "Konductor" },
        on_behalf_of_user_id: session.owner_user_id, summary: `Continue past the budget: ${reached}`,
        payload: { session_id: session.id, reason: reached },
      }, verdict.expiry_hours);
    }
    return `${reached} Paused until the overrun is approved.`;
  }

  // ---- agent requests (request_action, gated tool calls) ---------------------------

  /**
   * `request_action` from an agent. Git pushes are bound to the session's branch and
   * current commit, so approving one approves exactly that push.
   */
  async requestAction(identity: AgentIdentity, input: ActionRequestInput, supersedes: string | null = null): Promise<ApprovalRequest> {
    const sessionId = identity.session_id;
    if (!sessionId) {
      throw new HostApiError("request_action is available to Konductor-launched sessions only.", { status: 400, code: "SESSION_REQUIRED" });
    }
    const session = await getSession(sessionId);
    if (!session || session.project_id !== identity.project_id) throw new HostApiError("Session not found.", { status: 404, code: "SESSION_NOT_FOUND" });
    const agent: Actor = { kind: "agent", user_id: null, token_id: identity.token_id, on_behalf_of_user_id: session.owner_user_id, label: identity.label };
    const bound = await this.boundAction(session, input);
    const { policy } = await this.projectConfig(session.project_id);
    const verdict = (await this.active())
      ? classifyAction(policy, { class: bound.class, environment_kind: null, profile_id: session.profile_id, requester_user_id: session.owner_user_id, target: bound.target })
      : { tier: "T0" as const, rule_id: null, expiry_hours: policy.expiry_hours };
    const base = {
      project_id: session.project_id, session_id: session.id, run_id: session.active_run_id, class: bound.class, tier: verdict.tier,
      origin: "request_action" as const, requested_by: agent, on_behalf_of_user_id: session.owner_user_id, summary: bound.summary,
      payload: bound.payload, provenance: input.provenance ?? [], supersedes,
    };
    if (verdict.tier === "T3") return this.create({ ...base, status: "denied" }, verdict.expiry_hours);
    // A local instance, or a T0 rule: approved by policy and run on the next tick.
    if (verdict.tier === "T0") return this.create({ ...base, status: "approved" }, verdict.expiry_hours);
    return this.create(base, verdict.expiry_hours);
  }

  /**
   * A person pushes the branch of a session they steer (the dashboard API checked
   * R4). People are not gated like agents, but the push still runs bound to the
   * current commit, and protected branches stay out of reach.
   */
  async pushForPerson(session: Session, userId: string | null): Promise<ApprovalRequest> {
    const user = userId ? await getAuthUser(userId) : null;
    const bound = await this.boundAction(session, { class: "git.push.branch" });
    if (bound.class === "git.push.protected") {
      throw new HostApiError("Konductor never pushes to the default branch; merge through a pull request.", { status: 403, code: "POLICY_DENIED" });
    }
    const { policy } = await this.projectConfig(session.project_id);
    const person: Actor = { kind: user ? "human" : "system", user_id: user?.id ?? null, token_id: null, on_behalf_of_user_id: null, label: humanLabel(user) ?? "operator" };
    const approval = await this.create({
      project_id: session.project_id, session_id: session.id, run_id: session.active_run_id, class: bound.class, tier: "T0",
      origin: "request_action", requested_by: person, on_behalf_of_user_id: user?.id ?? null, summary: bound.summary,
      payload: bound.payload, status: "approved",
    }, policy.expiry_hours);
    await this.execute(approval.id);
    return (await getApproval(approval.id)) ?? approval;
  }

  /** The exact payload a boundary action runs with: branch, commit, and lease for git. */
  private async boundAction(session: Session, input: ActionRequestInput): Promise<{ class: ActionClass; payload: Record<string, unknown>; target: string | null; summary: string }> {
    const { config } = await this.projectConfig(session.project_id);
    let actionClass = input.class;
    let payload: Record<string, unknown> = { ...(input.payload ?? {}) };
    let target: string | null = null;
    let summary = input.summary?.trim() || actionClass;

    if (actionClass === "git.push.branch" || actionClass === "git.pull_request") {
      const branch = session.branch;
      if (!branch) throw new HostApiError("This session has no branch of its own to push.", { status: 400, code: "BRANCH_REQUIRED" });
      if (protectedBranches(config?.default_branch).includes(branch)) actionClass = "git.push.protected";
      const commit = await this.deps.headCommit(session).catch(() => null);
      if (!commit) throw new HostApiError("Could not read the session's current commit.", { status: 400, code: "COMMIT_UNKNOWN" });
      const lease = await acquireBranchLease(session.project_id, branch, session.id);
      if (!lease.ok) {
        throw new HostApiError(`Branch ${branch} is held by session ${lease.holder.session_id}; fork or wait.`, { status: 409, code: "BRANCH_LEASED" });
      }
      target = branch;
      payload = actionClass === "git.pull_request"
        ? { branch, commit, base: typeof payload["base"] === "string" ? payload["base"] : config?.default_branch ?? "main", title: String(payload["title"] ?? session.title).slice(0, 200), body: String(payload["body"] ?? "").slice(0, 20_000) }
        : { remote: "origin", branch, commit };
      summary = actionClass === "git.pull_request" ? `Open a pull request from ${branch} (${commit.slice(0, 7)})` : `Push ${branch} at ${commit.slice(0, 7)} to origin`;
    } else if (actionClass === "review.publish") {
      const branch = typeof payload["branch"] === "string" ? payload["branch"] : session.branch;
      if (!branch) throw new HostApiError("Name the branch to preview.", { status: 400, code: "BRANCH_REQUIRED" });
      target = branch;
      payload = { branch };
      summary = `Start a customer preview of ${branch}`;
    } else if (actionClass === "external.write" && (payload["kind"] === "issue.comment" || payload["kind"] === "issue.update")) {
      const bound = await boundIssueWrite(session, payload);
      target = bound.target;
      payload = bound.payload;
      summary = bound.summary;
    } else {
      throw new HostApiError(`request_action handles git.push.branch, git.pull_request, review.publish, and external.write (issue.comment, issue.update), not ${actionClass}.`, { status: 400, code: "ACTION_UNSUPPORTED" });
    }
    return { class: actionClass, payload, target, summary };
  }

  // ---- resolution ------------------------------------------------------------------

  /** Whether `user` may resolve this request, and whether it would be a self-approval. */
  async authority(approval: ApprovalRequest, user: AuthUser | null): Promise<{ allowed: boolean; self: boolean; reason: string | null }> {
    if (!(await isAuthenticationRequired())) return { allowed: true, self: false, reason: null };
    if (!user || user.status === "disabled") return { allowed: false, self: false, reason: "Sign in to resolve approvals." };
    const held = userProjectPermissions(user, approval.project_id);
    const isAdmin = user.role === "admin";
    const self = approval.on_behalf_of_user_id !== null && approval.on_behalf_of_user_id === user.id;
    if (approval.class === "environment.host" && !isAdmin) {
      return { allowed: false, self, reason: "Only an administrator approves launches on the server's own checkout." };
    }
    if (approval.tier === "T1") {
      const session = approval.session_id ? await getSession(approval.session_id) : null;
      const steers = isAdmin || self || held.has("agents.remote.steer") || (session?.owner_user_id === user.id);
      return steers ? { allowed: true, self, reason: null } : { allowed: false, self, reason: "Only the requester or someone allowed to steer this session answers it." };
    }
    if (approval.tier === "T2") {
      if (!isAdmin && !held.has("agents.remote.approve")) return { allowed: false, self, reason: "You are not an approver on this project." };
      // Separation of duties: the requester never approves their own T2, except an
      // administrator, which is flagged in the audit log.
      if (self && !isAdmin) return { allowed: false, self, reason: "Someone other than the requester has to approve this." };
      return { allowed: true, self, reason: null };
    }
    return { allowed: false, self, reason: "This request cannot be approved." };
  }

  async resolve(id: string, input: ResolveInput): Promise<ApprovalRequest> {
    const approval = await getApproval(id);
    if (!approval) throw new HostApiError(`Approval ${id} not found.`, { status: 404, code: "APPROVAL_NOT_FOUND" });
    const user = input.user_id ? await getAuthUser(input.user_id) : null;
    const authority = await this.authority(approval, user);
    if (!authority.allowed) throw new HostApiError(authority.reason ?? "Not allowed.", { status: 403, code: "APPROVAL_FORBIDDEN" });
    let grant: ApprovalGrantScope = input.grant_scope ?? "once";
    if (input.decision === "approve") {
      if (grant === "session" && !["harness_prompt", "budget"].includes(approval.origin)) grant = "once";
      if (grant === "rule") {
        const canWritePolicy = !user || user.role === "admin" || userProjectPermissions(user, approval.project_id).has("agents.remote.policy.edit");
        if (!canWritePolicy) throw new HostApiError("Only someone who edits the policy can turn this into a rule.", { status: 403, code: "APPROVAL_FORBIDDEN" });
        const { policy } = await this.projectConfig(approval.project_id);
        const customer = approval.provenance.some((item) => item.source === "customer_review");
        if (customer && policy.forbid_rules_for_customer_work) {
          throw new HostApiError("Work that traces back to a customer review cannot become a standing rule.", { status: 400, code: "RULE_FORBIDDEN" });
        }
      }
    }
    let resolved: ApprovalRequest;
    try {
      resolved = await resolveApprovalRecord(id, {
        status: input.decision === "approve" ? "approved" : "denied",
        resolved_by_user_id: user?.id ?? null,
        resolved_by_label: humanLabel(user) ?? "operator",
        reason: input.reason ?? null,
        grant_scope: grant,
        self_approved: authority.self && input.decision === "approve",
      });
    } catch (error) {
      if (error instanceof ApprovalStateError) throw new HostApiError(error.message, { status: 409, code: error.code });
      throw error;
    }
    if (resolved.status === "approved" && grant === "rule") await this.writeRule(resolved, user);
    const actor: Actor | null = user ? { kind: "human", user_id: user.id, token_id: null, on_behalf_of_user_id: null, label: humanLabel(user) } : null;
    // An inline request answered from the approval queue while the harness still
    // waits on it: answer the waiting permission itself. A "retry" message would
    // sit behind the blocked tool call and the run would never continue.
    if (await this.answerInline(resolved, actor)) return (await getApproval(id)) ?? resolved;
    await this.afterResolution(resolved, actor);
    if (resolved.status === "approved") void this.execute(resolved.id);
    return (await getApproval(id)) ?? resolved;
  }

  private async answerInline(approval: ApprovalRequest, actor: Actor | null): Promise<boolean> {
    const found = [...this.inline.entries()].find(([, entry]) => entry.approvalId === approval.id);
    if (!found || !approval.session_id) return false;
    const [requestId, entry] = found;
    const live = this.sessions.liveBySession(approval.session_id);
    if (!live || !live.pending.has(requestId)) return false;
    if (entry.timer) clearTimeout(entry.timer);
    this.inline.delete(requestId);
    const decision = approval.status === "approved" ? "allow" : "deny";
    live.answeredBy.set(requestId, approval.resolved_by_label ?? actor?.label ?? "operator");
    await live.transport.respondPermission(requestId, decision, null, decision === "deny" && approval.reason ? approval.reason : undefined).catch(() => {});
    const done = await patchApproval(approval.id, {
      consumed_at: decision === "allow" ? new Date().toISOString() : null,
      execution: { ok: true, detail: "Answered inline.", at: new Date().toISOString() },
    });
    await this.afterResolution(done ?? approval, actor, false);
    return true;
  }

  /** "Always allow": prepend a rule matching this class, profile, and target. */
  private async writeRule(approval: ApprovalRequest, user: AuthUser | null): Promise<void> {
    const entry = await getProject(approval.project_id);
    const config = entry ? await readConfig(entry.repo_path) : null;
    if (!entry || !config) return;
    const session = approval.session_id ? await getSession(approval.session_id) : null;
    const rule = AgentPolicyRuleSchema.parse({
      id: `rule-${approval.id}`,
      classes: [approval.class],
      profile_ids: session ? [session.profile_id] : [],
      target: typeof approval.payload["branch"] === "string" ? approval.payload["branch"] : null,
      tier: "T0",
      note: `From ${approval.id}${user ? ` by ${humanLabel(user)}` : ""}`,
      created_by_approval_id: approval.id,
    });
    await writeConfig(entry.repo_path, { ...config, agent_policy: { ...config.agent_policy, rules: [rule, ...config.agent_policy.rules] } });
  }

  /** Cancel a pending request (offboarding, a session going away). */
  async cancel(id: string, reason: string): Promise<ApprovalRequest | null> {
    const cancelled = await resolveApprovalRecord(id, { status: "cancelled", reason }).catch(() => null);
    if (cancelled) await this.afterResolution(cancelled, null);
    return cancelled;
  }

  private async afterResolution(approval: ApprovalRequest, actor: Actor | null, notify = true): Promise<void> {
    await recordTokenAuditEvent({
      actor_token_id: null,
      actor_kind: actor ? "local_operator" : "system",
      actor_label: approval.resolved_by_label ?? actor?.label ?? "konductor",
      project_id: approval.project_id,
      agent_profile_id: null,
      action: "approval.resolved",
      permission: null,
      outcome: approval.status === "approved" ? "allowed" : "denied",
      target: approval.id,
      metadata: {
        status: approval.status, class: approval.class, tier: approval.tier, grant_scope: approval.grant_scope,
        self_approved: approval.self_approved, resolved_by_user_id: approval.resolved_by_user_id, session_id: approval.session_id,
      },
    }).catch(() => {});
    if (!approval.session_id) return;
    await appendEvents(approval.session_id, null, [{
      type: "approval.resolved", approval_id: approval.id, status: approval.status, by: approval.resolved_by_label, reason: approval.reason,
    }], actor).catch(() => {});
    await this.refreshBadge(approval.session_id);
    if (!notify || approval.status === "approved") return;
    // Tell a live agent its deferred request will not happen; never resume a session just for that.
    if (this.sessions.liveBySession(approval.session_id) && approval.delivery === "deferred" && approval.origin !== "launch") {
      await this.sessions.send(approval.session_id, `Approval ${approval.id} was ${approval.status}${approval.reason ? `: ${approval.reason}` : ""}. Do not retry ${approval.summary}.`, "konductor").catch(() => {});
    }
  }

  // ---- execution ---------------------------------------------------------------------

  async execute(id: string): Promise<void> {
    const claimed = await claimApprovalExecution(id);
    if (!claimed) return;
    let result: ExecutionResult;
    try {
      result = await executeApproval(claimed, { ...this.deps, supervisor: this.sessions, service: this });
    } catch (error) {
      result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    await patchApproval(id, { execution: { ok: result.ok, detail: result.detail.slice(0, 2000), at: new Date().toISOString(), session_id: result.session_id ?? null } });
    await recordTokenAuditEvent({
      actor_token_id: null, actor_kind: "system", actor_label: "konductor-approvals", project_id: claimed.project_id, agent_profile_id: null,
      action: "approval.executed", permission: null, outcome: result.ok ? "allowed" : "error", target: id,
      metadata: { class: claimed.class, detail: result.detail.slice(0, 500) },
    }).catch(() => {});
    if (!claimed.session_id) return;
    await appendEvents(claimed.session_id, null, [{ type: "approval.executed", approval_id: id, ok: result.ok, detail: result.detail.slice(0, 2000) }]).catch(() => {});
    if (claimed.origin === "request_action" || claimed.origin === "tool_call") {
      const text = result.superseded_by
        ? `Approval ${id} no longer matched the branch (new commits), so it was not run. A new request is open: ${result.superseded_by.id}.`
        : `Approval ${id} ${result.ok ? "ran" : "failed"}: ${result.detail}`;
      await this.sessions.send(claimed.session_id, text, "konductor").catch(() => {});
    }
  }

  /**
   * Exact binding: the approved payload no longer matches what would run (the
   * branch moved), so the approval is superseded and a fresh request opened.
   */
  async supersede(approval: ApprovalRequest, identity: AgentIdentity): Promise<ApprovalRequest> {
    await patchApproval(approval.id, { status: "superseded" });
    const payload = { ...approval.payload };
    delete payload["commit"];
    const actionClass = approval.class === "git.push.protected" ? "git.push.branch" : approval.class;
    return this.requestAction(identity, { class: actionClass, payload, provenance: approval.provenance }, approval.id);
  }
}
