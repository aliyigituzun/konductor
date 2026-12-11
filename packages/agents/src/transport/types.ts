import type {
  AdapterTransport,
  AgentAdapterManifest,
  ReasoningEffort,
  AgentStatus,
  RunKind,
  SessionEventPayload,
  StructuredTransportKind,
  TokenUsage,
  TransportCapabilities,
  TransportKind,
} from "@konductor/schema";

// ---------------------------------------------------------------------------
// Process abstraction
// ---------------------------------------------------------------------------

/**
 * A process running inside an environment. The environments package implements
 * this for every kind (local, worktree, docker, sandboxes); transports never call
 * Bun.spawn / child_process directly.
 */
export interface EnvProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  /** Resolves with the exit code (null when killed by a signal or unknown). */
  readonly exited: Promise<number | null>;
  kill(signal?: NodeJS.Signals): void;
}

export type ProcessSpawnOptions = { cwd?: string; env?: Record<string, string> };

export interface ProcessLauncher {
  spawn(argv: string[], opts: ProcessSpawnOptions): EnvProcess;
  /** Working directory of the checkout inside the environment. */
  readonly workdir: string;
  /**
   * True when processes run on the host machine itself. Transports use this to
   * decide whether host-side paths (e.g. the Claude Agent SDK's bundled CLI) are
   * reachable from inside the environment. Absent means "not local".
   */
  readonly local?: boolean;
}

// ---------------------------------------------------------------------------
// Transport contract
// ---------------------------------------------------------------------------

export type McpStdioServerSpec = {
  type: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
};
export type McpHttpServerSpec = {
  type: "http";
  url: string;
  headers: Record<string, string>;
};
export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec;

export type PermissionMode = "ask" | "accept_edits" | "bypass";

export interface TransportStartSpec {
  session_id: string;
  run_id: string;
  manifest: AgentAdapterManifest;
  adapter_transport: AdapterTransport;
  launcher: ProcessLauncher;
  /** Full environment for the harness process (already cleaned by buildHarnessEnv). */
  env: Record<string, string>;
  model: string | null;
  provider: string | null;
  system_prompt_append?: string;
  /** First user message; null starts the harness idle. */
  initial_prompt: string | null;
  /** Author recorded on the initial `message.user` event; defaults to "konductor". */
  initial_prompt_author?: string | null;
  mcp_servers: Record<string, McpServerSpec>;
  permission_mode: PermissionMode;
  /** Harness session/thread id to resume (or fork from when `fork` is set). */
  resume_harness_session_id?: string | null;
  fork?: boolean;
  /** Overrides the run kind reported on `run.started` (e.g. "handback"). */
  run_kind?: RunKind;
  /** Profile `binary` override; used for stdio transports' argv[0]. */
  binary?: string | null;
  /**
   * Cumulative usage the harness already reported for this harness session in
   * earlier runs. Harnesses that restore their running totals on resume (Claude
   * Code) report them again; the transport subtracts this so usage events stay
   * per-run deltas.
   */
  usage_baseline?: TokenUsage | null;
  /** Reasoning effort; passed only by transports whose capabilities list it. */
  effort?: ReasoningEffort | null;
  /** Native run ceilings, for transports that hold them themselves. */
  limits?: { max_budget_usd: number | null; max_turns: number | null } | null;
  /** Cap on concurrently running harness subagents, for transports that can refuse one. */
  max_subagents?: number | null;
}

export interface TransportSession {
  readonly kind: TransportKind;
  /** The harness's own session/thread id; may become known only after start. */
  readonly harnessSessionId: string | null;
  /** Normalized events. Single consumer; the iterator ends after `run.ended`. */
  events(): AsyncIterable<SessionEventPayload>;
  send(text: string, author?: string | null): Promise<void>;
  interrupt(): Promise<void>;
  /** `message` explains a denial to the harness where its protocol allows it. */
  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    optionId?: string | null,
    message?: string | null,
  ): Promise<void>;
  /** Ends the run (`run.ended` outcome "stopped"). Idempotent. */
  stop(): Promise<void>;
}

export interface AgentTransportDriver {
  readonly kind: TransportKind;
  readonly capabilities: TransportCapabilities;
  available(manifest: AgentAdapterManifest, launcher: ProcessLauncher): Promise<boolean>;
  start(spec: TransportStartSpec): Promise<TransportSession>;
}

export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportError";
  }
}

// ---------------------------------------------------------------------------
// Event queue
// ---------------------------------------------------------------------------

/**
 * Unbounded single-consumer async queue. `push` after `close` is ignored, so a
 * transport can close on `run.ended` without guarding every late callback.
 */
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve({ value: item, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
      return: async () => ({ value: undefined, done: true }),
    };
  }
}

// ---------------------------------------------------------------------------
// Status from events
// ---------------------------------------------------------------------------

/**
 * The AgentStatus an event implies on its own (spec: "Status from events"), or
 * null when the event says nothing about status. `blocked` lasts until the
 * permission resolves; use StatusTracker to account for that.
 */
export function derivedStatus(event: SessionEventPayload): AgentStatus | null {
  switch (event.type) {
    case "run.started":
      return "starting";
    case "message.user":
    case "message.delta":
    case "message.assistant":
    case "thinking":
    case "tool.started":
    case "tool.completed":
    case "permission.resolved":
      return "working";
    case "turn.completed":
      return "idle";
    case "permission.requested":
      return "blocked";
    case "run.ended":
      if (event.outcome === "failed") return "dead";
      // A handoff ends this run but not the session; the next run reports status.
      if (event.outcome === "handed_off") return null;
      return "done";
    case "status.changed":
      switch (event.status) {
        case "starting":
        case "working":
        case "idle":
        case "blocked":
        case "done":
          return event.status;
        case "failed":
          return "dead";
        default:
          return null;
      }
    default:
      return null;
  }
}

/** Folds events into the current AgentStatus, keeping `blocked` while any permission is open. */
export class StatusTracker {
  private readonly pending = new Set<string>();
  private base: AgentStatus = "starting";

  apply(event: SessionEventPayload): AgentStatus {
    if (event.type === "permission.requested") this.pending.add(event.request_id);
    if (event.type === "permission.resolved") this.pending.delete(event.request_id);
    if (event.type === "run.ended") this.pending.clear();
    const next = derivedStatus(event);
    if (next && next !== "blocked") this.base = next;
    return this.status;
  }

  get status(): AgentStatus {
    if (this.pending.size > 0 && this.base !== "done" && this.base !== "dead") return "blocked";
    return this.base;
  }
}

// ---------------------------------------------------------------------------
// Selection and takeover
// ---------------------------------------------------------------------------

/**
 * Transports to try for a manifest, in order: the profile's pin (when the manifest
 * declares it, or when it is `tmux`), otherwise the manifest's structured
 * transports in preference order, then `tmux` as the fallback.
 */
export function transportCandidates(
  manifest: AgentAdapterManifest,
  profilePin?: TransportKind | null,
): Array<{ kind: TransportKind; adapter_transport: AdapterTransport | null }> {
  if (profilePin === "tmux") return [{ kind: "tmux", adapter_transport: null }];
  const declared = manifest.transports.map((t) => ({ kind: t.kind as TransportKind, adapter_transport: t }));
  if (profilePin && profilePin !== "headless") {
    const pinned = declared.find((c) => c.kind === profilePin);
    if (pinned) return [pinned, { kind: "tmux", adapter_transport: null }];
    // managed_agents needs no adapter block; a pin to it is honored as-is.
    if (profilePin === "managed_agents") {
      return [
        { kind: "managed_agents", adapter_transport: defaultAdapterTransport("managed_agents") },
        { kind: "tmux", adapter_transport: null },
      ];
    }
  }
  return [...declared, { kind: "tmux", adapter_transport: null }];
}

export function defaultAdapterTransport(kind: StructuredTransportKind): AdapterTransport {
  return { kind, argv: [], takeover_args: null, options: {} };
}

export type TransportSelection = {
  driver: AgentTransportDriver;
  /** Null for tmux. */
  adapter_transport: AdapterTransport | null;
};

/**
 * First available structured transport for the manifest (honoring a profile pin),
 * else the tmux driver. `drivers` maps kind → driver; pass the ones the host has
 * configured (see `defaultTransportDrivers`).
 */
export async function selectTransport(
  manifest: AgentAdapterManifest,
  profilePin: TransportKind | null | undefined,
  context: {
    launcher: ProcessLauncher;
    drivers: Partial<Record<TransportKind, AgentTransportDriver>>;
  },
): Promise<TransportSelection> {
  for (const candidate of transportCandidates(manifest, profilePin)) {
    const driver = context.drivers[candidate.kind];
    if (!driver) continue;
    if (candidate.kind === "tmux") return { driver, adapter_transport: null };
    try {
      if (await driver.available(manifest, context.launcher)) {
        return { driver, adapter_transport: candidate.adapter_transport };
      }
    } catch {
      // An availability probe that throws is "not available", not a launch failure.
    }
  }
  const tmux = context.drivers.tmux;
  if (!tmux) throw new TransportError(`No transport available for adapter "${manifest.id}".`);
  return { driver: tmux, adapter_transport: null };
}

/**
 * Interactive CLI argv that takes a structured session over in tmux:
 * `[binary, ...takeover_args]` with `{{session_id}}` substituted. Falls back to the
 * manifest's `resume` invocation. Null when the adapter declares neither.
 */
export function takeoverArgv(
  manifest: AgentAdapterManifest,
  adapterTransport: AdapterTransport | null | undefined,
  harnessSessionId: string,
  binary?: string | null,
): string[] | null {
  const args = adapterTransport?.takeover_args ?? manifest.resume?.args ?? null;
  if (!args) return null;
  const resolved = args.map((arg) => arg.split("{{session_id}}").join(harnessSessionId));
  return [binary ?? manifest.binary, ...resolved];
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const PATH_KEYS = ["file_path", "path", "notebook_path", "filePath", "filename", "file", "target_file"];

/** File paths a tool input names (top level, plus `paths`/`files` arrays and `edits[].file_path`). */
export function extractPaths(input: unknown): string[] {
  const out = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || depth > 2) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of PATH_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim()) out.add(candidate);
    }
    for (const key of ["paths", "files"]) {
      const list = record[key];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) out.add(item);
          else visit(item, depth + 1);
        }
      }
    }
    for (const key of ["edits", "changes"]) {
      if (Array.isArray(record[key])) visit(record[key], depth + 1);
    }
  };
  visit(input, 0);
  return [...out];
}

export function runKindFor(spec: Pick<TransportStartSpec, "run_kind" | "resume_harness_session_id" | "fork">): RunKind {
  if (spec.run_kind) return spec.run_kind;
  if (spec.resume_harness_session_id) return spec.fork ? "fork" : "resume";
  return "launch";
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** Cap on tool output text carried inline in events; the store may truncate further. */
export const TOOL_OUTPUT_LIMIT = 16_000;

export function truncateOutput(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  return text.length > TOOL_OUTPUT_LIMIT ? `${text.slice(0, TOOL_OUTPUT_LIMIT)}\n…[truncated]` : text;
}

type RunEndedOutcome = Extract<SessionEventPayload, { type: "run.ended" }>["outcome"];

/**
 * Shared session plumbing: an event queue that closes after exactly one
 * `run.ended`, and the harness session id.
 */
export abstract class BaseTransportSession implements TransportSession {
  abstract readonly kind: TransportKind;
  protected readonly queue = new EventQueue<SessionEventPayload>();
  protected harnessId: string | null = null;
  protected ended = false;

  get harnessSessionId(): string | null {
    return this.harnessId;
  }

  events(): AsyncIterable<SessionEventPayload> {
    return this.queue;
  }

  protected emit(event: SessionEventPayload): void {
    if (this.ended) return;
    this.queue.push(event);
  }

  private lastReportedModel: string | null = null;

  /** Record the model the harness names, once per change. */
  protected reportModel(model: string | null | undefined): void {
    if (!model || model === this.lastReportedModel) return;
    this.lastReportedModel = model;
    this.emit({ type: "model.reported", model });
  }

  protected emitError(message: string, fatal = false): void {
    this.emit({ type: "error", message, fatal });
  }

  protected end(outcome: RunEndedOutcome, exitCode: number | null = null, error: string | null = null): void {
    if (this.ended) return;
    this.queue.push({ type: "run.ended", outcome, exit_code: exitCode, error });
    this.ended = true;
    this.queue.close();
  }

  abstract send(text: string, author?: string | null): Promise<void>;
  abstract interrupt(): Promise<void>;
  abstract respondPermission(requestId: string, decision: "allow" | "deny", optionId?: string | null, message?: string | null): Promise<void>;
  abstract stop(): Promise<void>;
}
