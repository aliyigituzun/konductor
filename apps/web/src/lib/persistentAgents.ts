import type {
  AgentChannel,
  AgentPeople,
  AgentSchedule,
  ChatBot,
  ChatLink,
  PersistentAgent,
  PersistentAgentStatus,
  TaskInputField,
  TaskMode,
  TaskRun,
  TaskRunStatus,
  TaskTemplate,
} from "@konductor/schema";
import { SESSION_REQUIRED_EVENT } from "./registry.js";
import { apiErrorFromResponse, apiFetch } from "./errors.js";

/**
 * Client for persistent agents (chat agents), their bots, chat-account links, task
 * templates and task runs, plus the pure helpers their screens share.
 */

async function request<T>(input: string, init: RequestInit | undefined, fallback: string): Promise<T> {
  const res = await apiFetch(input, init);
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!res.ok) {
    const error = apiErrorFromResponse(res.status, parsed, fallback);
    if (res.status === 401 && error.code === "SESSION_REQUIRED") window.dispatchEvent(new Event(SESSION_REQUIRED_EVENT));
    throw error;
  }
  return parsed as T;
}

function send<T>(method: string, path: string, body: unknown, fallback: string): Promise<T> {
  return request<T>(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, fallback);
}

const enc = encodeURIComponent;

// ---- agents ---------------------------------------------------------------------------

export interface AgentMetrics {
  runs: number;
  finished: number;
  success_rate: number | null;
  first_try_rate: number | null;
  median_minutes: number | null;
  cost_per_successful_run_usd: number | null;
  runs_last_7_days_by_template: Record<string, number>;
}

export interface AgentVersionSummary {
  version: number;
  published_at: string;
  published_by_user_id: string | null;
}

export interface AgentDetail {
  agent: PersistentAgent;
  versions: AgentVersionSummary[];
  problems: string[];
  metrics: AgentMetrics;
}

export type AgentAction = "test" | "publish" | "pause" | "resume" | "suspend" | "retire";

/** Fields the dashboard may change; lifecycle moves through the actions. */
export type AgentPatch = Partial<Pick<PersistentAgent,
  "name" | "soul" | "profile_id" | "channels" | "tasks" | "free_form" | "memory" | "access" | "schedules" | "people" | "manners" | "budget">>;

export interface NewAgentInput {
  id: string;
  name: string;
  soul: string;
  profile_id: string | null;
  tasks: string[];
}

export async function listAgents(projectId: string): Promise<PersistentAgent[]> {
  return (await request<{ agents: PersistentAgent[] }>(`/api/projects/${enc(projectId)}/persistent-agents`, undefined, "Failed to load the agents")).agents;
}

export async function createAgent(projectId: string, input: NewAgentInput): Promise<PersistentAgent> {
  return (await send<{ agent: PersistentAgent }>("POST", `/api/projects/${enc(projectId)}/persistent-agents`, input, "Failed to create the agent")).agent;
}

export function fetchAgent(agentId: string): Promise<AgentDetail> {
  return request<AgentDetail>(`/api/persistent-agents/${enc(agentId)}`, undefined, "Failed to load the agent");
}

export async function updateAgent(agentId: string, patch: AgentPatch): Promise<PersistentAgent> {
  return (await send<{ agent: PersistentAgent }>("PATCH", `/api/persistent-agents/${enc(agentId)}`, patch, "Failed to save the agent")).agent;
}

export async function deleteAgent(agentId: string): Promise<void> {
  await request(`/api/persistent-agents/${enc(agentId)}`, { method: "DELETE" }, "Failed to delete the agent");
}

export async function agentAction(agentId: string, action: AgentAction, body: Record<string, unknown> = {}): Promise<PersistentAgent> {
  return (await send<{ agent: PersistentAgent }>("POST", `/api/persistent-agents/${enc(agentId)}/${action}`, body, "Failed to change the agent")).agent;
}

export async function rollbackAgent(agentId: string, version: number): Promise<PersistentAgent> {
  return (await send<{ agent: PersistentAgent }>("POST", `/api/persistent-agents/${enc(agentId)}/rollback`, { version }, "Failed to roll the agent back")).agent;
}

export async function syncAgentCommands(agentId: string): Promise<void> {
  await send("POST", `/api/persistent-agents/${enc(agentId)}/sync-commands`, {}, "Failed to update the chat commands");
}

/** A Telegram link that creates the agent's own bot through the manager bot. */
export function createAgentBotLink(agentId: string): Promise<{ link: string; username: string; manager: string }> {
  return send("POST", `/api/persistent-agents/${enc(agentId)}/telegram-bot`, {}, "Failed to create the bot link");
}

export async function listAgentRuns(agentId: string, limit = 20): Promise<TaskRun[]> {
  return (await request<{ runs: TaskRun[] }>(`/api/persistent-agents/${enc(agentId)}/runs?limit=${limit}`, undefined, "Failed to load the agent's runs")).runs;
}

// ---- bots -------------------------------------------------------------------------------

export type BotRecord = ChatBot & { listening?: boolean };

export async function listBots(): Promise<BotRecord[]> {
  return (await request<{ bots: BotRecord[] }>("/api/chat-bots", undefined, "Failed to load the bots")).bots;
}

export function connectTelegramBot(input: { token: string; role: "agent" | "manager"; agent_id?: string | null; default_agent_id?: string | null }): Promise<{ bot: ChatBot; notes: string[] }> {
  return send("POST", "/api/chat-bots/telegram", input, "Failed to connect the Telegram bot");
}

export function connectSlackApp(input: { bot_token: string; app_token: string; default_agent_id?: string | null }): Promise<{ bot: ChatBot }> {
  return send("POST", "/api/chat-bots/slack", input, "Failed to connect the Slack app");
}

export function fetchSlackManifest(name: string): Promise<unknown> {
  return request(`/api/chat-bots/slack/manifest?name=${enc(name)}`, undefined, "Failed to load the Slack app manifest");
}

export async function updateBot(botId: string, patch: { status?: "active" | "disabled"; agent_id?: string | null; default_agent_id?: string | null }): Promise<ChatBot> {
  return (await send<{ bot: ChatBot }>("PATCH", `/api/chat-bots/${enc(botId)}`, patch, "Failed to change the bot")).bot;
}

export async function removeBot(botId: string): Promise<void> {
  await request(`/api/chat-bots/${enc(botId)}`, { method: "DELETE" }, "Failed to remove the bot");
}

// ---- chat-account links ---------------------------------------------------------------------

export interface ChatLinkOffer {
  token: string;
  expires_at: string;
  links: Array<{ bot_id: string; kind: "telegram" | "slack"; username?: string | null; url: string | null; instructions: string }>;
}

export function createChatLink(label?: string): Promise<ChatLinkOffer> {
  return send("POST", "/api/chat-links", label ? { label } : {}, "Failed to create a link");
}

export async function listChatLinks(): Promise<ChatLink[]> {
  return (await request<{ links: ChatLink[] }>("/api/chat-links", undefined, "Failed to load linked accounts")).links;
}

export async function unlinkChatAccount(link: Pick<ChatLink, "channel" | "external_user_id">): Promise<void> {
  await request(`/api/chat-links/${enc(link.channel)}/${enc(link.external_user_id)}`, { method: "DELETE" }, "Failed to unlink the account");
}

// ---- task templates and runs ---------------------------------------------------------------------

export interface TemplateEntry {
  path: string;
  error: string | null;
  template: TaskTemplate | null;
  problems: string[];
}

export interface StarterTemplate {
  id: string;
  title: string;
  description: string;
}

export async function listTemplates(projectId: string): Promise<TemplateEntry[]> {
  return (await request<{ templates: TemplateEntry[] }>(`/api/projects/${enc(projectId)}/task-templates`, undefined, "Failed to load the task templates")).templates;
}

export async function listStarters(): Promise<StarterTemplate[]> {
  return (await request<{ starters: StarterTemplate[] }>("/api/task-starters", undefined, "Failed to load the starter templates")).starters;
}

export function installStarter(projectId: string, starter: string): Promise<{ template: string; skills: string[] }> {
  return send("POST", `/api/projects/${enc(projectId)}/task-templates/install`, { starter }, "Failed to add the template");
}

export async function listTaskRuns(projectId: string, filter: { template_id?: string; agent_id?: string; limit?: number } = {}): Promise<TaskRun[]> {
  const params = new URLSearchParams();
  if (filter.template_id) params.set("template_id", filter.template_id);
  if (filter.agent_id) params.set("agent_id", filter.agent_id);
  if (filter.limit) params.set("limit", String(filter.limit));
  const query = params.toString();
  return (await request<{ runs: TaskRun[] }>(`/api/projects/${enc(projectId)}/task-runs${query ? `?${query}` : ""}`, undefined, "Failed to load the task runs")).runs;
}

export async function startTaskRun(projectId: string, input: { template_id: string; inputs: Record<string, unknown>; agent_id?: string | null; mode?: TaskMode }): Promise<TaskRun> {
  return (await send<{ run: TaskRun }>("POST", `/api/projects/${enc(projectId)}/task-runs`, input, "Failed to start the run")).run;
}

export function fetchTaskRun(runId: string): Promise<{ run: TaskRun; report: string }> {
  return request(`/api/task-runs/${enc(runId)}`, undefined, "Failed to load the run");
}

export async function stopTaskRun(runId: string): Promise<TaskRun> {
  return (await send<{ run: TaskRun }>("POST", `/api/task-runs/${enc(runId)}/stop`, {}, "Failed to stop the run")).run;
}

// ---- words ---------------------------------------------------------------------------------

const AGENT_STATUS_LABELS: Record<PersistentAgentStatus, string> = {
  draft: "Draft",
  testing: "Testing",
  published: "Published",
  paused: "Paused",
  suspended: "Suspended",
  retired: "Retired",
};

export function agentStatusLabel(status: PersistentAgentStatus): string {
  return AGENT_STATUS_LABELS[status] ?? status;
}

/** Tag tone for a status: live work is accent, a stop is danger, a hold is warning. */
export function agentStatusTone(status: PersistentAgentStatus): "accent" | "success" | "warning" | "danger" | null {
  switch (status) {
    case "published": return "success";
    case "testing": return "accent";
    case "paused": return "warning";
    case "suspended": return "danger";
    default: return null;
  }
}

export interface AgentActionButton {
  action: AgentAction;
  label: string;
  primary?: boolean;
  danger?: boolean;
}

/** The lifecycle buttons an agent's status allows, in the order they show. */
export function agentActions(agent: Pick<PersistentAgent, "status" | "published_version">): AgentActionButton[] {
  const buttons: AgentActionButton[] = [];
  switch (agent.status) {
    case "draft":
      buttons.push({ action: "test", label: "Test in private" }, { action: "publish", label: "Publish", primary: true });
      break;
    case "testing":
      buttons.push({ action: "publish", label: "Publish", primary: true }, { action: "pause", label: "Pause" });
      break;
    case "published":
      buttons.push({ action: "publish", label: "Publish changes" }, { action: "test", label: "Back to testing" }, { action: "pause", label: "Pause" });
      break;
    case "paused":
      if (agent.published_version) buttons.push({ action: "resume", label: "Resume", primary: true });
      buttons.push({ action: "publish", label: "Publish", primary: !agent.published_version }, { action: "test", label: "Test in private" });
      break;
    case "suspended":
      buttons.push({ action: "publish", label: "Lift suspension and publish" });
      break;
    case "retired":
      return [];
  }
  if (agent.status !== "suspended") buttons.push({ action: "suspend", label: "Suspend", danger: true });
  buttons.push({ action: "retire", label: "Retire", danger: true });
  return buttons;
}

/** Only drafts and retired agents can be deleted. */
export function canDeleteAgent(status: PersistentAgentStatus): boolean {
  return status === "draft" || status === "retired";
}

export function percent(rate: number | null | undefined): string {
  return rate === null || rate === undefined ? "" : `${Math.round(rate * 100)}%`;
}

/** "12 runs · 83% succeeded", "No runs yet". */
export function runsSummary(metrics: Pick<AgentMetrics, "runs" | "success_rate"> | null | undefined): string {
  if (!metrics || metrics.runs === 0) return "No runs yet";
  const runs = `${metrics.runs} run${metrics.runs === 1 ? "" : "s"}`;
  return metrics.success_rate === null ? runs : `${runs} · ${percent(metrics.success_rate)} succeeded`;
}

const RUN_STATUS_LABELS: Record<TaskRunStatus, string> = {
  collecting_inputs: "Waiting for inputs",
  running: "Running",
  checking: "Checking",
  retrying: "Fixing failed checks",
  succeeded: "Succeeded",
  failed: "Failed",
  stopped: "Stopped",
};

export function runStatusLabel(status: TaskRunStatus): string {
  return RUN_STATUS_LABELS[status] ?? status;
}

export function runStatusTone(status: TaskRunStatus): "accent" | "success" | "warning" | "danger" {
  if (status === "succeeded") return "success";
  if (status === "failed") return "danger";
  if (status === "stopped" || status === "collecting_inputs") return "warning";
  return "accent";
}

export function isRunLive(status: TaskRunStatus): boolean {
  return status !== "succeeded" && status !== "failed" && status !== "stopped";
}

const MODE_LABELS: Record<TaskMode, string> = { shadow: "Shadow", gated: "Gated", autonomous: "Autonomous" };

export function modeLabel(mode: TaskMode): string {
  return MODE_LABELS[mode] ?? mode;
}

const OUTPUT_LABELS: Record<string, string> = {
  todo: "To-do",
  doc_page: "Doc page",
  pull_request: "Pull request",
  chat_message: "Chat message",
  decision: "Decision",
  preview: "Preview",
  asset_variation: "Asset variation",
};

export function outputLabel(kind: string): string {
  return OUTPUT_LABELS[kind] ?? kind;
}

const TRIGGER_LABELS: Record<string, string> = {
  manual: "Started by hand",
  command: "Chat command",
  schedule: "Schedule",
  upload: "File upload",
  event: "Event",
  chat: "Chat",
  eval: "Eval",
};

export function triggerLabel(kind: string): string {
  return TRIGGER_LABELS[kind] ?? kind;
}

/** "Telegram bot @mira_bot", "Slack app Acme". */
export function botLabel(bot: Pick<ChatBot, "kind" | "role" | "username" | "display_name">): string {
  if (bot.kind === "slack") return `Slack · ${bot.display_name ?? "workspace"}`;
  const name = bot.username ? `@${bot.username}` : bot.display_name ?? "bot";
  return bot.role === "manager" ? `Telegram manager ${name}` : `Telegram ${name}`;
}

export function botStateLabel(bot: BotRecord): { label: string; tone: "success" | "warning" | "danger" | null } {
  if (bot.status === "disabled") return { label: "Disabled", tone: null };
  if (bot.status === "error") return { label: "Error", tone: "danger" };
  if (bot.listening === false) return { label: "Not listening", tone: "warning" };
  return { label: "Listening", tone: "success" };
}

// ---- forms ------------------------------------------------------------------------------------

/** Split a comma- or line-separated list, trimmed, without blanks or repeats. */
export function parseList(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((item) => item.trim()).filter(Boolean))];
}

/** A dollar amount, or null for blank, zero or nonsense. */
export function parseUsd(text: string): number | null {
  const value = Number(text.trim().replace(/^\$/, ""));
  return text.trim() && Number.isFinite(value) && value > 0 ? value : null;
}

/** Suggest an agent id from its name: "Mira the QA lead" → "mira-the-qa-lead". */
export function agentIdFromName(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
}

export function isValidAgentId(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);
}

/**
 * Turn the run form's text fields into input values: numbers, yes/no, and file lists
 * become their types, blanks are left out so defaults apply. Returns the values and
 * the required inputs still empty.
 */
export function taskInputValues(fields: Record<string, TaskInputField>, form: Record<string, string>): { values: Record<string, unknown>; missing: string[] } {
  const values: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const [name, field] of Object.entries(fields)) {
    const raw = (form[name] ?? "").trim();
    if (!raw) {
      if (field.required && field.default === undefined) missing.push(name);
      continue;
    }
    switch (field.type) {
      case "number": {
        const number = Number(raw);
        values[name] = Number.isFinite(number) ? number : raw;
        break;
      }
      case "boolean": values[name] = raw === "true"; break;
      case "files": values[name] = parseList(raw); break;
      default: values[name] = field.type === "text" ? (form[name] ?? "") : raw;
    }
  }
  return { values, missing };
}

/** "playtest_notes" → "Playtest notes". */
export function fieldLabel(name: string): string {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

// ---- the agent editor ------------------------------------------------------------------------

/** The editor's working copy of an agent; text fields stay text until saved. */
export interface AgentForm {
  name: string;
  soul: string;
  /** Empty for the project default. */
  profile_id: string;
  tasks: string[];
  free_form: boolean;
  /** One tool per line. */
  tools: string;
  environment: string;
  group_mode: "mention_only" | "watch";
  memory: { agent: boolean; chat: boolean; project: boolean };
  budget: { per_run_usd: string; per_day_usd: string; per_month_usd: string };
  channels: AgentChannel[];
  schedules: AgentSchedule[];
  people: AgentPeople;
}

const usdText = (value: number | null) => (value === null ? "" : String(value));

export function agentToForm(agent: PersistentAgent): AgentForm {
  return {
    name: agent.name,
    soul: agent.soul,
    profile_id: agent.profile_id ?? "",
    tasks: [...agent.tasks],
    free_form: agent.free_form,
    tools: agent.access.tools.join("\n"),
    environment: agent.access.environment,
    group_mode: agent.manners.group_mode,
    memory: { ...agent.memory },
    budget: {
      per_run_usd: usdText(agent.budget.per_run_usd),
      per_day_usd: usdText(agent.budget.per_day_usd),
      per_month_usd: usdText(agent.budget.per_month_usd),
    },
    channels: agent.channels.map((channel) => ({ ...channel, chats: channel.chats.map((chat) => ({ ...chat })) })),
    schedules: agent.schedules.map((schedule) => ({ ...schedule })),
    people: { ...agent.people, talker_user_ids: [...agent.people.talker_user_ids], approver_user_ids: [...agent.people.approver_user_ids] },
  };
}

/** The PATCH body for a form; access keeps the approvals the editor does not show. */
export function formToPatch(agent: PersistentAgent, form: AgentForm): AgentPatch {
  return {
    name: form.name.trim(),
    soul: form.soul,
    profile_id: form.profile_id || null,
    tasks: form.tasks,
    free_form: form.free_form,
    access: { ...agent.access, tools: parseList(form.tools), environment: form.environment as PersistentAgent["access"]["environment"] },
    manners: { group_mode: form.group_mode },
    memory: form.memory,
    budget: {
      per_run_usd: parseUsd(form.budget.per_run_usd),
      per_day_usd: parseUsd(form.budget.per_day_usd),
      per_month_usd: parseUsd(form.budget.per_month_usd),
    },
    channels: form.channels,
    schedules: form.schedules.map((schedule) => ({ ...schedule, cron: schedule.cron.trim().replace(/\s+/g, " "), time_zone: schedule.time_zone?.trim() || null })),
    people: form.people,
  };
}

/** Whether the form differs from the saved agent. */
export function formChanged(agent: PersistentAgent, form: AgentForm): boolean {
  return JSON.stringify(formToPatch(agent, form)) !== JSON.stringify(formToPatch(agent, agentToForm(agent)));
}

/** Problems that stop the form from saving, worded for the field they belong to. */
export function formProblems(form: AgentForm): string[] {
  const problems: string[] = [];
  if (!form.name.trim()) problems.push("Give the agent a name.");
  for (const schedule of form.schedules) {
    if (!schedule.template_id) problems.push("Choose a task for every schedule.");
    if (schedule.cron.trim().split(/\s+/).length !== 5) problems.push(`The schedule "${schedule.cron.trim() || "(empty)"}" needs five fields, like 0 9 * * 1.`);
  }
  return [...new Set(problems)];
}

/** A schedule id that is not taken yet: the template id, then -2, -3… */
export function nextScheduleId(templateId: string, taken: string[]): string {
  const base = (templateId || "schedule").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 56) || "schedule";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}

/** Runs and success rate per agent, from a project's run list. */
export function agentRunStats(runs: TaskRun[]): Map<string, { runs: number; success_rate: number | null }> {
  const stats = new Map<string, { runs: number; finished: number; succeeded: number }>();
  for (const run of runs) {
    if (!run.agent_id) continue;
    const entry = stats.get(run.agent_id) ?? { runs: 0, finished: 0, succeeded: 0 };
    entry.runs += 1;
    if (!isRunLive(run.status)) entry.finished += 1;
    if (run.status === "succeeded") entry.succeeded += 1;
    stats.set(run.agent_id, entry);
  }
  return new Map([...stats].map(([id, entry]) => [id, { runs: entry.runs, success_rate: entry.finished ? entry.succeeded / entry.finished : null }]));
}
