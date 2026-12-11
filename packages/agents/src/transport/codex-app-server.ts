import type { AgentAdapterManifest, TransportCapabilities } from "@konductor/schema";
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
  type PermissionMode,
  type ProcessLauncher,
  type TransportStartSpec,
} from "./types.js";

/*
 * Codex `app-server` driver.
 *
 * Protocol verified against the generated schema in openai/codex
 * (codex-rs/app-server-protocol/schema/typescript, main branch, 2026-12):
 *   client → server: initialize, (notification) initialized, thread/start,
 *     thread/resume, thread/fork, turn/start, turn/interrupt
 *   server → client notifications: thread/started, turn/started, turn/completed,
 *     item/started, item/completed, item/agentMessage/delta,
 *     item/reasoning/summaryTextDelta, thread/tokenUsage/updated, error,
 *     serverRequest/resolved
 *   server → client requests: item/commandExecution/requestApproval,
 *     item/fileChange/requestApproval (v2), execCommandApproval /
 *     applyPatchApproval (legacy v1)
 * Messages are newline-delimited JSON; the schema's JSONRPCMessage omits the
 * `"jsonrpc": "2.0"` field, so it is not sent.
 *
 * Assumed (not in the schema): the `config` override map on thread/start accepts
 * the same keys as config.toml, so MCP servers go in as `mcp_servers.<name>`
 * with `command`/`args`/`env` or `url`/`http_headers`.
 */

export const CODEX_APP_SERVER_CAPABILITIES: TransportCapabilities = {
  resume: true,
  native_fork: true,
  interrupt: true,
  permission_prompts: true,
  usage_events: true,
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
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function codexApprovalPolicy(mode: PermissionMode): { approvalPolicy: string; sandbox: string } {
  switch (mode) {
    case "bypass":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
    case "accept_edits":
      // Workspace writes are applied without asking; anything beyond asks.
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "ask":
    default:
      return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
  }
}

export function codexMcpConfig(servers: Record<string, McpServerSpec>): Json | null {
  const entries = Object.entries(servers);
  if (entries.length === 0) return null;
  const out: Json = {};
  for (const [name, server] of entries) {
    out[name] =
      server.type === "stdio"
        ? { command: server.command, args: server.args, env: server.env }
        : { url: server.url, http_headers: server.headers };
  }
  return { mcp_servers: out };
}

export class CodexAppServerDriver implements AgentTransportDriver {
  readonly kind = "codex_app_server" as const;
  readonly capabilities = CODEX_APP_SERVER_CAPABILITIES;

  async available(manifest: AgentAdapterManifest, launcher: ProcessLauncher): Promise<boolean> {
    return probeCommand(launcher, [manifest.binary, "--version"]);
  }

  async start(spec: TransportStartSpec): Promise<CodexAppServerSession> {
    const session = new CodexAppServerSession(spec);
    await session.open();
    return session;
  }
}

export class CodexAppServerSession extends BaseTransportSession {
  readonly kind = "codex_app_server" as const;
  private proc: EnvProcess | null = null;
  private conn: JsonRpcConnection | null = null;
  private currentTurnId: string | null = null;
  private model: string | null;
  private readonly permissions = new PermissionBroker();
  private readonly filePaths = new Map<string, string[]>();
  private lastTotals = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
  private stderrTail = "";
  private stopping = false;

  constructor(private readonly spec: TransportStartSpec) {
    super();
    this.model = spec.model;
  }

  async open(): Promise<void> {
    const spec = this.spec;
    const binary = spec.binary ?? spec.manifest.binary;
    const args = spec.adapter_transport.argv.length > 0 ? spec.adapter_transport.argv : ["app-server"];
    const proc = spec.launcher.spawn([binary, ...args], { cwd: spec.launcher.workdir, env: spec.env });
    this.proc = proc;
    proc.stderr.on("data", (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
    });
    this.conn = new JsonRpcConnection(proc.stdin, proc.stdout, {
      includeVersion: false,
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params, id) => this.onRequest(method, params, id),
    });
    void proc.exited.then((code) => this.onExit(code));

    let reported: string | null = null;
    try {
      await this.conn.request("initialize", {
        clientInfo: { name: "konductor", title: "Konductor", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      });
      this.conn.notify("initialized");

      const policy = codexApprovalPolicy(spec.permission_mode);
      const overrides: Json = {
        cwd: spec.launcher.workdir,
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandbox,
      };
      if (spec.model) overrides.model = spec.model;
      if (spec.system_prompt_append) overrides.developerInstructions = spec.system_prompt_append;
      const mcp = codexMcpConfig(spec.mcp_servers);
      if (mcp) overrides.config = mcp;

      let response: Json;
      if (spec.resume_harness_session_id && spec.fork) {
        response = asRecord(
          await this.conn.request("thread/fork", { threadId: spec.resume_harness_session_id, ...overrides }),
        );
      } else if (spec.resume_harness_session_id) {
        response = asRecord(
          await this.conn.request("thread/resume", {
            threadId: spec.resume_harness_session_id,
            excludeTurns: true,
            ...overrides,
          }),
        );
      } else {
        response = asRecord(await this.conn.request("thread/start", overrides));
      }
      const thread = asRecord(response.thread);
      this.harnessId = str(thread.id);
      reported = str(response.model);
      this.model = reported ?? this.model;
      if (!this.harnessId) throw new Error("Codex app-server returned no thread id.");
    } catch (error) {
      const message = `Codex app-server failed to start: ${errorMessage(error)}`;
      this.emit({ type: "run.started", kind: runKindFor(spec), transport: this.kind, harness_session_id: null });
      this.emitError(message, true);
      this.end("failed", null, message);
      proc.kill("SIGTERM");
      return;
    }

    this.emit({
      type: "run.started",
      kind: runKindFor(spec),
      transport: this.kind,
      harness_session_id: this.harnessId,
    });
    this.reportModel(reported);
    if (spec.initial_prompt) await this.send(spec.initial_prompt, spec.initial_prompt_author ?? "konductor");
  }

  async send(text: string, author: string | null = null): Promise<void> {
    if (!this.conn || !this.harnessId || this.ended) throw new Error("Codex session is not running.");
    this.emit({ type: "message.user", text, author });
    // turn/start while a turn is active adds the input to it (per TurnStartParams docs).
    const response = asRecord(
      await this.conn.request("turn/start", {
        threadId: this.harnessId,
        input: [{ type: "text", text, text_elements: [] }],
        // TurnStartParams.effort; unverified against a live app-server.
        ...(this.spec.effort && this.spec.effort !== "max" ? { effort: this.spec.effort } : {}),
      }),
    );
    const turnId = str(asRecord(response.turn).id);
    if (turnId) this.currentTurnId = turnId;
  }

  async interrupt(): Promise<void> {
    if (!this.conn || !this.harnessId || !this.currentTurnId) return;
    await this.conn.request("turn/interrupt", { threadId: this.harnessId, turnId: this.currentTurnId });
  }

  async respondPermission(requestId: string, decision: "allow" | "deny", optionId: string | null = null): Promise<void> {
    this.permissions.resolve(requestId, decision, optionId);
    this.emit({ type: "permission.resolved", request_id: requestId, decision, option_id: optionId, by: null });
  }

  async stop(): Promise<void> {
    if (this.ended) return;
    this.stopping = true;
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
    if (this.stopping) return this.end("stopped", code);
    if (code === 0) return this.end("succeeded", 0);
    const tail = this.stderrTail.trim().split("\n").slice(-5).join("\n");
    this.end("failed", code, tail || `codex app-server exited with code ${code}`);
  }

  // -------------------------------------------------------------------------

  private forThisThread(params: Json): boolean {
    const threadId = str(params.threadId);
    return threadId === null || this.harnessId === null || threadId === this.harnessId;
  }

  private onNotification(method: string, raw: unknown): void {
    const params = asRecord(raw);
    if (!this.forThisThread(params)) return;
    switch (method) {
      case "turn/started": {
        this.currentTurnId = str(asRecord(params.turn).id) ?? this.currentTurnId;
        return;
      }
      case "item/agentMessage/delta": {
        const itemId = str(params.itemId);
        const delta = str(params.delta);
        if (itemId && delta) this.emit({ type: "message.delta", message_id: itemId, text: delta });
        return;
      }
      case "item/started":
        return this.onItemStarted(asRecord(params.item));
      case "item/completed":
        return this.onItemCompleted(asRecord(params.item));
      case "thread/tokenUsage/updated":
        return this.onTokenUsage(asRecord(params.tokenUsage));
      case "turn/completed": {
        const turn = asRecord(params.turn);
        const status = str(turn.status) ?? "completed";
        if (status === "failed") {
          const error = asRecord(turn.error);
          this.emitError(str(error.message) ?? "Codex turn failed.");
        }
        this.currentTurnId = null;
        this.emit({ type: "turn.completed", stop_reason: status });
        return;
      }
      case "error": {
        if (params.willRetry === true) return;
        this.emitError(str(asRecord(params.error).message) ?? "Codex reported an error.");
        return;
      }
      case "serverRequest/resolved": {
        // The server withdrew an approval (e.g. the turn was interrupted).
        const id = params.requestId === undefined ? null : String(params.requestId);
        if (id && this.permissions.has(id)) {
          this.permissions.resolve(id, "cancelled");
          this.emit({ type: "permission.resolved", request_id: id, decision: "cancelled", option_id: null, by: null });
        }
        return;
      }
      default:
        return;
    }
  }

  private onItemStarted(item: Json): void {
    const id = str(item.id);
    if (!id) return;
    switch (item.type) {
      case "commandExecution":
        this.emit({
          type: "tool.started",
          tool_call_id: id,
          name: "shell",
          input: { command: item.command, cwd: item.cwd },
          paths: [],
        });
        return;
      case "fileChange": {
        const paths = Array.isArray(item.changes)
          ? item.changes.map((change) => str(asRecord(change).path)).filter((p): p is string => !!p)
          : [];
        this.filePaths.set(id, paths);
        this.emit({ type: "tool.started", tool_call_id: id, name: "apply_patch", input: { changes: item.changes }, paths });
        return;
      }
      case "mcpToolCall":
        this.emit({
          type: "tool.started",
          tool_call_id: id,
          name: `mcp__${str(item.server) ?? "unknown"}__${str(item.tool) ?? "unknown"}`,
          input: item.arguments,
          paths: extractPaths(item.arguments),
        });
        return;
      case "dynamicToolCall":
        this.emit({
          type: "tool.started",
          tool_call_id: id,
          name: str(item.tool) ?? "tool",
          input: item.arguments,
          paths: extractPaths(item.arguments),
        });
        return;
      case "webSearch":
        this.emit({ type: "tool.started", tool_call_id: id, name: "web_search", input: item, paths: [] });
        return;
      default:
        return;
    }
  }

  private onItemCompleted(item: Json): void {
    const id = str(item.id);
    if (!id) return;
    switch (item.type) {
      case "agentMessage":
        this.emit({ type: "message.assistant", message_id: id, text: str(item.text) ?? "" });
        return;
      case "reasoning": {
        const summary = Array.isArray(item.summary) ? item.summary.filter((s) => typeof s === "string") : [];
        const content = Array.isArray(item.content) ? item.content.filter((s) => typeof s === "string") : [];
        const text = (summary.length ? summary : content).join("\n");
        if (text) this.emit({ type: "thinking", text });
        return;
      }
      case "commandExecution": {
        const exit = item.exitCode;
        const ok = item.status === "completed" && (exit === null || exit === undefined || exit === 0);
        this.emit({
          type: "tool.completed",
          tool_call_id: id,
          name: "shell",
          ok,
          output: truncateOutput(str(item.aggregatedOutput)),
          blob_ref: null,
        });
        return;
      }
      case "fileChange":
        this.emit({
          type: "tool.completed",
          tool_call_id: id,
          name: "apply_patch",
          ok: item.status === "completed",
          output: null,
          blob_ref: null,
        });
        this.filePaths.delete(id);
        return;
      case "mcpToolCall": {
        const error = item.error ? asRecord(item.error) : null;
        const result = asRecord(item.result);
        const text = Array.isArray(result.content)
          ? result.content
              .map((c) => str(asRecord(c).text))
              .filter((t): t is string => !!t)
              .join("\n")
          : null;
        this.emit({
          type: "tool.completed",
          tool_call_id: id,
          name: `mcp__${str(item.server) ?? "unknown"}__${str(item.tool) ?? "unknown"}`,
          ok: !error && item.status !== "failed",
          output: truncateOutput(error ? (str(error.message) ?? "MCP tool failed") : text),
          blob_ref: null,
        });
        return;
      }
      case "dynamicToolCall":
        this.emit({
          type: "tool.completed",
          tool_call_id: id,
          name: str(item.tool) ?? "tool",
          ok: item.success !== false && item.status !== "failed",
          output: null,
          blob_ref: null,
        });
        return;
      case "webSearch":
        this.emit({ type: "tool.completed", tool_call_id: id, name: "web_search", ok: true, output: null, blob_ref: null });
        return;
      default:
        return;
    }
  }

  /**
   * `tokenUsage.total` is cumulative for the thread; usage events carry the delta
   * since the previous update so consumers can sum them. OpenAI reports cached
   * input as a subset of input tokens, so it is split out here.
   */
  private onTokenUsage(usage: Json): void {
    const total = asRecord(usage.total);
    // Occupancy: the latest turn's total against the model window (unverified fields).
    const last = asRecord(usage.last);
    const lastTotal = num(last.totalTokens) || num(last.inputTokens) + num(last.outputTokens);
    const window = num(usage.modelContextWindow);
    if (lastTotal > 0) {
      this.emit({ type: "context.updated", used_tokens: lastTotal, window_tokens: window > 0 ? window : null });
    }
    const next = {
      input: num(total.inputTokens),
      cached: num(total.cachedInputTokens),
      cacheWrite: num(total.cacheWriteInputTokens),
      output: num(total.outputTokens),
    };
    const prev = this.lastTotals;
    this.lastTotals = next;
    const dInput = Math.max(0, next.input - prev.input);
    const dCached = Math.max(0, next.cached - prev.cached);
    const dWrite = Math.max(0, next.cacheWrite - prev.cacheWrite);
    const dOutput = Math.max(0, next.output - prev.output);
    if (dInput + dCached + dWrite + dOutput === 0) return;
    this.emit({
      type: "usage",
      usage: {
        input_tokens: Math.max(0, dInput - dCached - dWrite),
        output_tokens: dOutput,
        cache_read_tokens: dCached,
        cache_write_tokens: dWrite,
        cost_usd: null,
      },
      model: this.model,
    });
  }

  private async onRequest(method: string, raw: unknown, rpcId: JsonRpcId): Promise<unknown> {
    const params = asRecord(raw);
    const requestId = String(rpcId);
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const command = str(params.command);
        const answer = await this.ask(requestId, {
          tool_name: "shell",
          summary: command ? `Run: ${command}` : (str(params.reason) ?? "Run a command"),
          input: params,
          options: [
            { id: "accept", label: "Allow" },
            { id: "acceptForSession", label: "Allow for this session" },
            { id: "decline", label: "Deny" },
            { id: "cancel", label: "Deny and stop the turn" },
          ],
        });
        return { decision: v2Decision(answer.decision, answer.option_id) };
      }
      case "item/fileChange/requestApproval": {
        const paths = this.filePaths.get(str(params.itemId) ?? "") ?? [];
        const answer = await this.ask(requestId, {
          tool_name: "apply_patch",
          summary: str(params.reason) ?? (paths.length ? `Edit ${paths.join(", ")}` : "Apply file changes"),
          input: { ...params, paths },
          options: [
            { id: "accept", label: "Allow" },
            { id: "acceptForSession", label: "Allow for this session" },
            { id: "decline", label: "Deny" },
            { id: "cancel", label: "Deny and stop the turn" },
          ],
        });
        return { decision: v2Decision(answer.decision, answer.option_id) };
      }
      case "execCommandApproval":
      case "applyPatchApproval": {
        const isExec = method === "execCommandApproval";
        const command = Array.isArray(params.command) ? params.command.join(" ") : null;
        const answer = await this.ask(requestId, {
          tool_name: isExec ? "shell" : "apply_patch",
          summary: isExec ? `Run: ${command ?? "command"}` : (str(params.reason) ?? "Apply file changes"),
          input: params,
          options: [
            { id: "approved", label: "Allow" },
            { id: "approved_for_session", label: "Allow for this session" },
            { id: "denied", label: "Deny" },
            { id: "abort", label: "Deny and stop the turn" },
          ],
        });
        if (answer.decision === "allow") {
          return { decision: answer.option_id === "approved_for_session" ? "approved_for_session" : "approved" };
        }
        if (answer.decision === "cancelled" || answer.option_id === "abort") return { decision: "abort" };
        return { decision: { denied: { rejection: "Denied by the operator." } } };
      }
      default:
        // requestUserInput, elicitation, permission-profile grants, dynamic tools:
        // not offered by Konductor yet. Codex treats the error as a refusal.
        throw new JsonRpcError(METHOD_NOT_FOUND, `Konductor does not handle ${method}.`);
    }
  }

  private async ask(
    requestId: string,
    prompt: { tool_name: string; summary: string; input: unknown; options: Array<{ id: string; label: string }> },
  ) {
    const wait = this.permissions.wait(requestId);
    this.emit({ type: "permission.requested", request_id: requestId, ...prompt });
    const answer = await wait;
    return answer;
  }
}

function v2Decision(decision: "allow" | "deny" | "cancelled", optionId: string | null): string {
  if (decision === "allow") return optionId === "acceptForSession" ? "acceptForSession" : "accept";
  if (decision === "cancelled" || optionId === "cancel") return "cancel";
  return "decline";
}
