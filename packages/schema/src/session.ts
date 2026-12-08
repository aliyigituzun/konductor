import { z } from "zod";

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
  forked_from: SessionForkPointSchema.nullable().default(null),
  status: SessionStatusSchema,
  /** Run currently attached, if any. */
  active_run_id: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  feature_item_ids: z.array(z.string()).default([]),
  todo_ids: z.array(z.string()).default([]),
  decision_id: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  last_seq: z.number().int().nonnegative().default(0),
  usage: TokenUsageSchema.default({}),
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
  z.object({ type: z.literal("usage"), usage: TokenUsageSchema, model: z.string().nullable().default(null) }),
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
export type Session = z.infer<typeof SessionSchema>;
export type SessionEventPayload = z.infer<typeof SessionEventPayloadSchema>;
export type SessionEventType = SessionEventPayload["type"];
export type SessionEvent = z.infer<typeof SessionEventSchema>;
