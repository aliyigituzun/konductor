import type {
  AccessTokenKind,
  AssetLibrary,
  AssetVariation,
  Decision,
  KonductorConfig,
  ManagedAsset,
  MemoryDigest,
  MemoryEntry,
  MemorySearch,
  MemoryWrite,
  Session,
  SessionEvent,
  SessionStatus,
  StatusSnapshot,
  TokenPermission,
  UpdateEntry,
} from "@konductor/schema";

/**
 * Run attribution for one MCP session. Locally it comes from the environment a
 * host-launched agent was started with and is bound to the token; on the host it is
 * derived from the bearer token alone.
 */
export interface McpRunContext {
  run_id: string | null;
  profile_id: string | null;
  feature_item_ids: string[];
  feature_item_id: string | null;
  /** To-dos this run was launched to complete; features are context for them. */
  todo_ids: string[];
  todo_id: string | null;
  source: "dashboard" | "cli";
}

/** The authenticated identity behind a tool call, as the backend resolved it. */
export interface CallIdentity {
  token_id: string;
  kind: AccessTokenKind;
  label: string;
  agent_profile_id: string | null;
  project_id: string;
  permissions: TokenPermission[];
  /** Instance session a session-bound internal token belongs to. */
  session_id?: string | null;
  /** The person the token acts for (R1). */
  on_behalf_of_user_id?: string | null;
  /**
   * No token: `konductor mcp serve` on a local-only home, acting as the machine's
   * operator. `token_id` is then not a real token id and audits record no token.
   */
  local_operator?: boolean;
}

/**
 * What a backend resolved for one authorized call: who is calling and the trusted
 * run context. `LocalBackend` stamps it onto writes; `RemoteBackend` ignores it
 * because the host derives its own from the bearer token.
 */
export interface CallContext {
  identity: CallIdentity;
  run: McpRunContext;
}

/** The authorization facts a backend needs about one tool. */
export interface ToolAuthorization {
  name: string;
  permission: TokenPermission | null;
  /** Asset tools also need the project's asset policy to allow this identity. */
  assets: boolean;
  /**
   * The tool answers without a backend data call (`get_status_schema`,
   * `get_run_context`), so a remote backend must ask the host to authorize it.
   */
  local: boolean;
}

/**
 * A tool-level failure whose JSON body goes back to the agent verbatim with
 * `isError: true`. `compact` keeps the historical single-line formatting a few
 * errors used.
 */
export class ToolError extends Error {
  readonly body: Record<string, unknown>;
  readonly compact: boolean;
  readonly status: number;

  constructor(body: Record<string, unknown> | string, options: { compact?: boolean; status?: number } = {}) {
    const normalized = typeof body === "string" ? { error: body } : body;
    super(typeof normalized["error"] === "string" ? normalized["error"] : "Tool call failed.");
    this.name = "ToolError";
    this.body = normalized;
    this.compact = options.compact ?? false;
    this.status = options.status ?? 400;
  }
}

/** The caller may not run this tool (token, grant, capability, policy, or rate limit). */
export class ToolAccessError extends ToolError {
  constructor(message: string, status = 403) {
    super({ error: message }, { status });
    this.name = "ToolAccessError";
  }
}

export type CurrentStatus = { status: StatusSnapshot; recent_updates: UpdateEntry[] };

export type WriteStatusResult = {
  success: true;
  written_to: string;
  reported_at: string;
  run_context: McpRunContext;
};

export type WriteUpdateInput = {
  message?: string;
  kind?: string;
  subject?: string;
  action?: string;
  phase_id?: string;
  session_id?: string;
};

export type TodoInput = {
  title?: string;
  description?: string;
  status?: string;
  related_feature_item_ids?: string[];
  related_phase_ids?: string[];
  related_asset_ids?: string[];
  feature_item_id?: string | null;
  imminent?: boolean;
  requires_manual_check?: boolean;
  check_notes?: string;
};

export type DecisionFilter = { status?: "open" | "resolved"; feature_item_id?: string };

export type DecisionInput = {
  id?: string;
  title?: string;
  question?: string;
  context?: string;
  impact?: "low" | "medium" | "high";
  kind?: "options" | "open_ended";
  problem?: string;
  options?: Array<{
    id?: string;
    title?: string;
    description?: string;
    consequences?: string;
    creates_features?: Array<{ title?: string; description?: string; category_id?: string; phase_ids?: string[] }>;
  }>;
  feature_item_ids?: string[];
};

export type DecisionResolution = { option_id?: string; answer?: string; rationale?: string };

/** An upload is a project path locally; a remote client sends the bytes instead. */
export type AssetSource = {
  source_project_path?: string;
  content_base64?: string;
  file_name?: string;
  variation_name?: string;
  media_type?: string;
  used?: boolean;
};

export type AssetRequestInput = { bucket_id?: string; name?: string; note?: string; phase_ids?: unknown };
export type CreateAssetInput = AssetSource & { bucket_id?: string; name?: string; metadata?: Record<string, unknown> };
export type AssetMetadataUpdate = {
  target_type?: "asset" | "category";
  target_id?: string;
  description?: string;
  tags?: string[];
  fields?: Record<string, string>;
  expose_to_agents?: boolean;
};

/** Asset operations; null on a backend when asset management is out of reach. */
export interface AssetBackend {
  context(ctx: CallContext): Promise<AssetLibrary & { requests: unknown[] }>;
  request(input: AssetRequestInput, ctx: CallContext): Promise<{ asset: ManagedAsset; request: unknown }>;
  create(input: CreateAssetInput, ctx: CallContext): Promise<ManagedAsset>;
  addVariation(assetId: string, input: AssetSource, ctx: CallContext): Promise<AssetVariation>;
  setVariationUsed(assetId: string, variationId: string, used: boolean, ctx: CallContext): Promise<unknown>;
  deleteVariation(assetId: string, variationId: string, ctx: CallContext): Promise<void>;
  delete(assetId: string, ctx: CallContext): Promise<void>;
  updateMetadata(input: AssetMetadataUpdate, ctx: CallContext): Promise<unknown>;
}

/** Project memory; a backend without `memory` exposes no memory tools. */
export interface MemoryBackend {
  search(query: MemorySearch, ctx: CallContext): Promise<MemoryEntry[]>;
  get(id: string, ctx: CallContext): Promise<MemoryEntry | null>;
  write(input: MemoryWrite, ctx: CallContext): Promise<MemoryEntry>;
  forget(id: string, reason: string | null, ctx: CallContext): Promise<void>;
  /** Store a new digest version; only the consolidation identity may call it. */
  writeDigest?(body: string, entryIds: string[], ctx: CallContext): Promise<MemoryDigest>;
}

export type SessionListFilter = { status?: SessionStatus[]; limit?: number };
export type SessionEventsQuery = { after?: number; limit?: number; types?: string[] };

/** Agent-facing approvals: ask for a boundary action, read a request's state. */
export interface ApprovalBackend {
  request(input: unknown, ctx: CallContext): Promise<unknown>;
  status(id: string, ctx: CallContext): Promise<unknown>;
}

/** Read-only view of the project's sessions for agents. */
export interface SessionBackend {
  list(filter: SessionListFilter, ctx: CallContext): Promise<Session[]>;
  events(sessionId: string, query: SessionEventsQuery, ctx: CallContext): Promise<SessionEvent[]>;
}

/**
 * Everything the MCP tool registry needs from where project state lives.
 *
 * `LocalBackend` reads and writes the checkout and the host SQLite directly (what
 * `konductor mcp serve` always did, and what the host uses behind `/agent/v1/*` and
 * `/mcp`). `RemoteBackend` sends the same calls to a host's `/agent/v1/*` API with a
 * bearer token; the host repeats every check, so a tampered client gains nothing.
 */
export interface Backend {
  readonly kind: "local" | "remote";
  projectId(): string;
  /**
   * Authenticate and authorize one tool call: token grant, capability, expiry,
   * revocation, asset policy, rate limit, and audit. Throws `ToolAccessError`.
   */
  authorize(tool: ToolAuthorization): Promise<CallContext>;
  getConfig(ctx?: CallContext): Promise<KonductorConfig | null>;
  getStatus(ctx: CallContext): Promise<CurrentStatus | null>;
  getProjectContext(ctx: CallContext): Promise<Record<string, unknown>>;
  /** Validates `payload` as a StatusSnapshot (`ToolError` with field errors). */
  writeStatus(payload: unknown, ctx: CallContext): Promise<WriteStatusResult>;
  writeUpdate(input: WriteUpdateInput, ctx: CallContext): Promise<{ id: string; at: string }>;
  createTodo(input: TodoInput, ctx: CallContext): Promise<unknown>;
  updateTodo(id: string, input: TodoInput, ctx: CallContext): Promise<unknown>;
  listDecisions(filter: DecisionFilter, ctx: CallContext): Promise<Decision[]>;
  createDecision(input: DecisionInput, ctx: CallContext): Promise<Decision>;
  resolveDecision(id: string, resolution: DecisionResolution, ctx: CallContext): Promise<Decision>;
  assets: AssetBackend | null;
  memory?: MemoryBackend;
  /** The Usage module's monthly report (`usage_report`). */
  usageReport?(period: string | null, ctx: CallContext): Promise<unknown>;
  sessions?: SessionBackend;
  approvals?: ApprovalBackend;
  /** The project checkout a local backend reads (policy and config). */
  workdir?(): string;
  /** Agent profile of the identity this backend was opened with, when known up front. */
  callerProfileId?(): string | null;
}
