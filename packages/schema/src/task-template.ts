import { z } from "zod";
import { EnvironmentKindSchema } from "./environment.js";

/**
 * Task templates: packaged, versioned workflows. A template says what goes in, what
 * the agent may touch, what comes out, and how the result is checked; the
 * instructions are one small part of it. Templates live in the project repository
 * (`konductor/tasks/<id>.yaml`) so they are versioned with the code; every run is
 * pinned to the exact template body it started from.
 */

export const TASK_TEMPLATES_DIR = "konductor/tasks";
/** Skill folders (`<name>/SKILL.md`) a template may name; `.claude/skills` is read too. */
export const TASK_SKILLS_DIRS = ["konductor/skills", ".claude/skills"] as const;

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

export const TaskInputTypeSchema = z.enum(["string", "text", "number", "boolean", "enum", "url", "files"]);

export const TaskInputFieldSchema = z.object({
  type: TaskInputTypeSchema,
  required: z.boolean().default(false),
  description: z.string().optional(),
  /** `enum` choices. */
  options: z.array(z.string()).optional(),
  /** `files`: accepted extensions, without the dot. */
  accept: z.array(z.string()).optional(),
  default: z.unknown().optional(),
});

export const TaskContextSchema = z.object({
  /** Repository paths the brief references (files or folders). */
  paths: z.array(z.string()).default([]),
  /** Docs pages (wiki paths) the brief references. */
  docs: z.array(z.string()).default([]),
  /** Include the project memory block. */
  memory: z.boolean().default(true),
  /** Connector ids (MCP servers) the run expects; listed in the brief. */
  connectors: z.array(z.string()).default([]),
});

export const TaskOutputKindSchema = z.enum([
  "todo",
  "doc_page",
  "pull_request",
  "chat_message",
  "decision",
  "preview",
  "asset_variation",
]);

/** A check is a command that must exit 0, or a criterion the agent proves with evidence. */
export const TaskCheckSchema = z.union([
  z.string().min(1).transform((criterion) => ({ kind: "criterion" as const, name: criterion, criterion })),
  z.object({
    command: z.string().min(1),
    name: z.string().optional(),
    timeout_seconds: z.number().int().min(1).max(3600).default(300),
  }).transform((check) => ({ kind: "command" as const, name: check.name ?? check.command, command: check.command, timeout_seconds: check.timeout_seconds })),
  z.object({ criterion: z.string().min(1), name: z.string().optional() })
    .transform((check) => ({ kind: "criterion" as const, name: check.name ?? check.criterion, criterion: check.criterion })),
]);

/** Who answers a tool call the template gates. */
export const TaskApproverSchema = z.enum(["none", "requester", "approver"]);

export const TaskBudgetSchema = z.object({
  usd: z.number().positive().optional(),
  minutes: z.number().positive().optional(),
  tokens: z.number().int().positive().optional(),
});

/**
 * How far a template is trusted. Shadow runs never send outputs anywhere; gated runs
 * ask for approval on every gated action; autonomous runs keep approvals only where
 * the template lists them.
 */
export const TaskModeSchema = z.enum(["shadow", "gated", "autonomous"]);

export const TaskEvalCaseSchema = z.object({
  name: z.string().min(1),
  inputs: z.record(z.string(), z.unknown()).default({}),
  /** Extra criteria this example's output must meet, on top of the template's checks. */
  expect: z.array(z.string()).default([]),
  notes: z.string().optional(),
});

/** A trigger string, or an already-parsed trigger (stored templates re-parse from `raw`). */
export const TaskTriggerSchema = z.union([z.string().min(1), z.object({ raw: z.string().min(1) }).transform((value) => value.raw)]).transform((raw, ctx) => {
  const trigger = parseTaskTrigger(raw);
  if (!trigger) {
    ctx.addIssue({ code: "custom", message: `Unknown trigger "${raw}". Use manual, command:/name, schedule:<cron>, upload:<input> or event:<name>.` });
    return z.NEVER;
  }
  return trigger;
});

export type TaskTrigger =
  | { kind: "manual"; raw: string }
  | { kind: "command"; command: string; raw: string }
  | { kind: "schedule"; cron: string; raw: string }
  | { kind: "upload"; input: string; raw: string }
  | { kind: "event"; event: string; raw: string };

export function parseTaskTrigger(raw: string): TaskTrigger | null {
  const value = raw.trim();
  if (value === "manual") return { kind: "manual", raw: value };
  const colon = value.indexOf(":");
  if (colon < 0) return null;
  const head = value.slice(0, colon);
  const rest = value.slice(colon + 1).trim();
  if (!rest) return null;
  switch (head) {
    case "command": {
      const command = rest.replace(/^\//, "");
      return /^[a-z0-9_]{1,32}$/.test(command) ? { kind: "command", command, raw: value } : null;
    }
    case "schedule": return rest.split(/\s+/).length === 5 ? { kind: "schedule", cron: rest, raw: value } : null;
    case "upload": return { kind: "upload", input: rest, raw: value };
    case "event": return { kind: "event", event: rest, raw: value };
    default: return null;
  }
}

export const TaskTemplateSchema = z.object({
  id: z.string().regex(ID, "Template ids are lowercase letters, digits, - and _."),
  version: z.string().regex(SEMVER, "version is MAJOR.MINOR.PATCH."),
  owner: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  /** What the agent is asked to do. Short: the other fields carry the structure. */
  instructions: z.string().default(""),
  inputs: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), TaskInputFieldSchema).default({}),
  context: TaskContextSchema.default({}),
  skills: z.array(z.string().regex(ID)).default([]),
  /**
   * Tools the run may call: harness tool names (`Read`, `Edit`, `Bash`), MCP names
   * (`mcp__konductor__create_todo`), Konductor aliases (`konductor.todos.create`), or
   * a trailing `*` glob. Anything else is denied.
   */
  tools: z.array(z.string().min(1)).default([]),
  /** `none` runs on the host with no repository tools. */
  environment: z.union([z.literal("none"), EnvironmentKindSchema]).default("none"),
  /** Tool (same forms as `tools`) to who approves each call. */
  approvals: z.record(z.string(), TaskApproverSchema).default({}),
  outputs: z.array(TaskOutputKindSchema).default(["chat_message"]),
  checks: z.array(TaskCheckSchema).default([]),
  triggers: z.array(TaskTriggerSchema).default(["manual"]),
  budget: TaskBudgetSchema.default({}),
  /** Agent profile to run with; absent means the agent's, else the project default. */
  profile_id: z.string().optional(),
  mode: TaskModeSchema.default("gated"),
  /** How many times a failed check is handed back to the agent to fix. */
  max_check_retries: z.number().int().min(0).max(5).default(2),
  changelog: z.array(z.object({ version: z.string().regex(SEMVER), note: z.string() })).default([]),
  evals: z.array(TaskEvalCaseSchema).default([]),
});

export const TaskRunStatusSchema = z.enum([
  /** The run waits for required inputs in its chat. */
  "collecting_inputs",
  "running",
  "checking",
  /** A failed check was handed back to the agent. */
  "retrying",
  "succeeded",
  "failed",
  "stopped",
]);

export const TaskRunOutputSchema = z.object({
  kind: TaskOutputKindSchema,
  /** Konductor object id (to-do id, decision id, doc path) or external id (PR number). */
  ref: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
  url: z.string().nullable().default(null),
  /** `chat_message` outputs carry their text. */
  text: z.string().nullable().default(null),
});

export const TaskCheckResultSchema = z.object({
  name: z.string(),
  kind: z.enum(["command", "criterion"]),
  ok: z.boolean(),
  detail: z.string().default(""),
});

export const TaskChannelRefSchema = z.object({
  kind: z.enum(["telegram", "slack"]),
  bot_id: z.string(),
  chat_id: z.string(),
  thread_id: z.string().nullable().default(null),
});

export const TaskRunTriggerSchema = z.object({
  kind: z.enum(["manual", "command", "schedule", "upload", "event", "chat", "eval"]),
  /** Konductor user who started it; null for the local operator and schedules. */
  user_id: z.string().nullable().default(null),
  label: z.string().nullable().default(null),
  channel: TaskChannelRefSchema.nullable().default(null),
});

export const TaskRunSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  template_id: z.string(),
  template_version: z.string(),
  /** sha256 of the canonical template body this run is pinned to. */
  template_hash: z.string(),
  agent_id: z.string().nullable().default(null),
  session_id: z.string().nullable().default(null),
  trigger: TaskRunTriggerSchema,
  mode: TaskModeSchema,
  inputs: z.record(z.string(), z.unknown()).default({}),
  /** Required inputs still missing while `collecting_inputs`. */
  missing_inputs: z.array(z.string()).default([]),
  status: TaskRunStatusSchema,
  attempts: z.number().int().nonnegative().default(0),
  checks: z.array(TaskCheckResultSchema).default([]),
  outputs: z.array(TaskRunOutputSchema).default([]),
  summary: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  cost_usd: z.number().nonnegative().nullable().default(null),
  /** Eval case this run scored, for eval runs. */
  eval_case: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  started_at: z.string().datetime().nullable().default(null),
  ended_at: z.string().datetime().nullable().default(null),
});

export type TaskInputType = z.infer<typeof TaskInputTypeSchema>;
export type TaskInputField = z.infer<typeof TaskInputFieldSchema>;
export type TaskOutputKind = z.infer<typeof TaskOutputKindSchema>;
export type TaskCheck = z.infer<typeof TaskCheckSchema>;
export type TaskApprover = z.infer<typeof TaskApproverSchema>;
export type TaskMode = z.infer<typeof TaskModeSchema>;
export type TaskEvalCase = z.infer<typeof TaskEvalCaseSchema>;
export type TaskTemplate = z.infer<typeof TaskTemplateSchema>;
export type TaskTemplateInput = z.input<typeof TaskTemplateSchema>;
export type TaskRunStatus = z.infer<typeof TaskRunStatusSchema>;
export type TaskRunOutput = z.infer<typeof TaskRunOutputSchema>;
export type TaskCheckResult = z.infer<typeof TaskCheckResultSchema>;
export type TaskChannelRef = z.infer<typeof TaskChannelRefSchema>;
export type TaskRunTrigger = z.infer<typeof TaskRunTriggerSchema>;
export type TaskRun = z.infer<typeof TaskRunSchema>;

export const TERMINAL_TASK_RUN_STATUSES: readonly TaskRunStatus[] = ["succeeded", "failed", "stopped"];

/**
 * Validate input values against a template. Returns coerced values, the required
 * fields still missing, and errors for values of the wrong shape.
 */
export function validateTaskInputs(template: Pick<TaskTemplate, "inputs">, values: Record<string, unknown>): {
  values: Record<string, unknown>;
  missing: string[];
  errors: string[];
} {
  const out: Record<string, unknown> = {};
  const missing: string[] = [];
  const errors: string[] = [];
  for (const [name, field] of Object.entries(template.inputs) as Array<[string, TaskInputField]>) {
    let value = values[name];
    if ((value === undefined || value === null || value === "") && field.default !== undefined) value = field.default;
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) {
      if (field.required) missing.push(name);
      continue;
    }
    switch (field.type) {
      case "string":
      case "text":
        out[name] = String(value);
        break;
      case "url":
        try {
          out[name] = new URL(String(value)).toString();
        } catch {
          errors.push(`${name} must be a URL.`);
        }
        break;
      case "number": {
        const number = typeof value === "number" ? value : Number(String(value));
        if (Number.isFinite(number)) out[name] = number;
        else errors.push(`${name} must be a number.`);
        break;
      }
      case "boolean": {
        const text = String(value).toLowerCase();
        if (typeof value === "boolean") out[name] = value;
        else if (["true", "yes", "y", "1"].includes(text)) out[name] = true;
        else if (["false", "no", "n", "0"].includes(text)) out[name] = false;
        else errors.push(`${name} must be yes or no.`);
        break;
      }
      case "enum":
        if (field.options?.includes(String(value))) out[name] = String(value);
        else errors.push(`${name} must be one of ${(field.options ?? []).join(", ")}.`);
        break;
      case "files": {
        const list = (Array.isArray(value) ? value : [value]).map(String);
        const bad = field.accept?.length
          ? list.filter((file) => !field.accept!.some((ext: string) => file.toLowerCase().split("?")[0]!.endsWith(`.${ext.toLowerCase()}`)))
          : [];
        if (bad.length) errors.push(`${name} accepts ${field.accept!.join(", ")} files; got ${bad.join(", ")}.`);
        else out[name] = list;
        break;
      }
    }
  }
  return { values: out, missing, errors };
}

/** Konductor tool aliases a template may use, to the MCP tool names harnesses see. */
export const KONDUCTOR_TOOL_ALIASES: Record<string, string> = {
  "konductor.todos.create": "create_todo",
  "konductor.todos.update": "update_todo",
  "konductor.features.read": "get_current_status",
  "konductor.context.read": "get_project_context",
  "konductor.status.write": "write_status",
  "konductor.decisions.create": "create_decision",
  "konductor.decisions.read": "list_decisions",
  "konductor.memory.search": "memory_search",
  "konductor.memory.write": "memory_write",
  "konductor.actions.request": "request_action",
};

/** The bare tool name a harness reports, without an `mcp__<server>__` prefix. */
export function bareToolName(toolName: string): string {
  const match = toolName.match(/^mcp__[^_]+(?:_[^_]+)*?__(.+)$/);
  return match ? match[1]! : toolName;
}

/** Whether `toolName` (as a harness reports it) matches one template tool pattern. */
export function taskToolMatches(pattern: string, toolName: string): boolean {
  const target = KONDUCTOR_TOOL_ALIASES[pattern] ?? pattern;
  const candidates = [toolName, bareToolName(toolName)];
  if (target.endsWith("*")) {
    const prefix = target.slice(0, -1);
    return candidates.some((name) => name.startsWith(prefix));
  }
  return candidates.includes(target);
}

/** A permission answer a policy gives on its own; null asks a person. */
export type AutoPermissionDecision = "allow" | "deny" | null;
