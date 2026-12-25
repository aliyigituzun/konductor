import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import {
  query as sdkQuery,
  type CanUseTool,
  type HookCallbackMatcher,
  type HookInput,
  type HookJSONOutput,
  type McpServerConfig,
  type Options,
  type PermissionMode as SdkPermissionMode,
  type PermissionResult,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type { AgentAdapterManifest, TokenUsage, TransportCapabilities } from "@konductor/schema";
import { PermissionBroker } from "./permissions.js";
import { probeCommand } from "./process.js";
import {
  BaseTransportSession,
  EventQueue,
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
 * Claude Code through `@anthropic-ai/claude-agent-sdk` `query()` in streaming
 * input mode. Verified against the installed SDK's type declarations
 * (sdk.d.ts, v0.3.x) and code.claude.com/docs/en/agent-sdk:
 *   - `query({ prompt: AsyncIterable<SDKUserMessage>, options })` returns a
 *     Query (AsyncGenerator<SDKMessage>) with `interrupt()` and `close()`.
 *   - `spawnClaudeCodeProcess(options: SpawnOptions) => SpawnedProcess` replaces
 *     the local spawn, which is how the CLI runs inside any environment.
 *   - `resume`, `forkSession`, and `sessionId` (a caller-chosen UUID for a new or
 *     forked session) make the harness session id known before the first turn.
 *   - In streaming input mode each turn emits a `result`; its `usage` covers that
 *     turn's main loop only, while `total_cost_usd`/`modelUsage` are running
 *     totals for the whole call, including spend restored on resume, and reset
 *     on `/clear` (a `conversation_reset` message). Usage events are therefore
 *     deltas of the `modelUsage` running totals.
 */

export const CLAUDE_AGENT_SDK_CAPABILITIES: TransportCapabilities = {
  resume: true,
  native_fork: true,
  interrupt: true,
  permission_prompts: true,
  usage_events: true,
  tool_events: true,
  takeover: true,
};

/** The SDK's `query`, narrowed to what the transport uses so tests can inject a fake. */
export type ClaudeQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncIterable<SDKMessage> & { interrupt(): Promise<unknown>; close?(): void };

export type ClaudeAgentSdkDriverOptions = {
  query?: ClaudeQueryFn;
};

export function claudePermissionMode(mode: PermissionMode): SdkPermissionMode {
  switch (mode) {
    case "bypass":
      return "bypassPermissions";
    case "accept_edits":
      return "acceptEdits";
    case "ask":
    default:
      return "default";
  }
}

export function claudeMcpServers(servers: Record<string, McpServerSpec>): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    out[name] =
      server.type === "stdio"
        ? { type: "stdio", command: server.command, args: server.args, env: server.env }
        : { type: "http", url: server.url, headers: server.headers };
  }
  return out;
}

/** Adapts an environment process to the SDK's SpawnedProcess. */
export function toSpawnedProcess(proc: EnvProcess): SpawnedProcess {
  const emitter = new EventEmitter();
  let exitCode: number | null = null;
  let killed = false;
  void proc.exited.then(
    (code) => {
      exitCode = code;
      emitter.emit("exit", code, null);
    },
    (error: unknown) => emitter.emit("error", error instanceof Error ? error : new Error(String(error))),
  );
  const spawned = {
    stdin: proc.stdin as unknown as Writable,
    stdout: proc.stdout as unknown as Readable,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    kill(signal: NodeJS.Signals) {
      killed = true;
      proc.kill(signal);
      return true;
    },
    on(event: string, listener: (...args: never[]) => void) {
      emitter.on(event, listener as (...args: unknown[]) => void);
    },
    once(event: string, listener: (...args: never[]) => void) {
      emitter.once(event, listener as (...args: unknown[]) => void);
    },
    off(event: string, listener: (...args: never[]) => void) {
      emitter.off(event, listener as (...args: unknown[]) => void);
    },
  };
  return spawned as unknown as SpawnedProcess;
}

export class ClaudeAgentSdkDriver implements AgentTransportDriver {
  readonly kind = "claude_agent_sdk" as const;
  readonly capabilities = CLAUDE_AGENT_SDK_CAPABILITIES;
  private readonly query: ClaudeQueryFn;

  constructor(options: ClaudeAgentSdkDriverOptions = {}) {
    this.query = options.query ?? (sdkQuery as unknown as ClaudeQueryFn);
  }

  async available(manifest: AgentAdapterManifest, launcher: ProcessLauncher): Promise<boolean> {
    // Local launchers can run the SDK's bundled CLI; elsewhere the harness binary
    // must exist inside the environment.
    if (launcher.local) return true;
    return probeCommand(launcher, [manifest.binary, "--version"]);
  }

  async start(spec: TransportStartSpec): Promise<ClaudeAgentSdkSession> {
    const session = new ClaudeAgentSdkSession(spec, this.query);
    session.open();
    return session;
  }
}

/** Claude Code's subagent tool; `Task` is its older name. */
export const CLAUDE_SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const CLAUDE_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
const ZERO: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

export class ClaudeAgentSdkSession extends BaseTransportSession {
  readonly kind = "claude_agent_sdk" as const;
  private readonly input = new EventQueue<SDKUserMessage>();
  private readonly permissions = new PermissionBroker();
  private readonly toolNames = new Map<string, string>();
  private readonly abort = new AbortController();
  private q: ReturnType<ClaudeQueryFn> | null = null;
  private totals: Totals = { ...ZERO };
  private baseline: Totals | null;
  private model: string | null;
  private stderrTail = "";
  private stopping = false;
  private exitCode: number | null = null;
  /** Subagent tool calls allowed but not started yet, by tool_use_id. */
  private readonly subagentsPending = new Set<string>();
  /** Running subagents by agent_id. */
  private readonly subagentsRunning = new Set<string>();
  /** Context occupancy at the latest top-level model call. */
  private contextUsed: number | null = null;

  constructor(
    private readonly spec: TransportStartSpec,
    private readonly queryFn: ClaudeQueryFn,
  ) {
    super();
    this.model = spec.model;
    this.baseline = spec.resume_harness_session_id && spec.usage_baseline ? fromUsage(spec.usage_baseline) : null;
  }

  open(): void {
    const spec = this.spec;
    const resume = spec.resume_harness_session_id ?? null;
    // A caller-chosen UUID for new and forked sessions; a plain resume keeps its id.
    this.harnessId = resume && !spec.fork ? resume : randomUUID();

    const options: Options = {
      cwd: spec.launcher.workdir,
      env: claudeRunEnv(spec.env, spec.permission_mode),
      // Runs do not load the machine owner's user/local settings, plugins, skills
      // or MCP servers: only the repo's project settings (and CLAUDE.md) plus the
      // MCP servers Konductor passes.
      settingSources: ["project"],
      strictMcpConfig: true,
      abortController: this.abort,
      permissionMode: claudePermissionMode(spec.permission_mode),
      includePartialMessages: spec.adapter_transport.options.partial_messages !== false,
      mcpServers: claudeMcpServers(spec.mcp_servers),
      stderr: (data: string) => {
        this.stderrTail = (this.stderrTail + data).slice(-4000);
      },
      spawnClaudeCodeProcess: (options: SpawnOptions) => this.spawn(options),
    };
    if (spec.model) options.model = spec.model;
    if (spec.effort && CLAUDE_EFFORT_LEVELS.has(spec.effort)) options.effort = spec.effort as NonNullable<Options["effort"]>;
    // Native ceilings: the SDK stops the query itself (error_max_budget_usd /
    // error_max_turns). maxBudgetUsd counts spend since this query() started,
    // which is exactly one Konductor run; maxTurns counts agentic turns per message.
    if (spec.limits?.max_budget_usd) options.maxBudgetUsd = spec.limits.max_budget_usd;
    if (spec.limits?.max_turns) options.maxTurns = spec.limits.max_turns;
    options.hooks = this.hooks();
    if (resume) {
      options.resume = resume;
      if (spec.fork) {
        options.forkSession = true;
        options.sessionId = this.harnessId;
      }
    } else {
      options.sessionId = this.harnessId;
    }
    if (spec.permission_mode === "bypass") options.allowDangerouslySkipPermissions = true;
    else options.canUseTool = this.canUseTool;
    if (spec.system_prompt_append) {
      options.systemPrompt = { type: "preset", preset: "claude_code", append: spec.system_prompt_append };
    }
    const executable =
      typeof spec.adapter_transport.options.executable === "string"
        ? spec.adapter_transport.options.executable
        : spec.launcher.local
          ? null
          : (spec.binary ?? spec.manifest.binary);
    if (executable) options.pathToClaudeCodeExecutable = executable;

    this.emit({
      type: "run.started",
      kind: runKindFor(spec),
      transport: this.kind,
      harness_session_id: this.harnessId,
    });

    try {
      this.q = this.queryFn({ prompt: this.input, options });
    } catch (error) {
      const message = `Claude Agent SDK failed to start: ${errorMessage(error)}`;
      this.emitError(message, true);
      this.end("failed", null, message);
      return;
    }
    void this.consume();
    if (spec.initial_prompt) this.pushUser(spec.initial_prompt, spec.initial_prompt_author ?? "konductor");
  }

  /**
   * Subagent accounting through SDK hooks, which run in every permission mode
   * (bypass included). With a cap, a top-level subagent call past it is denied
   * before it starts, so the cap holds even when the model asks for more.
   */
  private hooks(): Partial<Record<"PreToolUse" | "PostToolUseFailure" | "SubagentStart" | "SubagentStop", HookCallbackMatcher[]>> {
    const cap = this.spec.max_subagents ?? null;
    const matcher = [...CLAUDE_SUBAGENT_TOOLS].join("|");
    const ok: HookJSONOutput = { continue: true };
    return {
      PreToolUse: [{
        matcher,
        hooks: [async (input: HookInput) => {
          if (input.hook_event_name !== "PreToolUse" || input.agent_id) return ok;
          const active = this.subagentsPending.size + this.subagentsRunning.size;
          if (cap !== null && active >= cap) {
            const message = `Subagent cap reached: ${active} of ${cap} running. Wait for one to finish, or do this part yourself.`;
            this.emit({ type: "limit.reached", limit: "subagents", enforcement: "konductor", limit_value: cap, observed: active, message });
            return {
              hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: message },
            };
          }
          this.subagentsPending.add(input.tool_use_id);
          return ok;
        }],
      }],
      PostToolUseFailure: [{
        matcher,
        hooks: [async (input: HookInput) => {
          if (input.hook_event_name === "PostToolUseFailure") this.subagentsPending.delete(input.tool_use_id);
          return ok;
        }],
      }],
      SubagentStart: [{
        hooks: [async (input: HookInput) => {
          if (input.hook_event_name !== "SubagentStart") return ok;
          const oldest = this.subagentsPending.values().next();
          if (!oldest.done) this.subagentsPending.delete(oldest.value);
          this.subagentsRunning.add(input.agent_id);
          this.emit({ type: "subagent.changed", agent_id: input.agent_id, agent_type: input.agent_type ?? null, state: "started", active: this.subagentsRunning.size });
          return ok;
        }],
      }],
      SubagentStop: [{
        hooks: [async (input: HookInput) => {
          if (input.hook_event_name !== "SubagentStop") return ok;
          if (this.subagentsRunning.delete(input.agent_id)) {
            this.emit({ type: "subagent.changed", agent_id: input.agent_id, agent_type: input.agent_type ?? null, state: "stopped", active: this.subagentsRunning.size });
          }
          return ok;
        }],
      }],
    };
  }

  private spawn(options: SpawnOptions): SpawnedProcess {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
    const proc = this.spec.launcher.spawn([options.command, ...options.args], {
      cwd: options.cwd ?? this.spec.launcher.workdir,
      env,
    });
    void proc.exited.then((code) => {
      this.exitCode = code;
    });
    options.signal?.addEventListener("abort", () => proc.kill("SIGTERM"), { once: true });
    return toSpawnedProcess(proc);
  }

  private pushUser(text: string, author: string | null): void {
    this.emit({ type: "message.user", text, author });
    this.input.push({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    });
  }

  async send(text: string, author: string | null = null): Promise<void> {
    if (this.ended) throw new Error("Claude session is not running.");
    this.pushUser(text, author);
  }

  async interrupt(): Promise<void> {
    if (!this.q || this.ended) return;
    await this.q.interrupt();
  }

  async respondPermission(requestId: string, decision: "allow" | "deny", optionId: string | null = null, message: string | null = null): Promise<void> {
    this.permissions.resolve(requestId, decision, optionId, message);
    this.emit({ type: "permission.resolved", request_id: requestId, decision, option_id: optionId, by: null });
  }

  async stop(): Promise<void> {
    if (this.ended) return;
    this.stopping = true;
    this.cancelPermissions();
    this.input.close();
    try {
      this.q?.close?.();
    } catch {
      // ignore
    }
    this.abort.abort();
    this.end("stopped", this.exitCode);
  }

  private cancelPermissions(): void {
    for (const id of this.permissions.cancelAll()) {
      this.emit({ type: "permission.resolved", request_id: id, decision: "cancelled", option_id: null, by: null });
    }
  }

  private readonly canUseTool: CanUseTool = async (toolName, input, opts) => {
    const requestId = opts.requestId || opts.toolUseID || randomUUID();
    const wait = this.permissions.wait(requestId);
    const options = [{ id: "allow", label: "Allow" }];
    if (opts.suggestions?.length && !opts.suppressAlwaysAllowRule) {
      options.push({ id: "allow_always", label: "Allow and don't ask again" });
    }
    options.push({ id: "deny", label: "Deny" });
    const onAbort = () => {
      if (this.permissions.has(requestId)) {
        this.permissions.resolve(requestId, "cancelled");
        this.emit({ type: "permission.resolved", request_id: requestId, decision: "cancelled", option_id: null, by: null });
      }
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    this.emit({
      type: "permission.requested",
      request_id: requestId,
      tool_name: toolName,
      summary: opts.title ?? summarizeTool(toolName, input),
      input,
      options,
    });
    const answer = await wait;
    opts.signal.removeEventListener("abort", onAbort);
    let result: PermissionResult;
    if (answer.decision === "allow") {
      result = { behavior: "allow", updatedInput: input, toolUseID: opts.toolUseID };
      if (answer.option_id === "allow_always" && opts.suggestions) result.updatedPermissions = opts.suggestions;
    } else {
      result = {
        behavior: "deny",
        message: answer.message ?? (answer.decision === "cancelled" ? "Permission request cancelled." : "Denied by the operator."),
        toolUseID: opts.toolUseID,
      };
    }
    return result;
  };

  private async consume(): Promise<void> {
    try {
      for await (const message of this.q!) {
        this.handle(message);
        if (this.ended) break;
      }
      if (this.ended) return;
      this.cancelPermissions();
      this.end(this.stopping ? "stopped" : "succeeded", this.exitCode ?? 0);
    } catch (error) {
      if (this.ended) return;
      this.cancelPermissions();
      if (this.stopping || this.abort.signal.aborted) return this.end("stopped", this.exitCode);
      const tail = this.stderrTail.trim().split("\n").slice(-5).join("\n");
      const message = errorMessage(error) + (tail ? `\n${tail}` : "");
      this.emitError(message, true);
      this.end("failed", this.exitCode, message);
    }
  }

  private handle(message: SDKMessage): void {
    switch (message.type) {
      case "system": {
        if (message.subtype === "init") {
          this.harnessId = message.session_id || this.harnessId;
          this.model = message.model || this.model;
          this.reportModel(message.model);
        } else if (message.subtype === "compact_boundary") {
          const meta = (message as { compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number } }).compact_metadata ?? {};
          this.emit({
            type: "context.compacted",
            trigger: meta.trigger === "manual" ? "manual" : "auto",
            pre_tokens: typeof meta.pre_tokens === "number" ? meta.pre_tokens : null,
            post_tokens: typeof meta.post_tokens === "number" ? meta.post_tokens : null,
          });
          if (typeof meta.post_tokens === "number") this.contextUsed = meta.post_tokens;
        }
        return;
      }
      case "conversation_reset": {
        // `/clear` starts the running totals over; keep the new conversation id.
        this.totals = { ...ZERO };
        this.baseline = null;
        if (message.session_id) this.harnessId = message.session_id;
        return;
      }
      case "stream_event": {
        if (message.parent_tool_use_id) return;
        const event = message.event as unknown as Record<string, unknown>;
        if (event.type === "message_start") {
          const id = (event.message as { id?: string } | undefined)?.id;
          if (id) this.streamMessageId = id;
          return;
        }
        if (event.type === "content_block_delta") {
          const delta = event.delta as { type?: string; text?: string } | undefined;
          if (delta?.type === "text_delta" && delta.text && this.streamMessageId) {
            this.emit({ type: "message.delta", message_id: this.streamMessageId, text: delta.text });
          }
        }
        return;
      }
      case "assistant": {
        const topLevel = !message.parent_tool_use_id;
        const content = message.message.content as unknown as Array<Record<string, unknown>>;
        for (const block of content) {
          if (block.type === "text" && topLevel && typeof block.text === "string" && block.text) {
            this.emit({ type: "message.assistant", message_id: message.message.id, text: block.text });
          } else if (block.type === "thinking" && topLevel && typeof block.thinking === "string" && block.thinking) {
            this.emit({ type: "thinking", text: block.thinking });
          } else if (block.type === "tool_use" && typeof block.id === "string") {
            const name = typeof block.name === "string" ? block.name : "tool";
            this.toolNames.set(block.id, name);
            this.emit({
              type: "tool.started",
              tool_call_id: block.id,
              name,
              input: block.input,
              paths: extractPaths(block.input),
            });
          }
        }
        if (message.error && topLevel) this.emitError(`Claude reported: ${message.error}`);
        if (topLevel) {
          // Per-call usage: what this request sent plus what it produced is what the
          // model holds going into the next call.
          const usage = (message.message as { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } }).usage;
          const held = usage
            ? (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0)
            : 0;
          if (held > 0) this.contextUsed = held;
        }
        return;
      }
      case "user": {
        const content = message.message.content;
        if (!Array.isArray(content)) return;
        for (const raw of content as unknown as Array<Record<string, unknown>>) {
          if (raw.type !== "tool_result" || typeof raw.tool_use_id !== "string") continue;
          this.emit({
            type: "tool.completed",
            tool_call_id: raw.tool_use_id,
            name: this.toolNames.get(raw.tool_use_id) ?? "tool",
            ok: raw.is_error !== true,
            output: truncateOutput(toolResultText(raw.content)),
            blob_ref: null,
          });
          this.toolNames.delete(raw.tool_use_id);
        }
        return;
      }
      case "result": {
        this.emitUsage(message.modelUsage, message.total_cost_usd);
        this.emitContext(message.modelUsage);
        if (message.subtype === "error_max_budget_usd") {
          const limit = this.spec.limits?.max_budget_usd ?? 0;
          const spent = roundUsd(this.totals.cost);
          const text = `Spend limit reached: $${spent.toFixed(2)} of $${limit.toFixed(2)}. Claude Code stopped the run.`;
          this.emit({ type: "limit.reached", limit: "budget", enforcement: "native", limit_value: limit, observed: spent, message: text });
          this.emit({ type: "turn.completed", stop_reason: message.subtype });
          // The budget covers the whole query, so any further message would fail too.
          void this.stop().catch(() => {});
          return;
        }
        if (message.subtype === "error_max_turns") {
          const limit = this.spec.limits?.max_turns ?? 0;
          const text = `Turn limit reached: ${limit} agentic turns for this message. Send another message to continue.`;
          this.emit({ type: "limit.reached", limit: "turns", enforcement: "native", limit_value: limit, observed: message.num_turns ?? null, message: text });
          this.emit({ type: "turn.completed", stop_reason: message.subtype });
          return;
        }
        if (message.subtype !== "success") {
          const errors = "errors" in message && Array.isArray(message.errors) ? message.errors.join("; ") : "";
          this.emitError(errors || `Turn ended with ${message.subtype}.`);
        }
        this.emit({ type: "turn.completed", stop_reason: message.stop_reason ?? message.subtype });
        return;
      }
      default:
        return;
    }
  }

  private streamMessageId: string | null = null;

  private emitContext(modelUsage: Record<string, { contextWindow?: number }> | undefined): void {
    if (this.contextUsed === null) return;
    const windows = Object.entries(modelUsage ?? {});
    const current = windows.find(([model]) => model === this.model) ?? windows[0];
    const window = current?.[1].contextWindow;
    this.emit({
      type: "context.updated",
      used_tokens: this.contextUsed,
      window_tokens: typeof window === "number" && window > 0 ? window : null,
    });
  }

  private emitUsage(
    modelUsage: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number }>,
    totalCost: number,
  ): void {
    const next: Totals = { ...ZERO };
    let lastModel: string | null = null;
    for (const [model, usage] of Object.entries(modelUsage ?? {})) {
      next.input += usage.inputTokens ?? 0;
      next.output += usage.outputTokens ?? 0;
      next.cacheRead += usage.cacheReadInputTokens ?? 0;
      next.cacheWrite += usage.cacheCreationInputTokens ?? 0;
      lastModel = model;
    }
    next.cost = typeof totalCost === "number" ? totalCost : 0;
    // A crashed session's final result may carry zeroed totals; never go backwards.
    if (next.input + next.output + next.cacheRead + next.cacheWrite === 0 && next.cost === 0) return;

    let prev = this.totals;
    if (this.baseline) {
      // First result after a resume includes the restored spend.
      prev = this.baseline;
      this.baseline = null;
    }
    this.totals = next;
    const delta: TokenUsage = {
      input_tokens: Math.max(0, next.input - prev.input),
      output_tokens: Math.max(0, next.output - prev.output),
      cache_read_tokens: Math.max(0, next.cacheRead - prev.cacheRead),
      cache_write_tokens: Math.max(0, next.cacheWrite - prev.cacheWrite),
      cost_usd: Math.max(0, roundUsd(next.cost - prev.cost)),
    };
    if (delta.input_tokens + delta.output_tokens + delta.cache_read_tokens + delta.cache_write_tokens === 0 && !delta.cost_usd) {
      return;
    }
    this.emit({ type: "usage", usage: delta, model: this.model ?? lastModel });
  }
}

/**
 * The child's environment. Auto memory is off so runs do not read or write the
 * owner's memory. API-key runs in ask mode get the 1-hour prompt cache: an
 * approval wait often outlasts the default 5 minutes, and a rewrite of the whole
 * context costs more than the dearer 1-hour cache writes. Subscriptions already
 * use 1 hour. An explicit value from the profile or host wins.
 */
export function claudeRunEnv(env: Record<string, string>, permissionMode: string | undefined): Record<string, string> {
  const next: Record<string, string> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ...env };
  const apiKey = Boolean(env["ANTHROPIC_API_KEY"]?.trim());
  if (apiKey && permissionMode === "ask" && !next["CLAUDE_CODE_PROMPT_CACHE_TTL"]) next["CLAUDE_CODE_PROMPT_CACHE_TTL"] = "1h";
  return next;
}

function fromUsage(usage: TokenUsage): Totals {
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_tokens,
    cacheWrite: usage.cache_write_tokens,
    cost: usage.cost_usd ?? 0,
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function toolResultText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .map((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text" ? (block as { text?: string }).text : null))
    .filter((text): text is string => typeof text === "string");
  return parts.length ? parts.join("\n") : null;
}

function summarizeTool(toolName: string, input: Record<string, unknown>): string {
  if (typeof input.command === "string") return `${toolName}: ${input.command}`;
  const paths = extractPaths(input);
  if (paths.length) return `${toolName}: ${paths.join(", ")}`;
  return `Use ${toolName}`;
}
