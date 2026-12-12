import { readFile, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { KonductorConfig, MemoryDigest, Session, SessionEvent } from "@konductor/schema";
import { AGENT_API_PREFIX } from "./agent-api.js";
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

export type RemoteSession = {
  project_id: string;
  projects: string[];
  identity: CallIdentity;
  run_context: McpRunContext;
};

export type RemoteBackendOptions = {
  /** Host base URL, e.g. `https://konductor.example.com`. */
  url: string;
  token: string;
  /** Null asks the host to pick the token's only project. */
  projectId: string | null;
  /** Where `source_project_path` uploads are read from on this machine. */
  cwd?: string;
  fetch?: typeof fetch;
};

/**
 * The backend for an agent that is not on the host: every call is an HTTP request
 * to the host's `/agent/v1/*` API with the bearer token. The host authenticates,
 * authorizes, audits, and stamps attribution, so nothing here is trusted by it.
 */
export class RemoteBackend implements Backend {
  readonly kind = "remote" as const;
  readonly assets: AssetBackend;
  readonly memory: MemoryBackend;
  readonly sessions: SessionBackend;
  readonly approvals: ApprovalBackend;
  private readonly base: string;
  private readonly token: string;
  private readonly cwd: string;
  private readonly fetcher: typeof fetch;
  private session: RemoteSession;

  private constructor(options: RemoteBackendOptions, session: RemoteSession) {
    this.base = options.url.replace(/\/+$/, "");
    this.token = options.token;
    this.cwd = options.cwd ?? process.cwd();
    this.fetcher = options.fetch ?? fetch;
    this.session = session;
    this.assets = new RemoteAssets(this);
    this.memory = new RemoteMemory(this);
    this.sessions = new RemoteSessions(this);
    this.approvals = {
      request: async (input) => (await this.call<{ approval: unknown }>("POST", "/actions", input)).approval,
      status: async (id) => (await this.call<{ approval: unknown }>("GET", `/actions/${encodeURIComponent(id)}`)).approval,
    };
  }

  callerProfileId(): string | null {
    return this.session.identity.agent_profile_id;
  }

  /** Authenticate against the host and resolve the project. Throws on any denial. */
  static async connect(options: RemoteBackendOptions): Promise<RemoteBackend> {
    const base = options.url.replace(/\/+$/, "");
    const fetcher = options.fetch ?? fetch;
    const query = options.projectId ? `?project=${encodeURIComponent(options.projectId)}` : "";
    let response: Response;
    try {
      response = await fetcher(`${base}${AGENT_API_PREFIX}/session${query}`, {
        headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json" },
      });
    } catch (error) {
      throw new Error(`Could not reach the Konductor host at ${base}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const body = await response.json().catch(() => null) as (RemoteSession & { error?: string }) | null;
    if (!response.ok || !body || body.error) {
      throw new Error(body?.error ?? `The Konductor host refused the session (HTTP ${response.status}).`);
    }
    return new RemoteBackend(options, body);
  }

  get identity(): CallIdentity {
    return this.session.identity;
  }

  projectId(): string {
    return this.session.project_id;
  }

  /** @internal */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.base}${AGENT_API_PREFIX}/projects/${encodeURIComponent(this.projectId())}${path}`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ToolError({ error: `Could not reach the Konductor host: ${error instanceof Error ? error.message : String(error)}` }, { status: 503 });
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: text || `HTTP ${response.status}` };
    }
    if (!response.ok) {
      const errorBody = (parsed && typeof parsed === "object" ? parsed : { error: `HTTP ${response.status}` }) as Record<string, unknown>;
      const { compact, code: _code, ...rest } = errorBody;
      if (response.status === 401 || response.status === 403 || response.status === 429) {
        throw new ToolAccessError(String(rest["error"] ?? `HTTP ${response.status}`), response.status);
      }
      throw new ToolError(rest, { compact: compact === true, status: response.status });
    }
    return parsed as T;
  }

  async authorize(tool: ToolAuthorization): Promise<CallContext> {
    // Data calls are authorized by the host on the request itself. Tools that answer
    // without one ask the host explicitly, so revocation and audit still apply.
    if (tool.local) {
      const url = `${this.base}${AGENT_API_PREFIX}/projects/${encodeURIComponent(this.projectId())}/session?tool=${encodeURIComponent(tool.name)}`;
      const response = await this.fetcher(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" } })
        .catch((error: unknown) => {
          throw new ToolError({ error: `Could not reach the Konductor host: ${error instanceof Error ? error.message : String(error)}` }, { status: 503 });
        });
      const body = await response.json().catch(() => null) as (RemoteSession & { error?: string }) | null;
      if (!response.ok || !body || body.error) {
        throw new ToolAccessError(body?.error ?? `HTTP ${response.status}`, response.status);
      }
      this.session = body;
    }
    return { identity: this.session.identity, run: this.session.run_context };
  }

  async getConfig(_ctx?: CallContext): Promise<KonductorConfig | null> {
    return (await this.call<{ config: KonductorConfig | null }>("GET", "/config")).config;
  }

  async usageReport(period: string | null, _ctx?: CallContext): Promise<unknown> {
    return this.call("GET", `/usage/report${period ? `?period=${encodeURIComponent(period)}` : ""}`);
  }

  async getStatus(_ctx?: CallContext): Promise<CurrentStatus | null> {
    return (await this.call<{ current: CurrentStatus | null }>("GET", "/status")).current;
  }

  async getProjectContext(_ctx?: CallContext): Promise<Record<string, unknown>> {
    return this.call("GET", "/context");
  }

  async writeStatus(payload: unknown, _ctx?: CallContext): Promise<WriteStatusResult> {
    return this.call("PUT", "/status", payload);
  }

  async writeUpdate(input: WriteUpdateInput, _ctx?: CallContext): Promise<{ id: string; at: string }> {
    return this.call("POST", "/updates", input);
  }

  async createTodo(input: TodoInput, _ctx?: CallContext): Promise<unknown> {
    return (await this.call<{ todo: unknown }>("POST", "/todos", input)).todo;
  }

  async updateTodo(id: string, input: TodoInput, _ctx?: CallContext): Promise<unknown> {
    const { id: _id, ...patch } = input as TodoInput & { id?: string };
    return (await this.call<{ todo: unknown }>("PATCH", `/todos/${encodeURIComponent(id)}`, patch)).todo;
  }

  async listDecisions(filter: DecisionFilter, _ctx?: CallContext) {
    const query = new URLSearchParams();
    if (filter.status) query.set("status", filter.status);
    if (filter.feature_item_id) query.set("feature_item_id", filter.feature_item_id);
    const suffix = query.size > 0 ? `?${query}` : "";
    return (await this.call<{ decisions: Awaited<ReturnType<Backend["listDecisions"]>> }>("GET", `/decisions${suffix}`)).decisions;
  }

  async createDecision(input: DecisionInput, _ctx?: CallContext) {
    return (await this.call<{ decision: Awaited<ReturnType<Backend["createDecision"]>> }>("POST", "/decisions", input)).decision;
  }

  async resolveDecision(id: string, resolution: DecisionResolution, _ctx?: CallContext) {
    const { id: _id, ...body } = resolution as DecisionResolution & { id?: string };
    return (await this.call<{ decision: Awaited<ReturnType<Backend["resolveDecision"]>> }>(
      "POST", `/decisions/${encodeURIComponent(id)}/resolve`, body,
    )).decision;
  }

  /**
   * A remote agent's files are on its own machine, so an upload sends the bytes.
   * The path must stay inside the working directory, as a local upload must stay
   * inside the project. A path that does not exist here is passed through, for a
   * file that already lives in the host's checkout.
   */
  async uploadSource(source: AssetSource): Promise<AssetSource> {
    if (!source.source_project_path || source.content_base64 !== undefined) return source;
    const root = await realpath(this.cwd);
    let file: string;
    try {
      file = await realpath(resolve(root, source.source_project_path));
    } catch {
      return source;
    }
    if (file !== root && !file.startsWith(root + sep)) {
      throw new ToolError({ error: "Asset source path must stay inside the project." });
    }
    const { source_project_path: path, ...rest } = source;
    return { ...rest, file_name: path, content_base64: (await readFile(file)).toString("base64") };
  }
}

class RemoteAssets implements AssetBackend {
  constructor(private readonly remote: RemoteBackend) {}

  context() {
    return this.remote.call<Awaited<ReturnType<AssetBackend["context"]>>>("GET", "/assets");
  }

  request(input: AssetRequestInput) {
    return this.remote.call<Awaited<ReturnType<AssetBackend["request"]>>>("POST", "/assets/requests", input);
  }

  async create(input: CreateAssetInput) {
    return this.remote.call<Awaited<ReturnType<AssetBackend["create"]>>>("POST", "/assets", await this.remote.uploadSource(input));
  }

  async addVariation(assetId: string, source: AssetSource) {
    return this.remote.call<Awaited<ReturnType<AssetBackend["addVariation"]>>>(
      "POST", `/assets/${encodeURIComponent(assetId)}/variations`, await this.remote.uploadSource(source),
    );
  }

  setVariationUsed(assetId: string, variationId: string, used: boolean) {
    return this.remote.call<unknown>(
      "PUT", `/assets/${encodeURIComponent(assetId)}/variations/${encodeURIComponent(variationId)}/used`, { used },
    );
  }

  async deleteVariation(assetId: string, variationId: string) {
    await this.remote.call("DELETE", `/assets/${encodeURIComponent(assetId)}/variations/${encodeURIComponent(variationId)}`);
  }

  async delete(assetId: string) {
    await this.remote.call("DELETE", `/assets/${encodeURIComponent(assetId)}`);
  }

  updateMetadata(input: AssetMetadataUpdate) {
    return this.remote.call<unknown>("PUT", "/assets/metadata", input);
  }
}

class RemoteMemory implements MemoryBackend {
  constructor(private readonly remote: RemoteBackend) {}

  async search(query: Parameters<MemoryBackend["search"]>[0]) {
    return (await this.remote.call<{ entries: Awaited<ReturnType<MemoryBackend["search"]>> }>("POST", "/memory/search", query)).entries;
  }

  async get(id: string) {
    try {
      return (await this.remote.call<{ entry: Awaited<ReturnType<MemoryBackend["get"]>> }>("GET", `/memory/${encodeURIComponent(id)}`)).entry;
    } catch (error) {
      if (error instanceof ToolError && error.status === 404) return null;
      throw error;
    }
  }

  async write(input: Parameters<MemoryBackend["write"]>[0]) {
    return (await this.remote.call<{ entry: Awaited<ReturnType<MemoryBackend["write"]>> }>("POST", "/memory", input)).entry;
  }

  async forget(id: string, reason: string | null) {
    await this.remote.call("POST", `/memory/${encodeURIComponent(id)}/forget`, { reason });
  }

  async writeDigest(body: string, entryIds: string[]) {
    return (await this.remote.call<{ digest: MemoryDigest }>("POST", "/memory/digest", { body, entry_ids: entryIds })).digest;
  }
}

class RemoteSessions implements SessionBackend {
  constructor(private readonly remote: RemoteBackend) {}

  async list(filter: SessionListFilter) {
    const query = new URLSearchParams();
    if (filter.status?.length) query.set("status", filter.status.join(","));
    if (filter.limit) query.set("limit", String(filter.limit));
    return (await this.remote.call<{ sessions: Session[] }>("GET", `/sessions${query.size ? `?${query}` : ""}`)).sessions;
  }

  async events(sessionId: string, q: SessionEventsQuery) {
    const query = new URLSearchParams();
    if (q.after !== undefined) query.set("after", String(q.after));
    if (q.limit !== undefined) query.set("limit", String(q.limit));
    if (q.types?.length) query.set("types", q.types.join(","));
    return (await this.remote.call<{ events: SessionEvent[] }>(
      "GET", `/sessions/${encodeURIComponent(sessionId)}/events${query.size ? `?${query}` : ""}`,
    )).events;
  }
}
