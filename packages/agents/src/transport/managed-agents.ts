import Anthropic from "@anthropic-ai/sdk";
import type { AgentAdapterManifest, TransportCapabilities } from "@konductor/schema";
import { PermissionBroker } from "./permissions.js";
import {
  BaseTransportSession,
  errorMessage,
  extractPaths,
  runKindFor,
  truncateOutput,
  type AgentTransportDriver,
  type McpServerSpec,
  type ProcessLauncher,
  type TransportStartSpec,
} from "./types.js";

/*
 * Claude Managed Agents: the agent loop and its sandbox run in Anthropic's
 * infrastructure, so this transport ignores the launcher's process and talks to
 * the hosted API through `@anthropic-ai/sdk` (`client.beta.*`, which sets the
 * `managed-agents-2026-04-01` beta header).
 *
 * Verified against the Claude API skill's Managed Agents reference and the
 * installed SDK's declarations:
 *   - Agent (create once, reuse by id) → Session per run; `agent_with_overrides`
 *     changes the model for one session.
 *   - Open the SSE stream (`sessions.events.stream`) before sending events; it
 *     has no replay, so a reconnect consolidates with `sessions.events.list` and
 *     dedupes by event id.
 *   - `user.message`, `user.interrupt`, `user.tool_confirmation`
 *     (`tool_use_id` = the agent.tool_use event id, `result` allow/deny).
 *   - `session.status_idle` with `stop_reason.type` end_turn / requires_action /
 *     retries_exhausted / budget_reached / refusal; `session.status_terminated`.
 *   - `span.model_request_end.model_usage` carries per-request tokens;
 *     `session.usage.usage.list_cost.amount` (string) is the running list cost.
 *
 * TODO(managed): MCP servers that need auth must be attached through a vault
 * (`vault_ids` at session create); the agent's `mcp_servers` take no headers. The
 * host has to create the vault credential from the internal token. Stdio MCP
 * servers cannot run here and are skipped.
 * TODO(managed): checkout of the project (a `github_repository` session
 * resource) is the environments package's job; pass it as
 * `adapter_transport.options.resources`.
 */

export const MANAGED_AGENTS_CAPABILITIES: TransportCapabilities = {
  resume: true,
  native_fork: false,
  interrupt: true,
  permission_prompts: true,
  usage_events: true,
  tool_events: true,
  // The hosted runtime has no local CLI to hand over to.
  takeover: false,
};

export const MANAGED_AGENTS_DEFAULT_MODEL = "claude-opus-5-5";

type Json = Record<string, unknown>;
function asRecord(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}
function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The slice of the Anthropic client this transport calls; tests inject a fake. */
export interface ManagedAgentsClient {
  beta: {
    agents: { create(params: Json): Promise<{ id: string; version?: number }> };
    environments: { create(params: Json): Promise<{ id: string }> };
    sessions: {
      create(params: Json): Promise<{ id: string; status?: string }>;
      events: {
        send(sessionId: string, params: Json): Promise<unknown>;
        stream(sessionId: string, params?: Json): Promise<AsyncIterable<unknown> & { controller?: AbortController }>;
        list(sessionId: string, params?: Json): AsyncIterable<unknown>;
      };
    };
  };
}

export type ManagedAgentsDriverOptions = {
  /** Injected client (tests); otherwise one is built from the API key. */
  client?: ManagedAgentsClient;
  apiKey?: string;
  /** Pre-created agent / environment ids; adapter options and env vars also work. */
  agentId?: string;
  environmentId?: string;
  /** Called when the driver had to create an agent or environment, so the host can persist the ids. */
  onProvisioned?: (ids: { agent_id?: string; environment_id?: string }) => void;
};

const API_KEY_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

function apiKeyFrom(env: Record<string, string | undefined>): string | null {
  for (const key of API_KEY_VARS) {
    const value = env[key];
    if (value && value.trim()) return value;
  }
  return null;
}

export function managedMcpConfig(servers: Record<string, McpServerSpec>): { mcp_servers: Json[]; toolsets: Json[] } {
  const mcp_servers: Json[] = [];
  const toolsets: Json[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.type !== "http") continue;
    mcp_servers.push({ type: "url", name, url: server.url });
    toolsets.push({ type: "mcp_toolset", mcp_server_name: name });
  }
  return { mcp_servers, toolsets };
}

export class ManagedAgentsDriver implements AgentTransportDriver {
  readonly kind = "managed_agents" as const;
  readonly capabilities = MANAGED_AGENTS_CAPABILITIES;

  constructor(private readonly options: ManagedAgentsDriverOptions = {}) {}

  /** Gated on credentials only: the hosted runtime needs no local binary. */
  async available(_manifest: AgentAdapterManifest, _launcher: ProcessLauncher): Promise<boolean> {
    return Boolean(this.options.client || this.options.apiKey || apiKeyFrom(process.env));
  }

  async start(spec: TransportStartSpec): Promise<ManagedAgentsSession> {
    const client = this.options.client ?? this.buildClient(spec);
    const session = new ManagedAgentsSession(spec, client, this.options);
    await session.open();
    return session;
  }

  private buildClient(spec: TransportStartSpec): ManagedAgentsClient {
    const apiKey = this.options.apiKey ?? apiKeyFrom(spec.env) ?? apiKeyFrom(process.env);
    if (!apiKey) throw new Error("Managed Agents needs ANTHROPIC_API_KEY.");
    return new Anthropic({ apiKey }) as unknown as ManagedAgentsClient;
  }
}

export class ManagedAgentsSession extends BaseTransportSession {
  readonly kind = "managed_agents" as const;
  private readonly permissions = new PermissionBroker();
  private readonly toolNames = new Map<string, string>();
  private readonly seen = new Set<string>();
  private stream: (AsyncIterable<unknown> & { controller?: AbortController }) | null = null;
  private stopping = false;
  private fatal: string | null = null;
  private lastCost: number | null = null;
  private pendingSystemPrompt: string | null = null;
  private model: string | null;

  constructor(
    private readonly spec: TransportStartSpec,
    private readonly client: ManagedAgentsClient,
    private readonly driverOptions: ManagedAgentsDriverOptions,
  ) {
    super();
    this.model = spec.model;
  }

  async open(): Promise<void> {
    const spec = this.spec;
    try {
      const resumeId = spec.resume_harness_session_id && !spec.fork ? spec.resume_harness_session_id : null;
      if (resumeId) {
        this.harnessId = resumeId;
        await this.markHistorySeen(resumeId);
      } else {
        this.harnessId = await this.createSession();
      }
      // Stream first, then send: the stream does not replay what came before it.
      this.stream = await this.client.beta.sessions.events.stream(this.harnessId);
    } catch (error) {
      const message = `Managed Agents session failed to start: ${errorMessage(error)}`;
      this.emit({ type: "run.started", kind: runKindFor(spec), transport: this.kind, harness_session_id: this.harnessId });
      this.emitError(message, true);
      this.end("failed", null, message);
      return;
    }
    this.emit({ type: "run.started", kind: runKindFor(spec), transport: this.kind, harness_session_id: this.harnessId });
    void this.consume();
    if (spec.initial_prompt) await this.send(spec.initial_prompt, spec.initial_prompt_author ?? "konductor");
  }

  private async createSession(): Promise<string> {
    const spec = this.spec;
    const options = spec.adapter_transport.options;
    const env = { ...process.env, ...spec.env };
    let agentId =
      str(options.agent_id) ?? this.driverOptions.agentId ?? env.KONDUCTOR_MANAGED_AGENT_ID ?? null;
    let environmentId =
      str(options.environment_id) ?? this.driverOptions.environmentId ?? env.KONDUCTOR_MANAGED_ENVIRONMENT_ID ?? null;
    const provisioned: { agent_id?: string; environment_id?: string } = {};
    const mcp = managedMcpConfig(spec.mcp_servers);

    if (!agentId) {
      // Normally done once at setup; the id is reported so the host can store it.
      const permission = spec.permission_mode === "ask" ? { type: "always_ask" } : { type: "always_allow" };
      const agent = await this.client.beta.agents.create({
        name: `Konductor: ${spec.manifest.title}`,
        model: spec.model ?? MANAGED_AGENTS_DEFAULT_MODEL,
        ...(spec.system_prompt_append ? { system: spec.system_prompt_append } : {}),
        tools: [
          {
            type: "agent_toolset_20260401",
            default_config: { enabled: true, permission_policy: permission },
            configs: [
              { name: "web_fetch", enabled: false },
              { name: "web_search", enabled: false },
            ],
          },
          ...mcp.toolsets,
        ],
        ...(mcp.mcp_servers.length ? { mcp_servers: mcp.mcp_servers } : {}),
      });
      agentId = agent.id;
      provisioned.agent_id = agent.id;
    } else if (spec.system_prompt_append) {
      // An existing agent keeps its own system prompt; the brief leads the first message.
      this.pendingSystemPrompt = spec.system_prompt_append;
    }
    if (!environmentId) {
      const environment = await this.client.beta.environments.create({
        name: `konductor-${spec.manifest.id}`,
        config: {
          type: "cloud",
          networking: { type: "limited", allow_package_managers: true, allow_mcp_servers: true },
        },
      });
      environmentId = environment.id;
      provisioned.environment_id = environment.id;
    }
    if (provisioned.agent_id || provisioned.environment_id) {
      this.driverOptions.onProvisioned?.(provisioned);
      this.emit({ type: "raw", transport: this.kind, data: { provisioned } });
    }

    const agentRef = spec.model && !provisioned.agent_id
      ? { type: "agent_with_overrides", id: agentId, model: spec.model }
      : agentId;
    const resources = Array.isArray(options.resources) ? options.resources : undefined;
    const vaultIds = Array.isArray(options.vault_ids) ? options.vault_ids : undefined;
    const session = await this.client.beta.sessions.create({
      agent: agentRef,
      environment_id: environmentId,
      title: `Konductor ${spec.session_id}`,
      metadata: { konductor_session_id: spec.session_id, konductor_run_id: spec.run_id },
      ...(resources ? { resources } : {}),
      ...(vaultIds ? { vault_ids: vaultIds } : {}),
    });
    return session.id;
  }

  /**
   * On resume, earlier events are history, not news: mark them seen. Tool calls
   * still waiting for a confirmation are surfaced again so the operator can answer.
   */
  private async markHistorySeen(sessionId: string): Promise<void> {
    const asks = new Map<string, Json>();
    for await (const raw of this.client.beta.sessions.events.list(sessionId)) {
      const event = asRecord(raw);
      const id = str(event.id);
      if (id) this.seen.add(id);
      if ((event.type === "agent.tool_use" || event.type === "agent.mcp_tool_use") && event.evaluated_permission === "ask" && id) {
        asks.set(id, event);
      }
      if (event.type === "user.tool_confirmation") asks.delete(str(event.tool_use_id) ?? "");
    }
    for (const event of asks.values()) this.pendingAsks.push(event);
  }

  private pendingAsks: Json[] = [];

  async send(text: string, author: string | null = null): Promise<void> {
    if (!this.harnessId || this.ended) throw new Error("Managed Agents session is not running.");
    this.emit({ type: "message.user", text, author });
    let body = text;
    if (this.pendingSystemPrompt) {
      body = `${this.pendingSystemPrompt}\n\n${text}`;
      this.pendingSystemPrompt = null;
    }
    await this.client.beta.sessions.events.send(this.harnessId, {
      events: [{ type: "user.message", content: [{ type: "text", text: body }] }],
    });
  }

  async interrupt(): Promise<void> {
    if (!this.harnessId || this.ended) return;
    await this.client.beta.sessions.events.send(this.harnessId, { events: [{ type: "user.interrupt" }] });
  }

  async respondPermission(requestId: string, decision: "allow" | "deny", optionId: string | null = null, message: string | null = null): Promise<void> {
    if (!this.harnessId) throw new Error("Managed Agents session is not running.");
    this.permissions.resolve(requestId, decision, optionId, message);
    await this.client.beta.sessions.events.send(this.harnessId, {
      events: [
        {
          type: "user.tool_confirmation",
          tool_use_id: requestId,
          result: decision,
          ...(decision === "deny" ? { deny_message: message ?? "Denied by the operator." } : {}),
        },
      ],
    });
    this.emit({ type: "permission.resolved", request_id: requestId, decision, option_id: optionId, by: null });
  }

  /** Detaches from the hosted session; it stays resumable (never archived here). */
  async stop(): Promise<void> {
    if (this.ended) return;
    this.stopping = true;
    this.permissions.cancelAll();
    this.stream?.controller?.abort();
    this.end("stopped");
  }

  private async consume(): Promise<void> {
    for (const ask of this.pendingAsks.splice(0)) this.handle(ask, true);
    let reconnects = 0;
    while (!this.ended) {
      try {
        for await (const raw of this.stream!) {
          reconnects = 0;
          const event = asRecord(raw);
          const id = str(event.id);
          if (id && this.seen.has(id)) {
            if (this.isTerminal(event)) break;
            continue;
          }
          if (id) this.seen.add(id);
          this.handle(event, false);
          if (this.ended) return;
        }
        if (this.ended) return;
      } catch (error) {
        if (this.ended || this.stopping) return;
        if (reconnects >= 3) {
          const message = `Lost the Managed Agents event stream: ${errorMessage(error)}`;
          this.emitError(message, true);
          return this.end("failed", null, message);
        }
      }
      if (this.ended) return;
      // Stream ended without termination: reconnect and catch up from history.
      reconnects += 1;
      try {
        this.stream = await this.client.beta.sessions.events.stream(this.harnessId!);
        for await (const raw of this.client.beta.sessions.events.list(this.harnessId!)) {
          const event = asRecord(raw);
          const id = str(event.id);
          if (id && this.seen.has(id)) continue;
          if (id) this.seen.add(id);
          this.handle(event, false);
          if (this.ended) return;
        }
      } catch (error) {
        if (reconnects >= 3) {
          const message = `Lost the Managed Agents event stream: ${errorMessage(error)}`;
          this.emitError(message, true);
          return this.end("failed", null, message);
        }
      }
    }
  }

  private isTerminal(event: Json): boolean {
    return event.type === "session.status_terminated";
  }

  private handle(event: Json, replayedAsk: boolean): void {
    const id = str(event.id) ?? "";
    switch (event.type) {
      case "agent.message": {
        const text = Array.isArray(event.content)
          ? event.content
              .map((block) => (asRecord(block).type === "text" ? str(asRecord(block).text) : null))
              .filter((t): t is string => !!t)
              .join("")
          : "";
        if (text) this.emit({ type: "message.assistant", message_id: id, text });
        return;
      }
      case "agent.tool_use":
      case "agent.mcp_tool_use": {
        const name =
          event.type === "agent.mcp_tool_use"
            ? `mcp__${str(event.mcp_server_name) ?? "unknown"}__${str(event.name) ?? "tool"}`
            : (str(event.name) ?? "tool");
        if (!replayedAsk) {
          this.toolNames.set(id, name);
          this.emit({ type: "tool.started", tool_call_id: id, name, input: event.input, paths: extractPaths(event.input) });
        }
        if (event.evaluated_permission === "ask" && !this.permissions.has(id)) {
          void this.permissions.wait(id);
          this.emit({
            type: "permission.requested",
            request_id: id,
            tool_name: name,
            summary: summarize(name, asRecord(event.input)),
            input: event.input,
            options: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
          });
        }
        return;
      }
      case "agent.tool_result":
      case "agent.mcp_tool_result": {
        const toolUseId = str(event.tool_use_id) ?? str(event.mcp_tool_use_id);
        if (!toolUseId) return;
        const text = Array.isArray(event.content)
          ? event.content
              .map((block) => (asRecord(block).type === "text" ? str(asRecord(block).text) : null))
              .filter((t): t is string => !!t)
              .join("\n")
          : null;
        this.emit({
          type: "tool.completed",
          tool_call_id: toolUseId,
          name: this.toolNames.get(toolUseId) ?? "tool",
          ok: event.is_error !== true,
          output: truncateOutput(text),
          blob_ref: null,
        });
        this.toolNames.delete(toolUseId);
        return;
      }
      case "agent.custom_tool_use":
        this.emitError(`The managed agent called custom tool "${str(event.name) ?? "?"}", which Konductor does not provide.`);
        return;
      case "span.model_request_end": {
        const usage = asRecord(event.model_usage);
        this.emit({
          type: "usage",
          usage: {
            input_tokens: num(usage.input_tokens),
            output_tokens: num(usage.output_tokens),
            cache_read_tokens: num(usage.cache_read_input_tokens),
            cache_write_tokens: num(usage.cache_creation_input_tokens),
            cost_usd: null,
          },
          model: this.model,
        });
        return;
      }
      case "session.usage": {
        const cost = asRecord(asRecord(event.usage).list_cost);
        const amount = Number.parseFloat(String(cost.amount ?? ""));
        if (!Number.isFinite(amount) || (str(cost.currency) ?? "USD").toUpperCase() !== "USD") return;
        const delta = this.lastCost === null ? null : amount - this.lastCost;
        this.lastCost = amount;
        // The first snapshot of a run includes earlier runs' spend; only deltas are reported.
        if (delta && delta > 0) {
          this.emit({
            type: "usage",
            usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: delta },
            model: this.model,
          });
        }
        return;
      }
      case "session.status_idle": {
        const reason = str(asRecord(event.stop_reason).type);
        if (reason === "requires_action") return;
        if (reason === "retries_exhausted") this.emitError("The managed session gave up after repeated errors.");
        this.emit({ type: "turn.completed", stop_reason: reason });
        return;
      }
      case "session.error": {
        const error = asRecord(event.error);
        const message = str(error.message) ?? str(error.type) ?? "Managed session error.";
        this.emitError(message);
        return;
      }
      case "session.status_terminated": {
        for (const requestId of this.permissions.cancelAll()) {
          this.emit({ type: "permission.resolved", request_id: requestId, decision: "cancelled", option_id: null, by: null });
        }
        this.end(this.fatal ? "failed" : "succeeded", null, this.fatal);
        return;
      }
      default:
        return;
    }
  }
}

function summarize(name: string, input: Json): string {
  if (typeof input.command === "string") return `${name}: ${input.command}`;
  const paths = extractPaths(input);
  return paths.length ? `${name}: ${paths.join(", ")}` : `Use ${name}`;
}
