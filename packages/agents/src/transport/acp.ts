import type { AgentAdapterManifest, TransportCapabilities } from "@konductor/schema";
import { createServer } from "node:net";
import { resolveArgs } from "../invoke.js";
import { JsonRpcConnection, JsonRpcError, METHOD_NOT_FOUND, type JsonRpcId } from "./jsonrpc.js";
import { PermissionBroker } from "./permissions.js";
import { probeCommand } from "./process.js";
import {
  BaseTransportSession,
  errorMessage,
  extractPaths,
  runKindFor,
  truncateOutput,
  type AgentTransportDriver,
  type EnvProcess,
  type McpServerSpec,
  type ProcessLauncher,
  type TransportStartSpec,
} from "./types.js";

/** A loopback port nothing is listening on, for harnesses that insist on a server. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("No free port."))));
    });
  });
}

/*
 * Generic Agent Client Protocol client (protocol version 1).
 *
 * Verified against the schema shipped in `@agentclientprotocol/sdk` 2.12
 * (schema/v1/schema.json and dist/v1/methods.d.ts):
 *   client → agent: initialize, session/new, session/load, session/resume,
 *     session/prompt (request; resolves with stopReason when the turn ends),
 *     session/cancel (notification)
 *   agent → client: session/update notifications (agent_message_chunk,
 *     agent_thought_chunk, tool_call, tool_call_update, plan, usage_update, …),
 *     session/request_permission requests
 * Messages are newline-delimited JSON-RPC 2.0 over stdio. The SDK's own
 * connection class is not used: it wraps Web streams and both protocol
 * versions, while this client only needs the v1 subset over Node streams.
 *
 * Konductor declares no client fs/terminal capabilities, so agents use their own
 * file and shell tools; `fs/*` and `terminal/*` requests are refused.
 *
 * Model selection: an adapter whose `acp` argv carries `{{model}}` (e.g.
 * ["--acp", "--model", "{{model}}"]) gets it on the command line. Otherwise it is set
 * through the session's `model` config option (`session/set_config_option`; verified
 * against `opencode acp` 1.18). The option is per connection: OpenCode returns to its
 * default when a session is loaded again, so it is set on every open.
 */

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_CAPABILITIES: TransportCapabilities = {
  // Depends on the agent's `loadSession` / `sessionCapabilities.resume`.
  resume: true,
  native_fork: false,
  interrupt: true,
  permission_prompts: true,
  // ACP reports context size and optional cost, not token consumption.
  usage_events: false,
  tool_events: true,
  takeover: true,
};

type Json = Record<string, unknown>;
function asRecord(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}
function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
/** The session config option that selects the model, when the agent offers one. */
function modelOption(options: unknown): Json | null {
  if (!Array.isArray(options)) return null;
  const records = options.map(asRecord).filter((item) => str(item.id));
  return records.find((item) => item.category === "model") ?? records.find((item) => item.id === "model") ?? null;
}

export function acpMcpServers(servers: Record<string, McpServerSpec>, allowHttp: boolean): Json[] {
  const out: Json[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (server.type === "stdio") {
      out.push({
        name,
        command: server.command,
        args: server.args,
        env: Object.entries(server.env).map(([key, value]) => ({ name: key, value })),
      });
    } else if (allowHttp) {
      out.push({
        type: "http",
        name,
        url: server.url,
        headers: Object.entries(server.headers).map(([key, value]) => ({ name: key, value })),
      });
    }
  }
  return out;
}

type PermissionOption = { optionId: string; name: string; kind: string };

export class AcpDriver implements AgentTransportDriver {
  readonly kind = "acp" as const;
  readonly capabilities = ACP_CAPABILITIES;

  async available(manifest: AgentAdapterManifest, launcher: ProcessLauncher): Promise<boolean> {
    if (!manifest.transports.some((t) => t.kind === "acp")) return false;
    return probeCommand(launcher, [manifest.binary, ...manifest.detect]);
  }

  async start(spec: TransportStartSpec): Promise<AcpSession> {
    const session = new AcpSession(spec);
    await session.open();
    return session;
  }
}

export class AcpSession extends BaseTransportSession {
  readonly kind = "acp" as const;
  private proc: EnvProcess | null = null;
  private conn: JsonRpcConnection | null = null;
  private readonly permissions = new PermissionBroker();
  private readonly permissionOptions = new Map<string, PermissionOption[]>();
  private readonly toolNames = new Map<string, string>();
  private readonly completedTools = new Set<string>();
  private promptChain: Promise<void> = Promise.resolve();
  private turn = 0;
  private messageText = "";
  private messageId: string | null = null;
  private thought = "";
  private pendingSystemPrompt: string | null = null;
  private lastCost: number | null = null;
  /** True while session/load replays history; replayed updates are not re-emitted. */
  private replaying = false;
  /** What the agent says it runs; null while it has not said. */
  private model: string | null = null;
  private modelProblem: string | null = null;
  private opened = false;
  private stderrTail = "";
  private stopping = false;

  constructor(private readonly spec: TransportStartSpec) {
    super();
  }

  async open(): Promise<void> {
    const spec = this.spec;
    const binary = spec.binary ?? spec.manifest.binary;
    const args = resolveArgs(spec.adapter_transport.argv, {
      model: spec.model ?? undefined,
      provider: spec.provider ?? undefined,
      free_port: spec.adapter_transport.argv.includes("{{free_port}}") ? String(await freePort()) : undefined,
    });
    const proc = spec.launcher.spawn([binary, ...args], { cwd: spec.launcher.workdir, env: spec.env });
    this.proc = proc;
    proc.stderr.on("data", (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
    });
    this.conn = new JsonRpcConnection(proc.stdin, proc.stdout, {
      includeVersion: true,
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params, id) => this.onRequest(method, params, id),
    });
    void proc.exited.then((code) => this.onExit(code));

    try {
      const init = asRecord(
        await this.conn.request("initialize", {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "konductor", title: "Konductor", version: "0.1.0" },
        }),
      );
      const caps = asRecord(init.agentCapabilities);
      const sessionCaps = asRecord(caps.sessionCapabilities);
      const allowHttp = asRecord(caps.mcpCapabilities).http === true;
      const mcpServers = acpMcpServers(spec.mcp_servers, allowHttp);
      const base: Json = { cwd: spec.launcher.workdir, mcpServers };
      if (spec.system_prompt_append) {
        if (sessionCaps.systemPrompt) {
          base.systemPrompt = { mode: "append", content: [{ type: "text", text: spec.system_prompt_append }] };
        } else {
          // No system prompt channel: the text leads the first prompt instead.
          this.pendingSystemPrompt = spec.system_prompt_append;
        }
      }

      const resumeId = spec.resume_harness_session_id && !spec.fork ? spec.resume_harness_session_id : null;
      let opened: Json;
      if (resumeId && sessionCaps.resume) {
        opened = asRecord(await this.conn.request("session/resume", { sessionId: resumeId, ...base }));
        this.harnessId = resumeId;
      } else if (resumeId && caps.loadSession === true) {
        this.replaying = true;
        try {
          opened = asRecord(await this.conn.request("session/load", { sessionId: resumeId, ...base }));
        } finally {
          this.replaying = false;
        }
        this.harnessId = resumeId;
      } else if (resumeId) {
        throw new Error(`${spec.manifest.title} cannot resume ACP sessions (no loadSession or session/resume).`);
      } else {
        opened = asRecord(await this.conn.request("session/new", base));
        this.harnessId = str(opened.sessionId);
        if (!this.harnessId) throw new Error("session/new returned no sessionId.");
      }
      await this.selectModel(opened.configOptions);
    } catch (error) {
      const message = `ACP agent failed to start: ${errorMessage(error)}`;
      this.emit({ type: "run.started", kind: runKindFor(spec), transport: this.kind, harness_session_id: null });
      this.emitError(message, true);
      this.end("failed", null, message);
      proc.kill("SIGTERM");
      return;
    }

    this.emit({ type: "run.started", kind: runKindFor(spec), transport: this.kind, harness_session_id: this.harnessId });
    this.opened = true;
    this.reportModel(this.model);
    if (this.modelProblem) this.emitError(this.modelProblem);
    if (spec.initial_prompt) await this.send(spec.initial_prompt, spec.initial_prompt_author ?? "konductor");
  }

  /**
   * Put the session on the model the launch asked for. A refusal does not stop the
   * run, but it is never silent: the timeline says which model runs instead.
   */
  private async selectModel(configOptions: unknown): Promise<void> {
    const option = modelOption(configOptions);
    this.model = str(option?.currentValue);
    const wanted = this.spec.model;
    if (!wanted || !option || !this.conn || this.model === wanted) return;
    if (this.spec.adapter_transport.argv.some((arg) => arg.includes("{{model}}"))) return;
    try {
      const result = asRecord(
        await this.conn.request("session/set_config_option", { sessionId: this.harnessId, configId: option.id, value: wanted }),
      );
      this.model = str(modelOption(result.configOptions)?.currentValue) ?? wanted;
    } catch (error) {
      this.modelProblem = `${this.spec.manifest.title} did not accept the model "${wanted}" (${errorMessage(error)}). `
        + (this.model ? `Running ${this.model} instead.` : "Running its default model instead.");
    }
  }

  /**
   * Queues a prompt. ACP runs one `session/prompt` at a time; each resolves with
   * the turn's stop reason, which becomes `turn.completed`.
   */
  async send(text: string, author: string | null = null): Promise<void> {
    if (!this.conn || !this.harnessId || this.ended) throw new Error("ACP session is not running.");
    this.emit({ type: "message.user", text, author });
    let promptText = text;
    if (this.pendingSystemPrompt) {
      promptText = `${this.pendingSystemPrompt}\n\n${text}`;
      this.pendingSystemPrompt = null;
    }
    const conn = this.conn;
    const sessionId = this.harnessId;
    this.promptChain = this.promptChain.then(async () => {
      if (this.ended) return;
      this.turn += 1;
      try {
        const result = asRecord(
          await conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: promptText }] }),
        );
        this.flush();
        this.emit({ type: "turn.completed", stop_reason: str(result.stopReason) });
      } catch (error) {
        if (this.ended) return;
        this.flush();
        this.emitError(`Prompt failed: ${errorMessage(error)}`);
        this.emit({ type: "turn.completed", stop_reason: "error" });
      }
    });
  }

  async interrupt(): Promise<void> {
    if (!this.conn || !this.harnessId) return;
    this.conn.notify("session/cancel", { sessionId: this.harnessId });
    // The protocol requires the client to answer pending permission requests with
    // `cancelled` once it has cancelled the turn.
    this.cancelPermissions();
  }

  async respondPermission(requestId: string, decision: "allow" | "deny", optionId: string | null = null): Promise<void> {
    const options = this.permissionOptions.get(requestId) ?? [];
    const chosen = optionId ?? pickOption(options, decision)?.optionId ?? null;
    this.permissions.resolve(requestId, decision, chosen);
    this.emit({ type: "permission.resolved", request_id: requestId, decision, option_id: chosen, by: null });
  }

  async stop(): Promise<void> {
    if (this.ended) return;
    this.stopping = true;
    if (this.conn && this.harnessId) this.conn.notify("session/cancel", { sessionId: this.harnessId });
    this.cancelPermissions();
    this.conn?.close();
    this.proc?.kill("SIGTERM");
    this.end("stopped");
  }

  private cancelPermissions(): void {
    for (const id of this.permissions.cancelAll()) {
      this.emit({ type: "permission.resolved", request_id: id, decision: "cancelled", option_id: null, by: null });
    }
  }

  private onExit(code: number | null): void {
    this.conn?.close();
    if (this.ended) return;
    this.cancelPermissions();
    this.flush();
    if (this.stopping) return this.end("stopped", code);
    if (code === 0) return this.end("succeeded", 0);
    const tail = this.stderrTail.trim().split("\n").slice(-5).join("\n");
    this.end("failed", code, tail || `ACP agent exited with code ${code}`);
  }

  /** Emits the accumulated assistant text and thought as complete events. */
  private flush(): void {
    if (this.thought) {
      this.emit({ type: "thinking", text: this.thought });
      this.thought = "";
    }
    if (this.messageText) {
      this.emit({ type: "message.assistant", message_id: this.currentMessageId(), text: this.messageText });
      this.messageText = "";
      this.messageId = null;
    }
  }

  private currentMessageId(): string {
    if (!this.messageId) this.messageId = `${this.harnessId ?? "acp"}:${this.turn}:${Date.now().toString(36)}`;
    return this.messageId;
  }

  private onNotification(method: string, raw: unknown): void {
    if (method !== "session/update" || this.replaying) return;
    const params = asRecord(raw);
    if (this.harnessId && str(params.sessionId) && params.sessionId !== this.harnessId) return;
    const update = asRecord(params.update);
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = asRecord(update.content);
        const text = content.type === "text" ? str(content.text) : null;
        if (!text) return;
        const incomingId = str(update.messageId);
        if (incomingId && this.messageId && incomingId !== this.messageId) this.flush();
        if (incomingId) this.messageId = incomingId;
        if (this.thought) {
          this.emit({ type: "thinking", text: this.thought });
          this.thought = "";
        }
        this.messageText += text;
        this.emit({ type: "message.delta", message_id: this.currentMessageId(), text });
        return;
      }
      case "agent_thought_chunk": {
        const content = asRecord(update.content);
        const text = content.type === "text" ? str(content.text) : null;
        if (text) this.thought += text;
        return;
      }
      case "tool_call":
        return this.onToolCall(update, true);
      case "tool_call_update":
        return this.onToolCall(update, false);
      case "usage_update": {
        const cost = asRecord(update.cost);
        const amount = typeof cost.amount === "number" ? cost.amount : null;
        // Cost is cumulative for the session; report deltas, USD only.
        if (amount !== null && str(cost.currency)?.toUpperCase() === "USD") {
          const delta = this.lastCost === null ? amount : amount - this.lastCost;
          this.lastCost = amount;
          if (delta > 0) {
            this.emit({
              type: "usage",
              usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: delta },
              model: this.model ?? this.spec.model,
            });
          }
        }
        this.emit({ type: "raw", transport: this.kind, data: update });
        return;
      }
      case "config_option_update": {
        const current = str(modelOption(update.configOptions)?.currentValue);
        if (current) {
          this.model = current;
          // Before `run.started` the opening code reports it, in order.
          if (this.opened) this.reportModel(current);
        }
        return;
      }
      case "plan":
      case "plan_update":
        this.emit({ type: "raw", transport: this.kind, data: update });
        return;
      default:
        return;
    }
  }

  private onToolCall(update: Json, isNew: boolean): void {
    const id = str(update.toolCallId);
    if (!id) return;
    const known = this.toolNames.has(id);
    if (isNew || !known) {
      // Text before a tool call is a finished message.
      this.flush();
      const name = str(update.name) ?? str(update.title) ?? str(update.kind) ?? "tool";
      this.toolNames.set(id, name);
      const locations = Array.isArray(update.locations)
        ? update.locations.map((l) => str(asRecord(l).path)).filter((p): p is string => !!p)
        : [];
      const paths = [...new Set([...locations, ...extractPaths(update.rawInput)])];
      this.emit({
        type: "tool.started",
        tool_call_id: id,
        name,
        input: update.rawInput ?? { title: update.title, kind: update.kind },
        paths,
      });
    }
    const status = str(update.status);
    if ((status === "completed" || status === "failed") && !this.completedTools.has(id)) {
      this.completedTools.add(id);
      this.emit({
        type: "tool.completed",
        tool_call_id: id,
        name: this.toolNames.get(id) ?? "tool",
        ok: status === "completed",
        output: truncateOutput(toolOutput(update)),
        blob_ref: null,
      });
    }
  }

  private async onRequest(method: string, raw: unknown, rpcId: JsonRpcId): Promise<unknown> {
    if (method !== "session/request_permission") {
      throw new JsonRpcError(METHOD_NOT_FOUND, `Konductor does not provide ${method}.`);
    }
    const params = asRecord(raw);
    const toolCall = asRecord(params.toolCall);
    const options: PermissionOption[] = Array.isArray(params.options)
      ? params.options
          .map((o) => asRecord(o))
          .filter((o) => str(o.optionId))
          .map((o) => ({ optionId: String(o.optionId), name: str(o.name) ?? String(o.optionId), kind: str(o.kind) ?? "" }))
      : [];
    const requestId = `acp-${String(rpcId)}`;
    const toolName = str(toolCall.name) ?? str(toolCall.title) ?? str(toolCall.kind);

    // accept_edits/bypass answer on the operator's behalf; the decision is still logged.
    const auto =
      this.spec.permission_mode === "bypass" ||
      (this.spec.permission_mode === "accept_edits" && toolCall.kind === "edit");
    this.emit({
      type: "permission.requested",
      request_id: requestId,
      tool_name: toolName,
      summary: str(toolCall.title) ?? `Use ${toolName ?? "a tool"}`,
      input: toolCall.rawInput ?? toolCall,
      options: options.map((o) => ({ id: o.optionId, label: o.name })),
    });
    if (auto) {
      const chosen = pickOption(options, "allow");
      if (chosen) {
        this.emit({
          type: "permission.resolved",
          request_id: requestId,
          decision: "allow",
          option_id: chosen.optionId,
          by: "konductor",
        });
        return { outcome: { outcome: "selected", optionId: chosen.optionId } };
      }
    }
    this.permissionOptions.set(requestId, options);
    const answer = await this.permissions.wait(requestId);
    this.permissionOptions.delete(requestId);
    if (answer.decision === "cancelled" || !answer.option_id) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: answer.option_id } };
  }
}

function pickOption(options: PermissionOption[], decision: "allow" | "deny"): PermissionOption | undefined {
  const order = decision === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of order) {
    const match = options.find((o) => o.kind === kind);
    if (match) return match;
  }
  return undefined;
}

function toolOutput(update: Json): string | null {
  if (Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const item of update.content) {
      const entry = asRecord(item);
      if (entry.type === "content") {
        const block = asRecord(entry.content);
        if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
      } else if (entry.type === "diff" && typeof entry.path === "string") {
        texts.push(`diff ${entry.path}`);
      }
    }
    if (texts.length) return texts.join("\n");
  }
  if (typeof update.rawOutput === "string") return update.rawOutput;
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    try {
      return JSON.stringify(update.rawOutput);
    } catch {
      return null;
    }
  }
  return null;
}
