import {
  TOKEN_PERMISSIONS,
  AssetMetadataSchema,
  type MemorySearch,
  type MemoryWrite,
  StatusSnapshotSchema,
  TODO_STATUSES,
  type TodoItem,
  type TodoStatus,
  UpdateActionSchema,
  UpdateSubjectSchema,
  type KonductorConfig,
} from "@konductor/schema";
import {
  addAssetVariation,
  appendUpdate,
  authenticateAccessToken,
  createAssetRequest,
  createDecision,
  createManagedAsset,
  createTodo,
  deleteAssetVariation,
  deleteManagedAsset,
  diffStatusSnapshots,
  importantProjectPaths,
  incrementRunCounters,
  listDecisions,
  listOpenAssetRequests,
  readAgentAssetContext,
  readConfig,
  readStatus,
  readTodo,
  readUpdates,
  recordTokenAuditEvent,
  repoLocal,
  resolveDecision,
  setAssetVariationUsed,
  updateAssetBucketMetadata,
  updateManagedAssetMetadata,
  updateTodo,
  writeStatus,
  archiveMemory,
  getMemory,
  searchMemory,
  writeMemory,
  writeDigest,
  appendEvents,
  getSession,
  listEvents,
  listSessions,
  readGlobalRunSummary,
  usagePeriod,
  usageReport,
  type AssetUploadInput,
  type AuthenticatedToken,
} from "@konductor/store";
import {
  attemptedActorKind,
  authenticationFailure,
  bindMcpRunContext,
  hostRunContext,
  identityCanUseAssets,
} from "./run-context.js";
import type { RateLimiter } from "./rate-limit.js";
import { approvalStatus, approvalView, parseActionRequest, requestAction } from "./approvals.js";
import {
  ToolAccessError,
  ToolError,
  type ApprovalBackend,
  type AssetBackend,
  type AssetMetadataUpdate,
  type AssetRequestInput,
  type AssetSource,
  type Backend,
  type CallContext,
  type CallIdentity,
  type CreateAssetInput,
  type CurrentStatus,
  type DecisionFilter,
  type DecisionInput,
  type DecisionResolution,
  type McpRunContext,
  type MemoryBackend,
  type SessionBackend,
  type SessionEventsQuery,
  type SessionListFilter,
  type TodoInput,
  type ToolAuthorization,
  type WriteStatusResult,
  type WriteUpdateInput,
} from "./types.js";

const STATUS_ERROR = `status must be ${TODO_STATUSES.join(", ")}`;

/**
 * Agents may flag a to-do for a manual check but never clear the flag, and a
 * flagged to-do is closed by a human: the agent stops at `awaiting_check`, saying
 * what to verify. The errors are the guidance, so they name the way forward.
 */
function manualCheckError(a: TodoInput, existing: TodoItem | null): string | null {
  if (a.requires_manual_check === false && existing?.requires_manual_check) {
    return "Only a person can drop the manual check from this to-do.";
  }
  const flagged = a.requires_manual_check ?? existing?.requires_manual_check ?? false;
  if (a.status === "done" && flagged) {
    return "This to-do needs a manual check: set status awaiting_check with check_notes saying what a person should verify. A person closes it.";
  }
  if (a.status === "awaiting_check" && !(a.check_notes?.trim() || existing?.check_notes)) {
    return "awaiting_check needs check_notes saying what a person should verify.";
  }
  return null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Store failures become tool errors, as the inline handlers always reported them. */
/** Stand-in `token_id` for the tokenless local operator; never stored as a token. */
export const LOCAL_OPERATOR_TOKEN_ID = "local-operator";

function auditActorFields(identity: CallIdentity) {
  return identity.local_operator
    ? { actor_token_id: null, actor_kind: "local_operator" as const, actor_label: identity.label }
    : { actor_token_id: identity.token_id, actor_kind: identity.kind, actor_label: identity.label };
}

async function asToolError<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError({ error: message(error) });
  }
}

function invalidTodoFields(a: TodoInput): boolean {
  return (a.description !== undefined && typeof a.description !== "string")
    || (a.imminent !== undefined && typeof a.imminent !== "boolean")
    || (a.requires_manual_check !== undefined && typeof a.requires_manual_check !== "boolean")
    || (a.check_notes !== undefined && typeof a.check_notes !== "string")
    || (a.feature_item_id !== undefined && a.feature_item_id !== null && typeof a.feature_item_id !== "string")
    || [a.related_feature_item_ids, a.related_phase_ids, a.related_asset_ids]
      .some((ids) => ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")));
}

function uploadInput(source: AssetSource): AssetUploadInput {
  const common = {
    ...(source.variation_name ? { variation_name: source.variation_name } : {}),
    ...(source.media_type ? { media_type: source.media_type } : {}),
    ...(typeof source.used === "boolean" ? { used: source.used } : {}),
  };
  if (source.content_base64 !== undefined) {
    return { file_name: source.file_name ?? source.source_project_path ?? "asset.bin", content_base64: source.content_base64, ...common };
  }
  if (!source.source_project_path) throw new ToolError({ error: "source_project_path is required" });
  return { file_name: source.source_project_path, source_project_path: source.source_project_path, ...common };
}

export type LocalBackendOptions = {
  cwd: string;
  projectId: string;
  /** The raw access token; every protected call re-authenticates it. */
  token: string;
  identity: CallIdentity;
  run: McpRunContext;
  /** Optional per-token write limiter (the host sets one; the stdio CLI does not). */
  limiter?: RateLimiter;
  /** Extra audit metadata, e.g. which transport carried the call. */
  auditMetadata?: Record<string, unknown>;
};

/**
 * The backend that owns the files: the project checkout plus host SQLite.
 *
 * `konductor mcp serve` uses it in local mode; the host uses it behind `/agent/v1/*`
 * and `/mcp`. Tool handlers never touch the store directly.
 */
export class LocalBackend implements Backend {
  readonly kind = "local" as const;
  readonly assets: AssetBackend;
  readonly memory: MemoryBackend;
  readonly sessions: SessionBackend;
  readonly approvals: ApprovalBackend;
  private readonly options: LocalBackendOptions;

  constructor(options: LocalBackendOptions) {
    this.options = options;
    this.assets = new LocalAssets(this);
    this.memory = new LocalMemory(this);
    this.sessions = new LocalSessions(this);
    this.approvals = {
      request: async (input, ctx) => {
        if (ctx.identity.local_operator) {
          throw new ToolError({
            error: "Action requests go through the host and need an access token. " +
              "Set KONDUCTOR_ACCESS_TOKEN (see `konductor tokens create`) to use them.",
          }, { status: 401 });
        }
        return approvalView(await requestAction(this.options.token, ctx.identity, parseActionRequest(input)));
      },
      status: async (id, ctx) => approvalView(await approvalStatus(id, ctx)),
    };
  }

  workdir(): string {
    return this.options.cwd;
  }

  callerProfileId(): string | null {
    return this.options.identity.agent_profile_id;
  }

  /** The same authenticated session against another checkout (the host resolves it after auth). */
  withCwd(cwd: string): LocalBackend {
    return new LocalBackend({ ...this.options, cwd });
  }

  get cwd(): string {
    return this.options.cwd;
  }

  /** The raw bearer, for forwarding an action request to the host's agent API. */
  get token(): string {
    return this.options.token;
  }

  projectId(): string {
    return this.options.projectId;
  }

  /** Startup identity (no use recorded) and the trusted run context. */
  get session(): CallContext {
    return { identity: this.options.identity, run: this.options.run };
  }

  /**
   * Authenticate a token for an MCP session in this project. Failures are audited
   * as `mcp.authenticate` and rethrown.
   *
   * `requestedRun` is the caller's claimed run context (the stdio CLI's environment);
   * omit it on the host, where the context comes from the token alone.
   */
  static async open(options: {
    cwd: string;
    projectId: string;
    token: string;
    requestedRun?: McpRunContext;
    limiter?: RateLimiter;
    auditMetadata?: Record<string, unknown>;
  }): Promise<LocalBackend> {
    const { cwd, projectId, token } = options;
    let identity: AuthenticatedToken;
    try {
      identity = await authenticateAccessToken(token, projectId, undefined, { record_use: false });
    } catch (error) {
      const failure = authenticationFailure(error);
      await recordTokenAuditEvent({
        actor_token_id: failure.actor?.token_id ?? null,
        actor_kind: failure.actor?.kind ?? attemptedActorKind(token),
        actor_label: failure.actor?.label ?? "unrecognized-token",
        project_id: projectId,
        agent_profile_id: failure.actor?.agent_profile_id ?? null,
        action: "mcp.authenticate",
        permission: null,
        outcome: "denied",
        target: "mcp-session",
        metadata: { reason: failure.reason, ...options.auditMetadata },
      }).catch(() => {});
      throw error;
    }
    let run: McpRunContext;
    try {
      run = options.requestedRun ? bindMcpRunContext(options.requestedRun, identity) : hostRunContext(identity);
    } catch (error) {
      await recordTokenAuditEvent({
        actor_token_id: identity.token_id,
        actor_kind: identity.kind,
        actor_label: identity.label,
        project_id: projectId,
        agent_profile_id: identity.agent_profile_id,
        action: "mcp.authenticate",
        permission: null,
        outcome: "denied",
        target: "mcp-session",
        metadata: { reason: "profile_mismatch", ...options.auditMetadata },
      }).catch(() => {});
      throw error;
    }
    return new LocalBackend({
      cwd,
      projectId,
      token,
      identity,
      run,
      ...(options.limiter ? { limiter: options.limiter } : {}),
      ...(options.auditMetadata ? { auditMetadata: options.auditMetadata } : {}),
    });
  }

  /**
   * A tokenless session for `konductor mcp serve` on a local-only home (loopback,
   * no sign-in), where whoever runs the CLI already owns every project on the
   * machine. It acts as the local operator; `author` names it in updates, decisions,
   * memory, and the audit log. The caller decides whether tokenless access is allowed.
   */
  static async openLocalOperator(options: {
    cwd: string;
    projectId: string;
    author: string | null;
  }): Promise<LocalBackend> {
    const identity: CallIdentity = {
      token_id: LOCAL_OPERATOR_TOKEN_ID,
      kind: "external",
      label: options.author?.trim() || "Local operator",
      agent_profile_id: null,
      project_id: options.projectId,
      permissions: [...TOKEN_PERMISSIONS],
      session_id: null,
      on_behalf_of_user_id: null,
      local_operator: true,
    };
    await recordTokenAuditEvent({
      ...auditActorFields(identity),
      project_id: options.projectId,
      agent_profile_id: null,
      action: "mcp.authenticate",
      permission: null,
      outcome: "allowed",
      target: "mcp-session",
      metadata: { tokenless: true },
    }).catch(() => {});
    return new LocalBackend({
      cwd: options.cwd,
      projectId: options.projectId,
      token: "",
      identity,
      run: hostRunContext(identity),
    });
  }

  private audit(identity: CallIdentity, tool: ToolAuthorization, outcome: "allowed" | "denied", extra: Record<string, unknown> = {}) {
    return recordTokenAuditEvent({
      ...auditActorFields(identity),
      project_id: this.options.projectId,
      agent_profile_id: identity.agent_profile_id,
      action: `mcp.${tool.name}`,
      permission: tool.permission,
      outcome,
      target: tool.name,
      metadata: { ...extra, run_id: this.options.run.run_id, ...this.options.auditMetadata },
    });
  }

  async authorize(tool: ToolAuthorization): Promise<CallContext> {
    const { token, projectId } = this.options;
    let identity: CallIdentity = this.options.identity;
    if (!tool.permission) return { identity, run: this.options.run };
    if (identity.local_operator) {
      if (tool.assets) {
        const access = await this.assetAccess(identity);
        if (!access.allowed) {
          await this.audit(identity, tool, "denied", { reason: "asset_policy" });
          throw new ToolAccessError(access.reason ?? "Asset management is not available.");
        }
      }
      await this.audit(identity, tool, "allowed");
      return { identity, run: this.options.run };
    }
    try {
      identity = await authenticateAccessToken(token, projectId, tool.permission);
    } catch (error) {
      const failure = authenticationFailure(error);
      await recordTokenAuditEvent({
        actor_token_id: failure.actor?.token_id ?? null,
        actor_kind: failure.actor?.kind ?? attemptedActorKind(token),
        actor_label: failure.actor?.label ?? "unrecognized-token",
        project_id: projectId,
        agent_profile_id: failure.actor?.agent_profile_id ?? null,
        action: `mcp.${tool.name}`,
        permission: tool.permission,
        outcome: "denied",
        target: tool.name,
        metadata: { reason: failure.reason, run_id: this.options.run.run_id, ...this.options.auditMetadata },
      }).catch(() => {});
      throw new ToolAccessError(failure.message, failure.reason === "permission_denied" ? 403 : 401);
    }
    if (this.options.limiter) {
      const verdict = this.options.limiter.take(identity.token_id, tool.permission);
      if (!verdict.allowed) {
        await this.audit(identity, tool, "denied", { reason: "rate_limited" }).catch(() => {});
        throw new ToolAccessError(`Rate limit reached; retry in ${verdict.retry_after_seconds}s.`, 429);
      }
    }
    if (tool.assets) {
      const access = await this.assetAccess(identity);
      if (!access.allowed) {
        await this.audit(identity, tool, "denied", { reason: "asset_policy" });
        throw new ToolAccessError(access.reason ?? "Asset management is not available.");
      }
    }
    await this.audit(identity, tool, "allowed");
    return { identity, run: this.options.run };
  }

  async assetAccess(
    identity: CallIdentity,
    requireReadPermission = false,
  ): Promise<{ allowed: boolean; reason: string | null }> {
    const config = await readConfig(this.cwd);
    if (!config?.assets?.enabled) {
      return { allowed: false, reason: "Asset management is not enabled for this project." };
    }
    if (requireReadPermission && !identity.permissions.includes("assets.read")) {
      return { allowed: false, reason: "This identity does not have assets.read." };
    }
    if (!identityCanUseAssets(identity, config.assets.selected_profile_ids)) {
      return { allowed: false, reason: "This agent profile is not enabled for asset management." };
    }
    return { allowed: true, reason: null };
  }

  async getConfig(_ctx?: CallContext): Promise<KonductorConfig | null> {
    return readConfig(this.cwd);
  }

  async usageReport(period: string | null, _ctx?: CallContext): Promise<unknown> {
    const config = await readConfig(this.cwd);
    return usageReport(this.projectId(), config?.agent_policy.budgets.project_monthly_usd ?? null, period ?? usagePeriod());
  }

  async getStatus(_ctx?: CallContext): Promise<CurrentStatus | null> {
    const snap = await readStatus(this.cwd);
    if (!snap) return null;
    const allUpdates = await readUpdates(this.cwd);
    return { status: snap, recent_updates: allUpdates.slice(-20) };
  }

  /**
   * Only what a run brief lacks. The brief already carries the selected to-dos,
   * features and their decisions; config and pack text are left out because every
   * later request in the session would read them again.
   */
  async getProjectContext(ctx: CallContext): Promise<Record<string, unknown>> {
    const cwd = this.cwd;
    const [config, access, decisions] = await Promise.all([
      readConfig(cwd),
      this.assetAccess(ctx.identity, true),
      listDecisions(cwd),
    ]);
    const assetContext = access.allowed
      ? await readAgentAssetContext(cwd)
      : { enabled: false, reason: access.reason };
    return {
      project: { id: config?.project_id ?? null, name: config?.project_name ?? null, default_branch: config?.default_branch ?? null },
      run_context: ctx.run,
      important_paths: importantProjectPaths(cwd),
      open_decisions: decisions
        .filter((decision) => decision.status === "open")
        .map((decision) => ({ id: decision.id, title: decision.title, question: decision.question, feature_item_ids: decision.feature_item_ids })),
      prompt_packs: (config?.agents?.prompt_packs ?? []).map((pack) => ({ id: pack.id, title: pack.title, description: pack.description ?? null })),
      asset_context: assetContext,
    };
  }

  /** Counts feed entries against the run, when there is one. */
  async countUpdates(ctx: CallContext, updates = 1): Promise<void> {
    if (ctx.run.run_id) await incrementRunCounters(this.cwd, ctx.run.run_id, { updates });
  }

  async writeUpdate(a: WriteUpdateInput, ctx: CallContext): Promise<{ id: string; at: string }> {
    if (!a.message) throw new ToolError({ error: "Missing message field" }, { compact: true });
    const subject = UpdateSubjectSchema.safeParse(a.subject);
    const action = UpdateActionSchema.safeParse(a.action);
    const entry = await appendUpdate(this.cwd, {
      kind: (a.kind === "milestone" ? "milestone" : "brief"),
      ...(subject.success ? { subject: subject.data } : {}),
      ...(action.success ? { action: action.data } : {}),
      message: a.message,
      agent: ctx.identity.label,
      session_id: a.session_id ?? null,
      phase_id: a.phase_id ?? null,
      run_id: ctx.run.run_id,
      profile_id: ctx.run.profile_id,
      feature_item_id: ctx.run.feature_item_id,
      source: ctx.run.source,
    });
    await this.countUpdates(ctx);
    return { id: entry.id, at: entry.at };
  }

  async writeStatus(payload: unknown, ctx: CallContext): Promise<WriteStatusResult> {
    const cwd = this.cwd;
    const trusted = ctx.run;
    const label = ctx.identity.label;
    if (!payload) throw new ToolError({ error: "Missing payload field" }, { compact: true });
    const result = StatusSnapshotSchema.safeParse(payload);
    if (!result.success) {
      throw new ToolError({
        error: "Validation failed",
        field_errors: result.error.errors.map((e) => ({ path: e.path.join("."), message: e.message })),
      });
    }

    const { run: _callerSuppliedRun, ...validatedSnapshot } = result.data;
    const snapshot = {
      ...validatedSnapshot,
      schema_version: "0.2.0" as const,
      ...(trusted.run_id && trusted.profile_id
        ? { run: {
            run_id: trusted.run_id,
            profile_id: trusted.profile_id,
            feature_item_ids: trusted.feature_item_ids,
            feature_item_id: trusted.feature_item_id,
            todo_ids: trusted.todo_ids,
            todo_id: trusted.todo_id,
            source: trusted.source,
          } }
        : {}),
    };

    const previous = await readStatus(cwd);
    await writeStatus(cwd, snapshot);
    // A snapshot write is the only way agents change features, so derive the
    // per-feature feed entries from the diff; the summary milestone below stays
    // as the agent's own account of the write.
    const runContext = { run_id: trusted.run_id, profile_id: trusted.profile_id, source: trusted.source };
    let written = 0;
    for (const draft of diffStatusSnapshots(previous, snapshot)) {
      await appendUpdate(cwd, { ...draft, agent: label, ...runContext });
      written += 1;
    }
    // Older agents still raise decisions through the snapshot; mirror them into the
    // decisions table so the dashboard sees one list. Existing ids are left alone.
    const knownDecisionIds = new Set((await listDecisions(cwd)).map((decision) => decision.id));
    for (const legacy of snapshot.issues.decisions_needed) {
      if (!knownDecisionIds.has(legacy.id)) {
        await appendUpdate(cwd, {
          kind: "milestone",
          subject: "decision",
          action: "created",
          message: `Raised decision "${legacy.summary}".`,
          agent: label,
          ...runContext,
          feature_item_id: trusted.feature_item_id,
        });
        written += 1;
      }
      await createDecision(cwd, {
        id: legacy.id,
        title: legacy.summary.length > 80 ? `${legacy.summary.slice(0, 77).trimEnd()}…` : legacy.summary,
        question: legacy.summary,
        impact: legacy.impact,
        owner: legacy.owner ?? label,
        options: [],
        feature_item_ids: trusted.feature_item_id ? [trusted.feature_item_id] : [],
        source: "agent",
        run_id: trusted.run_id,
      }).catch(() => {});
    }
    await appendUpdate(cwd, {
      kind: "milestone",
      subject: "agent",
      action: "edited",
      message: snapshot.status.summary,
      agent: label,
      session_id: snapshot.agent.session_id ?? null,
      phase_id: snapshot.status.current_phase_id ?? null,
      run_id: trusted.run_id,
      profile_id: trusted.profile_id,
      feature_item_id: trusted.feature_item_id,
      source: trusted.source,
    });
    if (trusted.run_id) {
      await incrementRunCounters(cwd, trusted.run_id, {
        updates: written + 1,
        status_writes: 1,
        last_status_at: snapshot.report.reported_at,
      });
    }
    return {
      success: true,
      written_to: repoLocal(cwd).currentStatus,
      reported_at: snapshot.report.reported_at,
      run_context: trusted,
    };
  }

  async createTodo(a: TodoInput, ctx: CallContext): Promise<unknown> {
    if (!a.title?.trim()) throw new ToolError({ error: "title is required" });
    if (a.status !== undefined && !TODO_STATUSES.includes(a.status as TodoStatus)) {
      throw new ToolError({ error: STATUS_ERROR });
    }
    if (invalidTodoFields(a)) throw new ToolError({ error: "To-do fields are invalid" });
    const checkError = manualCheckError(a, null);
    if (checkError) throw new ToolError({ error: checkError });
    const title = a.title.trim();
    return asToolError(async () => {
      const todo = await createTodo(this.cwd, {
        title,
        status: (a.status ?? "todo") as TodoStatus,
        related_feature_item_ids: a.related_feature_item_ids ?? [],
        related_phase_ids: a.related_phase_ids ?? [],
        related_asset_ids: a.related_asset_ids ?? [],
        feature_item_id: a.feature_item_id ?? null,
        creates_feature: false,
        imminent: a.imminent ?? false,
        // Waiting on a check implies the to-do needs one.
        requires_manual_check: a.requires_manual_check === true || a.status === "awaiting_check",
        ...(a.check_notes?.trim() ? { check_notes: a.check_notes.trim() } : {}),
        ...(a.description?.trim() ? { description: a.description.trim() } : {}),
      });
      await appendUpdate(this.cwd, {
        kind: "milestone",
        subject: "todo",
        action: "created",
        message: `To-do added "${todo.title}"`,
        agent: ctx.identity.label,
        run_id: ctx.run.run_id,
        profile_id: ctx.run.profile_id,
        feature_item_id: todo.feature_item_id ?? ctx.run.feature_item_id,
        source: ctx.run.source,
      });
      await this.countUpdates(ctx);
      return todo;
    });
  }

  async updateTodo(id: string, a: TodoInput, ctx: CallContext): Promise<unknown> {
    if (!id.trim()) throw new ToolError({ error: "id is required" });
    if (a.title !== undefined && !a.title.trim()) throw new ToolError({ error: "title cannot be empty" });
    if (a.status !== undefined && !TODO_STATUSES.includes(a.status as TodoStatus)) {
      throw new ToolError({ error: STATUS_ERROR });
    }
    if (invalidTodoFields(a)) throw new ToolError({ error: "To-do fields are invalid" });
    const existing = await readTodo(this.cwd, id.trim());
    if (!existing) throw new ToolError({ error: `To-do ${id.trim()} not found` }, { status: 404 });
    const checkError = manualCheckError(a, existing);
    if (checkError) throw new ToolError({ error: checkError });
    return asToolError(async () => {
      const todo = await updateTodo(this.cwd, existing.id, {
        ...(a.title === undefined ? {} : { title: a.title.trim() }),
        ...(a.description === undefined ? {} : { description: a.description.trim() || undefined }),
        ...(a.status === undefined ? {} : { status: a.status as TodoStatus }),
        ...(a.related_feature_item_ids === undefined ? {} : { related_feature_item_ids: a.related_feature_item_ids }),
        ...(a.related_phase_ids === undefined ? {} : { related_phase_ids: a.related_phase_ids }),
        ...(a.related_asset_ids === undefined ? {} : { related_asset_ids: a.related_asset_ids }),
        ...(a.feature_item_id === undefined ? {} : { feature_item_id: a.feature_item_id }),
        ...(a.imminent === undefined ? {} : { imminent: a.imminent }),
        ...(a.requires_manual_check || a.status === "awaiting_check" ? { requires_manual_check: true } : {}),
        ...(a.check_notes === undefined ? {} : { check_notes: a.check_notes.trim() || undefined }),
      });
      const action = todo.status === existing.status
        ? "edited"
        : todo.status === "done" ? "success" : todo.status === "blocked" ? "failure" : "edited";
      await appendUpdate(this.cwd, {
        kind: "brief",
        subject: "todo",
        action,
        message: todo.status === existing.status
          ? `To-do "${todo.title}" updated`
          : `To-do "${todo.title}" marked ${todo.status}`,
        agent: ctx.identity.label,
        run_id: ctx.run.run_id,
        profile_id: ctx.run.profile_id,
        feature_item_id: todo.feature_item_id ?? ctx.run.feature_item_id,
        source: ctx.run.source,
      });
      await this.countUpdates(ctx);
      return todo;
    });
  }

  async listDecisions(a: DecisionFilter) {
    return (await listDecisions(this.cwd)).filter((decision) =>
      (!a.status || decision.status === a.status)
      && (!a.feature_item_id || decision.feature_item_ids.includes(a.feature_item_id)),
    );
  }

  async createDecision(a: DecisionInput, ctx: CallContext) {
    const cwd = this.cwd;
    const kind = a.kind ?? "options";
    if (kind !== "options" && kind !== "open_ended") throw new ToolError({ error: "kind must be options or open_ended" });
    if (!a.title?.trim() || !a.question?.trim() || !a.impact) {
      throw new ToolError({ error: "title, question, and impact are required" });
    }
    if (kind === "open_ended" && !a.problem?.trim()) throw new ToolError({ error: "open_ended decisions need a problem" });
    if (kind === "options" && !Array.isArray(a.options)) throw new ToolError({ error: "options are required unless kind is open_ended" });
    const inputOptions = kind === "options" ? a.options ?? [] : [];
    const snap = await readStatus(cwd);
    const knownFeatures = new Set((snap?.features ?? []).flatMap((category) => category.items.map((item) => item.id)));
    const knownCategories = new Set((snap?.features ?? []).map((category) => category.id));
    const featureIds = a.feature_item_ids ?? (ctx.run.feature_item_id ? [ctx.run.feature_item_id] : []);
    const unknownFeature = featureIds.find((id) => !knownFeatures.has(id));
    if (unknownFeature) throw new ToolError({ error: `Unknown feature item: ${unknownFeature}` });
    const optionIds = new Set<string>();
    const options: Array<{ id: string; title: string; description?: string; consequences?: string; creates_features: Array<{ title: string; description?: string; category_id: string; phase_ids: string[] }> }> = [];
    for (const [index, option] of inputOptions.entries()) {
      const title = option.title?.trim();
      if (!title) throw new ToolError({ error: `Option ${index + 1} needs a title` });
      const root = (option.id?.trim() || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")) || "option";
      let id = root;
      for (let n = 2; optionIds.has(id); n += 1) id = `${root}-${n}`;
      optionIds.add(id);
      const drafts = [];
      for (const draft of option.creates_features ?? []) {
        if (!draft.title?.trim() || !draft.category_id) {
          throw new ToolError({ error: `Option "${title}": each created feature needs a title and category_id` });
        }
        if (!knownCategories.has(draft.category_id)) {
          throw new ToolError({ error: `Unknown feature category: ${draft.category_id}` });
        }
        drafts.push({
          title: draft.title.trim(),
          ...(draft.description ? { description: draft.description } : {}),
          category_id: draft.category_id,
          phase_ids: draft.phase_ids ?? [],
        });
      }
      options.push({
        id,
        title,
        ...(option.description ? { description: option.description } : {}),
        ...(option.consequences ? { consequences: option.consequences } : {}),
        creates_features: drafts,
      });
    }
    const title = a.title.trim();
    const question = a.question.trim();
    const impact = a.impact;
    return asToolError(async () => {
      const decision = await createDecision(cwd, {
        ...(a.id?.trim() ? { id: a.id.trim() } : {}),
        title,
        question,
        ...(a.context ? { context: a.context } : {}),
        kind,
        ...(kind === "open_ended" ? { problem: a.problem!.trim() } : {}),
        impact,
        owner: ctx.identity.label,
        options,
        feature_item_ids: featureIds,
        source: "agent",
        run_id: ctx.run.run_id,
      });
      await appendUpdate(cwd, {
        kind: "milestone",
        subject: "decision",
        action: "created",
        message: `Raised decision "${decision.title}" (${decision.kind === "open_ended" ? "open-ended" : `${decision.options.length} options`}).`,
        agent: ctx.identity.label,
        run_id: ctx.run.run_id,
        profile_id: ctx.run.profile_id,
        feature_item_id: decision.feature_item_ids[0] ?? ctx.run.feature_item_id,
        source: ctx.run.source,
      });
      await this.countUpdates(ctx);
      return decision;
    });
  }

  async resolveDecision(id: string, a: DecisionResolution, ctx: CallContext) {
    if (!id) throw new ToolError({ error: "id is required" });
    if (!a.option_id && !a.answer?.trim()) throw new ToolError({ error: "option_id (or answer for open-ended decisions) is required" });
    return asToolError(async () => {
      const decision = await resolveDecision(this.cwd, id, {
        option_id: a.option_id ?? null,
        ...(a.answer?.trim() ? { answer: a.answer.trim() } : {}),
        ...(a.rationale ? { rationale: a.rationale } : {}),
        resolved_by: ctx.identity.label,
      });
      const chosen = decision.options.find((option) => option.id === decision.outcome?.option_id);
      await appendUpdate(this.cwd, {
        kind: "milestone",
        subject: "decision",
        action: "success",
        message: `Decided "${decision.title}": ${decision.outcome?.answer ?? chosen?.title ?? a.option_id}.`,
        agent: ctx.identity.label,
        run_id: ctx.run.run_id,
        profile_id: ctx.run.profile_id,
        feature_item_id: decision.feature_item_ids[0] ?? ctx.run.feature_item_id,
        source: ctx.run.source,
      });
      await this.countUpdates(ctx);
      return decision;
    });
  }
}

class LocalAssets implements AssetBackend {
  constructor(private readonly backend: LocalBackend) {}

  private get cwd(): string {
    return this.backend.cwd;
  }

  private actor(ctx: CallContext) {
    return { kind: "agent" as const, run_id: ctx.run.run_id, profile_id: ctx.run.profile_id };
  }

  async context() {
    const [context, requests] = await Promise.all([readAgentAssetContext(this.cwd), listOpenAssetRequests(this.cwd)]);
    return { ...context, requests };
  }

  async request(a: AssetRequestInput, ctx: CallContext) {
    if (!a.bucket_id || !a.name?.trim()) throw new ToolError({ error: "bucket_id and name are required" });
    if (a.note !== undefined && typeof a.note !== "string") throw new ToolError({ error: "note must be text" });
    if (a.phase_ids !== undefined && (!Array.isArray(a.phase_ids) || a.phase_ids.some((id) => typeof id !== "string"))) {
      throw new ToolError({ error: "phase_ids must be a list of phase IDs" });
    }
    const phaseIds = [...new Set((a.phase_ids as string[] | undefined) ?? [])];
    if (phaseIds.length > 0) {
      const known = new Set(((await readStatus(this.cwd))?.feature_phases ?? []).map((phase) => phase.id));
      const missing = phaseIds.filter((id) => !known.has(id));
      if (missing.length > 0) throw new ToolError({ error: `Unknown phase: ${missing.join(", ")}` });
    }
    const bucketId = a.bucket_id;
    const name = a.name;
    return asToolError(async () => {
      const asset = await createManagedAsset(this.cwd, { bucket_id: bucketId, name }, this.actor(ctx));
      const request = await createAssetRequest(this.cwd, {
        asset_id: asset.id,
        asset_name: asset.name,
        phase_ids: phaseIds,
        ...(a.note ? { note: a.note } : {}),
      });
      await appendUpdate(this.cwd, {
        kind: "milestone",
        subject: "todo",
        action: "created",
        message: `Asset requested "${asset.name}"`,
        agent: ctx.identity.label,
        run_id: ctx.run.run_id,
        profile_id: ctx.run.profile_id,
        source: ctx.run.source,
      });
      await this.backend.countUpdates(ctx);
      return { asset, request };
    });
  }

  async create(a: CreateAssetInput, ctx: CallContext) {
    if (!a.bucket_id || !a.name || (!a.source_project_path && a.content_base64 === undefined)) {
      throw new ToolError({ error: "bucket_id, name, and source_project_path are required" });
    }
    const metadata = AssetMetadataSchema.safeParse(a.metadata ?? {});
    if (!metadata.success) {
      throw new ToolError({ error: "Asset metadata is invalid", details: metadata.error.errors });
    }
    const bucketId = a.bucket_id;
    const name = a.name;
    return asToolError(() => createManagedAsset(this.cwd, {
      bucket_id: bucketId,
      name,
      metadata: metadata.data,
      upload: uploadInput(a),
    }, this.actor(ctx)));
  }

  async addVariation(assetId: string, source: AssetSource, ctx: CallContext) {
    if (!assetId || (!source.source_project_path && source.content_base64 === undefined)) {
      throw new ToolError({ error: "asset_id and source_project_path are required" });
    }
    return asToolError(() => addAssetVariation(this.cwd, assetId, uploadInput(source), this.actor(ctx)));
  }

  async setVariationUsed(assetId: string, variationId: string, used: boolean) {
    return asToolError(() => setAssetVariationUsed(this.cwd, assetId, variationId, used));
  }

  async deleteVariation(assetId: string, variationId: string) {
    await asToolError(() => deleteAssetVariation(this.cwd, assetId, variationId));
  }

  async delete(assetId: string) {
    await asToolError(() => deleteManagedAsset(this.cwd, assetId));
  }

  async updateMetadata(a: AssetMetadataUpdate) {
    if (!a.target_type || !a.target_id || typeof a.expose_to_agents !== "boolean") {
      throw new ToolError({ error: "target_type, target_id, and expose_to_agents are required" });
    }
    const metadata = {
      description: a.description ?? "",
      tags: a.tags ?? [],
      fields: a.fields ?? {},
      expose_to_agents: a.expose_to_agents,
    };
    const targetId = a.target_id;
    return asToolError<unknown>(async () => a.target_type === "asset"
      ? updateManagedAssetMetadata(this.cwd, targetId, metadata)
      : updateAssetBucketMetadata(this.cwd, targetId, metadata));
  }
}

/**
 * Log a memory access on the calling run's session, so a session's timeline shows
 * what it read and wrote. Best effort: a run without a session logs nothing.
 */
async function logMemoryAccess(
  ctx: CallContext,
  action: "search" | "read" | "write" | "forget",
  entryIds: string[],
  query: string | null = null,
): Promise<void> {
  const runId = ctx.run.run_id;
  if (!runId) return;
  try {
    const run = await readGlobalRunSummary(runId);
    if (!run?.session_id) return;
    await appendEvents(run.session_id, runId, [{ type: "memory.accessed", action, entry_ids: entryIds, query }]);
  } catch {
    // Logging must never fail the tool call.
  }
}

/** Project memory in the project's SQLite, addressed by project id through the registry. */
class LocalMemory implements MemoryBackend {
  constructor(private readonly backend: LocalBackend) {}

  async search(query: MemorySearch, ctx: CallContext) {
    const entries = await asToolError(() => searchMemory(this.backend.projectId(), query));
    await logMemoryAccess(ctx, "search", entries.map((entry) => entry.id), query.query || null);
    return entries;
  }

  async get(id: string, ctx: CallContext) {
    const entry = await asToolError(() => getMemory(this.backend.projectId(), id));
    if (entry) await logMemoryAccess(ctx, "read", [entry.id]);
    return entry;
  }

  async write(input: MemoryWrite, ctx: CallContext) {
    let sessionId: string | null = null;
    if (ctx.run.run_id) sessionId = (await readGlobalRunSummary(ctx.run.run_id).catch(() => null))?.session_id ?? null;
    const entry = await asToolError(() => writeMemory(this.backend.projectId(), input, {
      session_id: sessionId,
      run_id: ctx.run.run_id,
      author: ctx.identity.label,
      author_user_id: ctx.identity.on_behalf_of_user_id ?? null,
    }));
    await logMemoryAccess(ctx, "write", [entry.id, ...input.supersedes]);
    return entry;
  }

  async forget(id: string, _reason: string | null, ctx: CallContext) {
    // The store archives without a reason; the call's audit event records who did it.
    const archived = await asToolError(() => archiveMemory(this.backend.projectId(), id));
    if (!archived) throw new ToolError({ error: `Memory entry ${id} not found` }, { status: 404 });
    await logMemoryAccess(ctx, "forget", [id]);
  }

  async writeDigest(body: string, entryIds: string[], ctx: CallContext) {
    let sessionId: string | null = null;
    if (ctx.run.run_id) sessionId = (await readGlobalRunSummary(ctx.run.run_id).catch(() => null))?.session_id ?? null;
    return asToolError(() => writeDigest(this.backend.projectId(), body, entryIds, sessionId));
  }
}

/**
 * Sessions an agent may read: those shared with the project, plus its own (a
 * private session's events reach only its owner, operators, and itself).
 */
class LocalSessions implements SessionBackend {
  constructor(private readonly backend: LocalBackend) {}

  private async ownSessionId(ctx: CallContext): Promise<string | null> {
    if (!ctx.run.run_id) return null;
    return (await readGlobalRunSummary(ctx.run.run_id).catch(() => null))?.session_id ?? null;
  }

  async list(filter: SessionListFilter, ctx: CallContext) {
    const own = await this.ownSessionId(ctx);
    const sessions = await listSessions(this.backend.projectId(), filter.status?.length ? { status: filter.status } : {});
    return sessions
      .filter((session) => session.visibility === "project" || session.id === own)
      .slice(0, filter.limit ?? 20);
  }

  async events(sessionId: string, query: SessionEventsQuery, ctx: CallContext) {
    const session = await getSession(sessionId);
    if (!session || session.project_id !== this.backend.projectId()
      || (session.visibility !== "project" && session.id !== await this.ownSessionId(ctx))) {
      throw new ToolError({ error: `Session ${sessionId} not found` }, { status: 404 });
    }
    return listEvents(sessionId, {
      after: query.after ?? 0,
      limit: query.limit ?? 100,
      ...(query.types?.length ? { types: query.types as never } : {}),
    });
  }
}
