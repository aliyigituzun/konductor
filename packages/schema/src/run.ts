import { z } from "zod";
import { AgentStatusSchema, AgentTransportSchema } from "./agent.js";
import { RunKindSchema, TokenUsageSchema } from "./session.js";
import { KickoffReportSchema, RunPolicySchema } from "./profile-policy.js";

export const RunSourceSchema = z.enum(["dashboard", "cli"]);
export const RunStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "stopped"]);
export const RunTaskStateSchema = z.enum(["started", "completed", "failed", "stopped"]);
/** Delivery of the initial task brief is tracked independently of process liveness. */
export const RunBootstrapStateSchema = z.enum(["starting", "awaiting_operator", "task_sent"]);
/**
 * How a launched agent is expected to work: alone, or as an orchestrator that
 * delegates to subagents of its own harness within the recorded limits.
 */
export const LaunchModeSchema = z.enum(["single", "orchestrator"]);
export const RunOrchestrationSchema = z.object({
  /** Upper bound on subagents running at once, as told to the orchestrator. */
  max_subagents: z.number().int().min(1),
  /** Model the subagents should use; null when the harness default applies. */
  subagent_model: z.string().nullable().default(null),
});

export const RunContextSchema = z.object({
  run_id: z.string(),
  profile_id: z.string(),
  feature_item_ids: z.array(z.string()).default([]),
  feature_item_id: z.string().nullable().optional(),
  /** Every to-do selected for this run; the first one is mirrored in todo_id. */
  todo_ids: z.array(z.string()).default([]),
  todo_id: z.string().nullable().optional(),
  source: RunSourceSchema,
});

export const RunSummarySchema = z.object({
  schema_version: z.enum(["0.1.0", "0.2.0", "0.3.0"]),
  id: z.string(),
  project_id: z.string(),
  repo_path: z.string(),
  profile_id: z.string(),
  profile_title: z.string(),
  /** Adapter manifest that drove this run. */
  adapter_id: z.string(),
  /** Short human-addressable name, unique among live agents. */
  slug: z.string(),
  /** Provider and model the agent was launched with; null when the harness default was used. */
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  /** Orchestration limits the run was launched with; null for a single agent. */
  orchestration: RunOrchestrationSchema.nullable().default(null),
  /** Session this run is attached to; legacy runs are migrated to one session each. */
  session_id: z.string().nullable().default(null),
  /** Why the run was attached: launch, resume, fork, takeover, or handback. */
  run_kind: RunKindSchema.default("launch"),
  environment_id: z.string().nullable().default(null),
  /** Exact usage from transport events; null for tmux runs. */
  usage: TokenUsageSchema.nullable().default(null),
  /** Effort, limits, and how each is enforced; null on runs recorded before policies. */
  policy: RunPolicySchema.nullable().default(null),
  /** Estimated size of the kickoff brief and what was trimmed from it. */
  kickoff: KickoffReportSchema.nullable().default(null),
  /** Runs recorded before the pipe mode was retired carry "headless" here. */
  transport: AgentTransportSchema.default("headless"),
  /** tmux session, window and pane, when transport is "tmux". */
  session_name: z.string().nullable().default(null),
  window_id: z.string().nullable().default(null),
  pane_id: z.string().nullable().default(null),
  /** Last observed live status; null once the run is finalized. */
  agent_status: AgentStatusSchema.nullable().default(null),
  /** Isolated checkout this agent worked in, when the profile requested one. */
  worktree_path: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  /** Every feature selected for this run, in the operator's launch order. */
  feature_item_ids: z.array(z.string()).default([]),
  /**
   * The first selected feature, retained for older clients and single-feature
   * integrations. New callers should use feature_item_ids.
   */
  feature_item_id: z.string().nullable(),
  /** Every to-do selected for this run, in the operator's launch order. */
  todo_ids: z.array(z.string()).default([]),
  /** The first selected to-do, retained for older clients. New callers should use todo_ids. */
  todo_id: z.string().nullable().optional(),
  feature_item_title: z.string().nullable().optional(),
  /** Decision whose chosen option this run was launched to carry out. */
  decision_id: z.string().nullable().optional(),
  prompt_excerpt: z.string(),
  prompt_packs: z.array(z.string()),
  source: RunSourceSchema,
  command: z.string(),
  env_summary: z.record(z.string(), z.string()),
  working_directory: z.string().optional(),
  status: RunStatusSchema,
  started_at: z.string().datetime(),
  ended_at: z.string().datetime().nullable(),
  exit_code: z.number().int().nullable(),
  log_path: z.string(),
  repo_log_path: z.string().nullable(),
  status_write_count: z.number().int().nonnegative().default(0),
  update_count: z.number().int().nonnegative().default(0),
  last_status_at: z.string().datetime().nullable().optional(),
  last_error: z.string().nullable().optional(),
  terminal_preview: z.string().default(""),
  /** A first-run dialog may delay task delivery without making the pane dead. */
  bootstrap_state: RunBootstrapStateSchema.optional(),
  bootstrap_reason: z.string().nullable().optional(),
});

export const HostStateSchema = z.object({
  schema_version: z.enum(["0.1.0", "0.2.0", "0.3.0"]),
  host_id: z.string(),
  started_at: z.string().datetime(),
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().nullable(),
});

export const ProjectImportantPathsSchema = z.object({
  repo_root: z.string(),
  config_path: z.string(),
  konductor_dir: z.string(),
  status_path: z.string(),
  updates_path: z.string(),
  telemetry_path: z.string(),
  history_dir: z.string(),
  runs_dir: z.string(),
  registry_path: z.string(),
  host_dir: z.string(),
});

export type RunSource = z.infer<typeof RunSourceSchema>;
export type RunStatus = z.infer<typeof RunStatusSchema>;
export type RunTaskState = z.infer<typeof RunTaskStateSchema>;
export type RunBootstrapState = z.infer<typeof RunBootstrapStateSchema>;
export type RunContext = z.infer<typeof RunContextSchema>;
export type LaunchMode = z.infer<typeof LaunchModeSchema>;
export type RunOrchestration = z.infer<typeof RunOrchestrationSchema>;
export type RunSummary = z.infer<typeof RunSummarySchema>;
export type HostState = z.infer<typeof HostStateSchema>;
export type ProjectImportantPaths = z.infer<typeof ProjectImportantPathsSchema>;
