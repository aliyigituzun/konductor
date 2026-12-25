import { z } from "zod";
import { EnvironmentKindSchema } from "./environment.js";

/**
 * Persistent agents: a task is what gets done, a persistent agent is who does it.
 * An agent has an identity, lives in one or more chats, remembers, and runs task
 * templates when asked or when a trigger fires. Agents are stored in the host
 * database (they carry instance-specific bots and people); task templates live in
 * the project repository.
 *
 * Bots are customer-owned: each Konductor instance runs its own Telegram bots and
 * its own Slack app, so messages go from the chat platform straight to the
 * instance and never through a relay.
 */

export const ChannelKindSchema = z.enum(["telegram", "slack"]);

/**
 * draft → testing (private chat only) → published; paused stops listening;
 * suspended is an administrator's stop switch; retired is final.
 */
export const PersistentAgentStatusSchema = z.enum(["draft", "testing", "published", "paused", "suspended", "retired"]);

export const AgentChatSchema = z.object({
  chat_id: z.string(),
  /** A forum topic (Telegram) or channel thread the agent is pinned to; null for the whole chat. */
  thread_id: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
});

export const AgentChannelSchema = z.object({
  kind: ChannelKindSchema,
  /** `ChatBot.id` that speaks for this agent. */
  bot_id: z.string(),
  /** Group chats and channels it lives in. Direct messages are always allowed. */
  chats: z.array(AgentChatSchema).default([]),
});

export const AgentScheduleSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  template_id: z.string(),
  /** Five-field cron in the host's time zone (or `time_zone`). */
  cron: z.string().refine((value) => value.trim().split(/\s+/).length === 5, "cron needs five fields."),
  time_zone: z.string().nullable().default(null),
  inputs: z.record(z.string(), z.unknown()).default({}),
  /** Where the run report goes; null means the agent's owner's direct messages. */
  chat: z.object({ bot_id: z.string(), chat_id: z.string(), thread_id: z.string().nullable().default(null) }).nullable().default(null),
  enabled: z.boolean().default(true),
});

export const AgentPeopleSchema = z.object({
  /** The human owner; reports of scheduled runs go to them. */
  owner_user_id: z.string().nullable().default(null),
  /** `linked_members`: anyone with a linked account who belongs to the project. */
  talkers: z.enum(["linked_members", "listed"]).default("linked_members"),
  talker_user_ids: z.array(z.string()).default([]),
  /** Who may approve this agent's gated actions besides the approval policy's approvers. */
  approver_user_ids: z.array(z.string()).default([]),
});

export const AgentMannersSchema = z.object({
  /**
   * `mention_only`: in groups, answer only commands, mentions and replies.
   * `watch`: see every message and speak when useful (needs privacy mode off; admin only).
   */
  group_mode: z.enum(["mention_only", "watch"]).default("mention_only"),
});

export const PersistentAgentBudgetSchema = z.object({
  per_run_usd: z.number().positive().nullable().default(null),
  per_day_usd: z.number().positive().nullable().default(null),
  per_month_usd: z.number().positive().nullable().default(null),
});

export const AgentMemorySchema = z.object({
  /** Memory entries tagged `agent:<id>` are this agent's own. */
  agent: z.boolean().default(true),
  /** Entries tagged `chat:<key>` belong to one chat. */
  chat: z.boolean().default(true),
  /** Read the project's memory digest. */
  project: z.boolean().default(true),
});

/**
 * What the agent may touch in free-form conversation. Task runs use their template's
 * tools instead. Same tool forms as a template's `tools`.
 */
export const AgentAccessSchema = z.object({
  tools: z.array(z.string().min(1)).default([
    "konductor.context.read",
    "konductor.features.read",
    "konductor.decisions.read",
    "mcp__konductor__memory_*",
  ]),
  environment: z.union([z.literal("none"), EnvironmentKindSchema]).default("none"),
  /** Tool to who approves each call, as in a template. */
  approvals: z.record(z.string(), z.enum(["none", "requester", "approver"])).default({}),
});

export const PersistentAgentSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Agent ids are lowercase letters, digits and -."),
  project_id: z.string(),
  /** Increments on every publish; drafts edit the next version. */
  version: z.number().int().positive().default(1),
  published_version: z.number().int().positive().nullable().default(null),
  status: PersistentAgentStatusSchema.default("draft"),
  name: z.string().min(1).max(64),
  avatar_url: z.string().url().nullable().default(null),
  /** Personality and operating rules (a SOUL.md). */
  soul: z.string().max(20_000).default(""),
  /** Execution policy (harness, model, environment); null means the project default. */
  profile_id: z.string().nullable().default(null),
  channels: z.array(AgentChannelSchema).default([]),
  /** Task templates the agent can run. */
  tasks: z.array(z.string()).default([]),
  /** Answer free-form requests within its access, not only template runs. */
  free_form: z.boolean().default(true),
  memory: AgentMemorySchema.default({}),
  access: AgentAccessSchema.default({}),
  schedules: z.array(AgentScheduleSchema).default([]),
  people: AgentPeopleSchema.default({}),
  manners: AgentMannersSchema.default({}),
  budget: PersistentAgentBudgetSchema.default({}),
  suspended_reason: z.string().nullable().default(null),
  created_by_user_id: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const PersistentAgentVersionSchema = z.object({
  agent_id: z.string(),
  version: z.number().int().positive(),
  published_at: z.string().datetime(),
  published_by_user_id: z.string().nullable().default(null),
  agent: PersistentAgentSchema,
});

/**
 * A bot account the instance owns. Telegram: a manager bot (creates the others) or
 * one bot per agent. Slack: one app per workspace, speaking as each agent by name
 * and icon.
 */
export const ChatBotSchema = z.object({
  id: z.string(),
  kind: ChannelKindSchema,
  role: z.enum(["manager", "agent", "app"]),
  /** Telegram bot user id, Slack team id. */
  external_id: z.string(),
  username: z.string().nullable().default(null),
  display_name: z.string().nullable().default(null),
  /** Agent this bot speaks for (Telegram agent bots). */
  agent_id: z.string().nullable().default(null),
  /** Default agent for direct messages to a shared bot or Slack app. */
  default_agent_id: z.string().nullable().default(null),
  /** Telegram: long polling locally, webhooks on a server. Slack: Socket Mode. */
  delivery: z.enum(["polling", "webhook", "socket"]),
  status: z.enum(["active", "disabled", "error"]).default("active"),
  error: z.string().nullable().default(null),
  /** Telegram bot settings read from getMe. */
  topics_enabled: z.boolean().default(false),
  can_manage_bots: z.boolean().default(false),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

/** A chat account linked to a Konductor member through a one-time link. */
export const ChatLinkSchema = z.object({
  channel: ChannelKindSchema,
  /** Telegram user id, Slack `<team>:<user>`. */
  external_user_id: z.string(),
  external_username: z.string().nullable().default(null),
  /** Konductor user; null is the local operator on an instance without sign-in. */
  user_id: z.string().nullable(),
  label: z.string(),
  linked_at: z.string().datetime(),
});

/**
 * One conversation an agent holds: a DM topic per task run or session, a group
 * topic, or a Slack thread. It maps the chat place to the session behind it.
 */
export const ChatThreadSchema = z.object({
  id: z.string(),
  channel: ChannelKindSchema,
  bot_id: z.string(),
  chat_id: z.string(),
  thread_id: z.string().nullable().default(null),
  agent_id: z.string(),
  project_id: z.string(),
  session_id: z.string().nullable().default(null),
  task_run_id: z.string().nullable().default(null),
  /** The member who opened it; their identity steers the session. */
  user_id: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export type ChannelKind = z.infer<typeof ChannelKindSchema>;
export type PersistentAgentStatus = z.infer<typeof PersistentAgentStatusSchema>;
export type AgentAccess = z.infer<typeof AgentAccessSchema>;
export type AgentChat = z.infer<typeof AgentChatSchema>;
export type AgentChannel = z.infer<typeof AgentChannelSchema>;
export type AgentSchedule = z.infer<typeof AgentScheduleSchema>;
export type AgentPeople = z.infer<typeof AgentPeopleSchema>;
export type PersistentAgentBudget = z.infer<typeof PersistentAgentBudgetSchema>;
export type PersistentAgent = z.infer<typeof PersistentAgentSchema>;
export type PersistentAgentInput = z.input<typeof PersistentAgentSchema>;
export type PersistentAgentVersion = z.infer<typeof PersistentAgentVersionSchema>;
export type ChatBot = z.infer<typeof ChatBotSchema>;
export type ChatLink = z.infer<typeof ChatLinkSchema>;
export type ChatThread = z.infer<typeof ChatThreadSchema>;

/** Statuses in which an agent listens to its chats. Testing listens to its owner only. */
export function agentListens(status: PersistentAgentStatus): boolean {
  return status === "published" || status === "testing";
}

/** Fields an agent version snapshots; lifecycle and bookkeeping are not versioned. */
export const AGENT_UNVERSIONED_FIELDS = ["status", "version", "published_version", "suspended_reason", "updated_at"] as const;
