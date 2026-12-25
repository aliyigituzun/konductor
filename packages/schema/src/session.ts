import { z } from "zod";
import { TraceContextSchema } from "./trace.js";
import { ActionClassSchema, ActorSchema, ApprovalStatusSchema, ApprovalTierSchema } from "./approvals.js";

/**
 * How Konductor talks to a harness.
 *
 * Structured transports (`claude_agent_sdk`, `codex_app_server`, `acp`,
 * `managed_agents`) deliver typed events. `tmux` scrapes a terminal and exists for
 * takeover and for harnesses with no structured protocol. `headless` only parses
 * run history from the retired pipe mode.
 */
export const TransportKindSchema = z.enum([
  "claude_agent_sdk",
  "codex_app_server",
  "acp",
  "managed_agents",
  "tmux",
  "headless",
]);
export const StructuredTransportKindSchema = z.enum([
  "claude_agent_sdk",
  "codex_app_server",
  "acp",
  "managed_agents",
]);

export const TransportCapabilitiesSchema = z.object({
  resume: z.boolean(),
  /** The harness can fork its own session; otherwise Konductor primes a fresh one. */
  native_fork: z.boolean(),
  interrupt: z.boolean(),
  permission_prompts: z.boolean(),
  usage_events: z.boolean(),
  tool_events: z.boolean(),
  /** The session can be handed to an interactive CLI in tmux and back. */
  takeover: z.boolean(),
});

export const SessionStatusSchema = z.enum([
  "starting",
  "working",
  "idle",
  "blocked",
  /** No transport attached; resumable. */
  "suspended",
  "done",
  "failed",
  "archived",
]);

export const SessionVisibilitySchema = z.enum(["private", "project"]);

/** Why a run was attached to its session. */
export const RunKindSchema = z.enum(["launch", "resume", "fork", "takeover", "handback"]);

export const SessionForkPointSchema = z.object({
  session_id: z.string(),
  /** Last parent event included in the fork. */
  seq: z.number().int().nonnegative(),
});

export const TokenUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative().default(0),
  output_tokens: z.number().int().nonnegative().default(0),
  cache_read_tokens: z.number().int().nonnegative().default(0),
  cache_write_tokens: z.number().int().nonnegative().default(0),
  /** USD, when the harness reports it. */
  cost_usd: z.number().nonnegative().nullable().default(null),
});

/**
 * Live context-window occupancy as last reported by the harness: what the model
 * is holding now, which is not the same as cumulative usage.
 */
export const ContextOccupancySchema = z.object({
  used_tokens: z.number().int().nonnegative(),
  /** Model context window, when the harness reports it. */
  window_tokens: z.number().int().positive().nullable().default(null),
  at: z.string().datetime(),
});

export const SessionSchema = z.object({
  schema_version: z.literal("1.0.0").default("1.0.0"),
  id: z.string(),
  project_id: z.string(),
  profile_id: z.string(),
  adapter_id: z.string(),
  title: z.string(),
  /** Transport currently (or last) attached. */
  transport: TransportKindSchema,
  environment_id: z.string().nullable().default(null),
  /** The harness's own session/thread id, used to resume it. */
  harness_session_id: z.string().nullable().default(null),
  /** Dashboard user who owns the session; null on an instance without authentication. */
  owner_user_id: z.string().nullable().default(null),
  visibility: SessionVisibilitySchema.default("project"),
  /** A deferred approval request for this session is pending (dashboard badge). */
  waiting_approval: z.boolean().default(false),
  forked_from: SessionForkPointSchema.nullable().default(null),
  status: SessionStatusSchema,
  /** Run currently attached, if any. */
  active_run_id: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
  /** The model asked for at launch; null runs the harness's own default. */
  model: z.string().nullable().default(null),
  /** The model the harness last said it is running; null until it says. */
  reported_model: z.string().nullable().default(null),
  feature_item_ids: z.array(z.string()).default([]),
  todo_ids: z.array(z.string()).default([]),
  /** Project repository the session works in; null is the project's own. */
  repository_id: z.string().nullable().default(null),
  decision_id: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  last_seq: z.number().int().nonnegative().default(0),
  usage: TokenUsageSchema.default({}),
  /** Latest context occupancy; null when the transport does not report it. */
  context: ContextOccupancySchema.nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  last_activity_at: z.string().datetime().nullable().default(null),
});

const ToolCallBase = z.object({
  tool_call_id: z.string(),
  name: z.string(),
});

/**
 * Normalized event payloads. Transports translate harness output into these; the
 * host never parses harness output itself.
 */
export const SessionEventPayloadSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.created"), title: z.string() }),
  z.object({ type: z.literal("session.forked"), from: SessionForkPointSchema }),
  z.object({
    type: z.literal("run.started"),
    kind: RunKindSchema,
    transport: TransportKindSchema,
    harness_session_id: z.string().nullable().default(null),
  }),
  z.object({
    type: z.literal("run.ended"),
    outcome: z.enum(["succeeded", "failed", "stopped", "handed_off"]),
    exit_code: z.number().int().nullable().default(null),
    error: z.string().nullable().default(null),
  }),
  z.object({
    type: z.literal("status.changed"),
    status: SessionStatusSchema,
    reason: z.string().nullable().default(null),
  }),
  z.object({
    type: z.literal("message.user"),
    text: z.string(),
    /** Dashboard user or "konductor" for briefs and kickoff messages. */
    author: z.string().nullable().default(null),
  }),
  /** Streaming chunk; consumers may drop these once message.assistant arrives. */
  z.object({ type: z.literal("message.delta"), message_id: z.string(), text: z.string() }),
  z.object({ type: z.literal("message.assistant"), message_id: z.string(), text: z.string() }),
  z.object({ type: z.literal("thinking"), text: z.string() }),
  ToolCallBase.extend({
    type: z.literal("tool.started"),
    input: z.unknown().optional(),
    /** File paths the tool input names, when the transport can tell. */
    paths: z.array(z.string()).default([]),
  }),
  ToolCallBase.extend({
    type: z.literal("tool.completed"),
    ok: z.boolean(),
    /** Possibly truncated; see blob_ref. */
    output: z.string().nullable().default(null),
    blob_ref: z.string().nullable().default(null),
  }),
  z.object({
    type: z.literal("permission.requested"),
    request_id: z.string(),
    tool_name: z.string().nullable().default(null),
    summary: z.string(),
    input: z.unknown().optional(),
    options: z.array(z.object({ id: z.string(), label: z.string() })).default([]),
  }),
  z.object({
    type: z.literal("permission.resolved"),
    request_id: z.string(),
    decision: z.enum(["allow", "deny", "cancelled"]),
    option_id: z.string().nullable().default(null),
    by: z.string().nullable().default(null),
  }),
  z.object({ type: z.literal("turn.completed"), stop_reason: z.string().nullable().default(null) }),
  /** The harness named the model it is running, at start or after a change. */
  z.object({ type: z.literal("model.reported"), model: z.string().min(1) }),
  z.object({ type: z.literal("usage"), usage: TokenUsageSchema, model: z.string().nullable().default(null) }),
  /** Context-window occupancy after a turn; replaces, never sums. */
  z.object({
    type: z.literal("context.updated"),
    used_tokens: z.number().int().nonnegative(),
    window_tokens: z.number().int().positive().nullable().default(null),
  }),
  /** The harness compacted its conversation. */
  z.object({
    type: z.literal("context.compacted"),
    trigger: z.enum(["auto", "manual"]),
    pre_tokens: z.number().int().nonnegative().nullable().default(null),
    post_tokens: z.number().int().nonnegative().nullable().default(null),
  }),
  /**
   * A run limit was reached. `enforcement` says who held it: the harness itself
   * (`native`) or Konductor stopping the run after observing usage (`konductor`).
   */
  z.object({
    type: z.literal("limit.reached"),
    limit: z.enum(["budget", "turns", "subagents"]),
    enforcement: z.enum(["native", "konductor"]),
    limit_value: z.number(),
    observed: z.number().nullable().default(null),
    message: z.string(),
  }),
  /** A harness subagent started or stopped (when the transport reports it). */
  z.object({
    type: z.literal("subagent.changed"),
    agent_id: z.string(),
    agent_type: z.string().nullable().default(null),
    state: z.enum(["started", "stopped"]),
    active: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("transport.handoff"),
    from: TransportKindSchema,
    to: TransportKindSchema,
    by: z.string().nullable().default(null),
  }),
  z.object({ type: z.literal("terminal.output"), text: z.string() }),
  z.object({
    type: z.literal("memory.accessed"),
    action: z.enum(["search", "read", "write", "forget"]),
    entry_ids: z.array(z.string()).default([]),
    query: z.string().nullable().default(null),
  }),
  z.object({
    type: z.literal("environment.changed"),
    environment_id: z.string(),
    state: z.string(),
  }),
  z.object({
    type: z.literal("approval.requested"),
    approval_id: z.string(),
    class: ActionClassSchema,
    tier: ApprovalTierSchema,
    summary: z.string(),
    delivery: z.enum(["inline", "deferred"]),
  }),
  z.object({
    type: z.literal("approval.resolved"),
    approval_id: z.string(),
    status: ApprovalStatusSchema,
    by: z.string().nullable().default(null),
    reason: z.string().nullable().default(null),
  }),
  z.object({
    type: z.literal("approval.executed"),
    approval_id: z.string(),
    ok: z.boolean(),
    detail: z.string(),
  }),
  /**
   * A commit the agent made, recognised from a completed `git commit` tool call. The
   * dashboard's Now score draws these as dots on the session's lane.
   */
  z.object({
    type: z.literal("git.commit"),
    sha: z.string(),
    message: z.string(),
    branch: z.string().nullable().default(null),
  }),
  z.object({ type: z.literal("error"), message: z.string(), fatal: z.boolean().default(false) }),
  /** Harness-specific record kept for debugging; never required by consumers. */
  z.object({ type: z.literal("raw"), transport: TransportKindSchema, data: z.unknown() }),
]);

export const SessionEventSchema = z.object({
  session_id: z.string(),
  /** Assigned by the store, strictly increasing per session, starting at 1. */
  seq: z.number().int().positive(),
  run_id: z.string().nullable(),
  at: z.string().datetime(),
  /**
   * Who caused the event (rule R3). Null means the session's own agent, acting for
   * the session's owner, or Konductor itself.
   */
  actor: ActorSchema.nullable().default(null),
  /** Where this event sits in the session's trace (shared with the fleet's event log). */
  trace: TraceContextSchema.optional(),
  payload: SessionEventPayloadSchema,
});

export type TransportKind = z.infer<typeof TransportKindSchema>;
export type StructuredTransportKind = z.infer<typeof StructuredTransportKindSchema>;
export type TransportCapabilities = z.infer<typeof TransportCapabilitiesSchema>;
export type SessionStatus = z.infer<typeof SessionStatusSchema>;
export type SessionVisibility = z.infer<typeof SessionVisibilitySchema>;
export type RunKind = z.infer<typeof RunKindSchema>;
export type SessionForkPoint = z.infer<typeof SessionForkPointSchema>;
export type TokenUsage = z.infer<typeof TokenUsageSchema>;
export type ContextOccupancy = z.infer<typeof ContextOccupancySchema>;
export type Session = z.infer<typeof SessionSchema>;
export type SessionEventPayload = z.infer<typeof SessionEventPayloadSchema>;
export type SessionEventType = SessionEventPayload["type"];
export type SessionEvent = z.infer<typeof SessionEventSchema>;
