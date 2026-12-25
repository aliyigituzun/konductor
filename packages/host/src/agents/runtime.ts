import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  agentListens,
  userParticipates,
  type Actor,
  type ChatBot,
  type ChatLink,
  type ChatThread,
  type PersistentAgent,
  type Session,
  type SessionEvent,
  type TaskChannelRef,
  type TaskRun,
  type TaskTemplate,
} from "@konductor/schema";
import {
  findChatThread,
  getAuthUser,
  getChatBot,
  getChatLink,
  getPersistentAgent,
  getProject,
  getSession,
  getTaskRun,
  isAuthenticationRequired,
  listChatBots,
  listChatLinks,
  listChatThreadsForSession,
  listChatThreadsForTaskRun,
  listPersistentAgents,
  listTaskRuns,
  readChannelSecret,
  readChatCursor,
  readConfig,
  readInstanceSettings,
  redeemChatLinkToken,
  saveChatBot,
  saveChatThread,
  subscribe,
  listChatThreads,
  updatePersistentAgent,
  writeChannelSecret,
  writeChatCursor,
} from "@konductor/store";
import type { SessionSupervisor } from "../sessions/supervisor.js";
import type { ApprovalService } from "../approvals/service.js";
import { chatMemoryKey, conversationBrief } from "./brief.js";
import { cronMatches } from "./cron.js";
import { TaskRunner, type TaskRunEvent } from "./runner.js";
import { decideToolPermission, listTemplateFiles } from "./templates.js";
import { SlackAdapter } from "./channels/slack.js";
import { TelegramAdapter, TelegramApi, configureBotSettings, getManagedBotToken } from "./channels/telegram.js";
import type { ChannelAdapter, ChannelPlace, InboundAction, InboundMessage, ReplyStream, SpeakerIdentity } from "./channels/types.js";

/**
 * Persistent agents at run time: the chat adapters for every bot the instance owns,
 * routing between chat places and sessions, live replies, approval buttons, task
 * runs started from chat, schedules, account linking, and managed-bot creation.
 * The chat platform is a thin layer; everything else is the existing session,
 * approval and task machinery.
 */

const NO_REPLY = "NO_REPLY";
/** Wait this long before showing a permission prompt, so instant policy answers never reach chat. */
const PROMPT_DELAY_MS = 1500;
const SCHEDULE_TICK_MS = 30_000;

type Relay = {
  sessionId: string;
  adapter: ChannelAdapter;
  place: ChannelPlace;
  as: SpeakerIdentity | undefined;
  unsubscribe: () => void;
  streams: Map<string, { stream: ReplyStream; text: string }>;
  /** Tool in flight, shown under the streaming text. */
  activity: string | null;
  /** Prompt request id or approval id → the message holding its buttons. */
  prompts: Map<string, string>;
  /** Group watch mode: suppress the agent's NO_REPLY answers. */
  watch: boolean;
  /** Event batches are handled one after another: overlapping, a final message could
   * overtake its own delta and be posted twice. */
  chain: Promise<void>;
  /** Messages already posted; a late delta for one of them is dropped. */
  finished: Set<string>;
};

type ButtonTarget =
  | { kind: "permission"; sessionId: string; requestId: string; requesterUserId: string | null }
  | { kind: "input"; runId: string; field: string; value: string };

export type AgentRuntimeDeps = {
  supervisor: SessionSupervisor;
  approvals: ApprovalService;
  /** The dashboard's base URL, for links in reports. */
  dashboardUrl: () => string | null;
  log?: (line: string) => void;
};

function short(): string {
  return randomBytes(6).toString("base64url");
}

function parseArgs(text: string): { values: Record<string, string>; rest: string } {
  const values: Record<string, string> = {};
  const rest: string[] = [];
  for (const token of text.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
    const match = token.match(/^([a-z][a-z0-9_]*)=(.*)$/);
    if (match) values[match[1]!] = match[2]!.replace(/^"|"$/g, "");
    else rest.push(token);
  }
  return { values, rest: rest.join(" ").replace(/^"|"$/g, "") };
}

export class AgentRuntime {
  readonly runner: TaskRunner;
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly relays = new Map<string, Relay>();
  private readonly buttons = new Map<string, ButtonTarget>();
  private readonly streamOwners = new Map<string, string>();
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly firedMinutes = new Map<string, string>();
  private readonly log: (line: string) => void;

  constructor(private readonly deps: AgentRuntimeDeps) {
    this.runner = new TaskRunner(deps.supervisor, { budgetGuard: (agent) => this.budgetRefusal(agent) });
    this.runner.onEvent((event) => this.onTaskEvent(event));
    this.log = deps.log ?? ((line) => process.stderr.write(`[konductor agents] ${line}\n`));
  }

  /** Whether any bot is listening; a listening host must not idle-shut down. */
  get active(): boolean {
    return this.adapters.size > 0;
  }

  adapter(botId: string): ChannelAdapter | null {
    return this.adapters.get(botId) ?? null;
  }

  // ---- lifecycle ----------------------------------------------------------------------

  async start(): Promise<void> {
    await this.runner.recover();
    await this.indexSessions();
    await this.reload();
    this.scheduleTimer = setInterval(() => void this.tickSchedules().catch((error) => this.log(`schedules: ${String(error)}`)), SCHEDULE_TICK_MS);
  }

  async stop(): Promise<void> {
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.scheduleTimer = null;
    this.runner.stopAll();
    for (const relay of this.relays.values()) relay.unsubscribe();
    this.relays.clear();
    for (const adapter of this.adapters.values()) await adapter.stop().catch(() => {});
    this.adapters.clear();
  }

  /** Start adapters for active bots that serve a listening agent (or manage bots); stop the rest. */
  async reload(): Promise<void> {
    const bots = await listChatBots();
    const agents = await listPersistentAgents();
    const wanted = new Set<string>();
    for (const bot of bots) {
      if (bot.status === "disabled") continue;
      const serves = bot.role === "manager" || agents.some((agent) => agentListens(agent.status) && agent.channels.some((channel) => channel.bot_id === bot.id));
      if (serves) wanted.add(bot.id);
    }
    for (const [botId, adapter] of this.adapters) {
      if (!wanted.has(botId)) {
        await adapter.stop().catch(() => {});
        this.adapters.delete(botId);
      }
    }
    for (const bot of bots) {
      if (!wanted.has(bot.id) || this.adapters.has(bot.id)) continue;
      try {
        const adapter = await this.createAdapter(bot);
        await adapter.start({ onMessage: (message) => this.onMessage(message), onAction: (action) => this.onAction(action) });
        this.adapters.set(bot.id, adapter);
        await saveChatBot({ ...bot, status: "active", error: null });
        await this.syncCommands(bot.id).catch(() => {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`bot ${bot.id} did not start: ${message}`);
        await saveChatBot({ ...bot, status: "error", error: message.slice(0, 300) });
      }
    }
  }

  private async createAdapter(bot: ChatBot): Promise<ChannelAdapter> {
    const token = await readChannelSecret(bot.id, "token");
    if (!token) throw new Error("No token saved for this bot.");
    if (bot.kind === "slack") {
      const appToken = await readChannelSecret(bot.id, "app_token");
      if (!appToken) throw new Error("No app-level token saved for this Slack app.");
      return new SlackAdapter({ botId: bot.id, botToken: token, appToken });
    }
    let webhook: { url: string; secret: string } | null = null;
    if (bot.delivery === "webhook") {
      const publicUrl = (() => { try { return readInstanceSettings().public_url; } catch { return null; } })();
      if (publicUrl) {
        let secret = await readChannelSecret(bot.id, "webhook_secret");
        if (!secret) {
          secret = randomBytes(24).toString("base64url");
          await writeChannelSecret(bot.id, "webhook_secret", secret);
        }
        webhook = { url: `${publicUrl.replace(/\/+$/, "")}/channels/telegram/${bot.id}`, secret };
      }
    }
    return new TelegramAdapter({ botId: bot.id, token, webhook });
  }

  async handleWebhook(botId: string, request: Request): Promise<Response> {
    const adapter = this.adapters.get(botId);
    if (!adapter?.handleWebhook) return new Response("not found", { status: 404 });
    return adapter.handleWebhook(request);
  }

  /** Telegram shows each agent's task commands in its menu. */
  async syncCommands(botId: string): Promise<void> {
    const adapter = this.adapters.get(botId);
    if (!adapter?.setCommands) return;
    const commands = [
      { command: "help", description: "What I can do" },
      { command: "new", description: "Start a new conversation" },
      { command: "stop", description: "Stop the work in this thread" },
      { command: "triggers", description: "My schedules and commands here" },
    ];
    const agents = (await listPersistentAgents()).filter((agent) => agent.channels.some((channel) => channel.bot_id === botId));
    for (const agent of agents) {
      for (const template of await this.agentTemplates(agent)) {
        for (const trigger of template.triggers) {
          if (trigger.kind === "command" && !commands.some((item) => item.command === trigger.command)) {
            commands.push({ command: trigger.command, description: template.title ?? template.id });
          }
        }
      }
    }
    await adapter.setCommands(commands);
  }

  // ---- identity and access ------------------------------------------------------------------

  private speaker(agent: PersistentAgent, adapter: ChannelAdapter): SpeakerIdentity | undefined {
    return adapter.kind === "slack" ? { name: agent.name, icon_url: agent.avatar_url } : undefined;
  }

  /** The agent a message to this bot in this chat is for. */
  private async agentFor(bot: ChatBot, chatId: string): Promise<PersistentAgent | null> {
    const agents = await listPersistentAgents();
    const listening = agents.filter((agent) => agentListens(agent.status));
    const pinned = listening.find((agent) => agent.channels.some((channel) => channel.bot_id === bot.id && channel.chats.some((chat) => chat.chat_id === chatId)));
    if (pinned) return pinned;
    if (bot.agent_id) return listening.find((agent) => agent.id === bot.agent_id) ?? null;
    if (bot.default_agent_id) return listening.find((agent) => agent.id === bot.default_agent_id) ?? null;
    return null;
  }

  /** Why this person may not talk to this agent, or null when they may. */
  private async refusal(agent: PersistentAgent, link: ChatLink | null): Promise<string | null> {
    if (!link) return "unlinked";
    const auth = await isAuthenticationRequired().catch(() => false);
    if (auth) {
      if (!link.user_id) return "Your chat account is not linked to a member.";
      const user = await getAuthUser(link.user_id);
      if (!user || user.status === "disabled") return "Your Konductor account is not active.";
      if (!userParticipates(user, agent.project_id)) return "You are not a member of this agent's project.";
    }
    if (agent.status === "testing" && agent.people.owner_user_id && link.user_id !== agent.people.owner_user_id) {
      return `${agent.name} is being tested by its owner and is not open yet.`;
    }
    if (agent.people.talkers === "listed" && !(link.user_id && agent.people.talker_user_ids.includes(link.user_id))) {
      return `You are not on ${agent.name}'s list of people it talks to.`;
    }
    return null;
  }

  private actorOf(link: ChatLink): Actor {
    return { kind: "human", user_id: link.user_id, token_id: null, on_behalf_of_user_id: null, label: link.label };
  }

  private async agentTemplates(agent: PersistentAgent): Promise<TaskTemplate[]> {
    const entry = await getProject(agent.project_id);
    if (!entry) return [];
    const files = await listTemplateFiles(entry.repo_path);
    return files.flatMap((file) => (file.template && agent.tasks.includes(file.template.id) ? [file.template] : []));
  }

  // ---- inbound messages --------------------------------------------------------------------

  async onMessage(message: InboundMessage): Promise<void> {
    const adapter = this.adapters.get(message.bot_id);
    const bot = await getChatBot(message.bot_id);
    if (!adapter || !bot) return;
    const text = message.text.trim();
    const command = text.match(/^\/([a-z0-9_]+)(?:@\S+)?\s*([\s\S]*)$/i);
    const name = command?.[1]?.toLowerCase() ?? null;
    const args = command?.[2]?.trim() ?? "";

    // Linking works before anything else, in direct messages only.
    // `/start <code>` arrives only when Telegram shows its Start button (a new chat); in a
    // chat that already exists the code is pasted instead, alone or after "link".
    const linkToken = name === "start" && args ? args : text.match(/^(?:link\s+)?(lnk_[A-Za-z0-9_-]+)$/i)?.[1] ?? null;
    if (linkToken) {
      if (message.chat_type !== "direct") return;
      const link = await redeemChatLinkToken(linkToken, { channel: bot.kind, external_user_id: message.from.external_user_id, external_username: message.from.username });
      await adapter.send(message.place, { text: link ? `Linked. I know you as ${link.label} now.` : "That link has expired or was already used. Create a new one in Konductor." });
      return;
    }

    const link = await getChatLink(bot.kind, message.from.external_user_id);
    if (bot.role === "manager" && !bot.default_agent_id && !bot.agent_id) {
      if (message.chat_type === "direct" && message.addressed) {
        await adapter.send(message.place, { text: link ? "I create and manage your Konductor agents' bots. Talk to an agent through its own bot." : "Hi. Ask a Konductor administrator for a link to connect your account." });
      }
      return;
    }

    const agent = await this.agentFor(bot, message.place.chat_id);
    if (!agent) {
      if (message.chat_type === "direct" && message.addressed) await adapter.send(message.place, { text: "No agent is listening here right now." });
      return;
    }
    if (message.chat_type === "group" && !agent.channels.some((channel) => channel.bot_id === bot.id && channel.chats.some((chat) => chat.chat_id === message.place.chat_id))) {
      // Unlisted group: stay quiet unless spoken to directly.
      if (message.addressed && name) await adapter.send(message.place, { text: `${agent.name} is not set up for this chat.` }, this.speaker(agent, adapter));
      return;
    }

    const thread = await findChatThread(bot.id, message.place.chat_id, message.place.thread_id);
    const watching = message.chat_type === "group" && agent.manners.group_mode === "watch";
    const collecting = thread?.task_run_id ? await getTaskRun(thread.task_run_id) : null;
    const answering = collecting?.status === "collecting_inputs" && (!collecting.trigger.user_id || collecting.trigger.user_id === link?.user_id);
    const addressed = message.addressed || Boolean(thread && message.place.thread_id) || answering;
    if (!addressed && !watching) return;

    const refusal = await this.refusal(agent, link);
    if (refusal) {
      if (!addressed) return;
      await adapter.send(message.place, {
        text: refusal === "unlinked" ? `Hi, I'm ${agent.name}. I only work with linked Konductor members. To link your account, run \`konductor bots link\` (or ask an administrator) and paste the code it gives you here.` : refusal,
      }, this.speaker(agent, adapter));
      return;
    }
    const member = link!;
    const as = this.speaker(agent, adapter);

    if (name === "start" || name === "help") return this.sendHelp(adapter, message.place, agent, as);
    if (name === "triggers") return this.sendTriggers(adapter, message.place, agent, as);
    if (name === "stop") return this.stopHere(adapter, message.place, thread, as);
    if (name === "new") {
      if (!args) {
        await adapter.send(message.place, { text: "Send /new followed by what you need." }, as);
        return;
      }
      return this.converse(adapter, bot, agent, member, { ...message, text: args, place: { ...message.place, thread_id: message.chat_type === "direct" ? null : message.place.thread_id } }, null, true);
    }
    if (name) {
      const templates = await this.agentTemplates(agent);
      const template = name === "run"
        ? templates.find((item) => item.id === args.split(/\s+/)[0])
        : templates.find((item) => item.triggers.some((trigger) => trigger.kind === "command" && trigger.command === name));
      if (template) {
        const rest = name === "run" ? args.split(/\s+/).slice(1).join(" ") : args;
        return this.startTaskFromChat(adapter, bot, agent, member, message, template, rest);
      }
      if (name === "run") {
        await adapter.send(message.place, { text: `I don't run ${args.split(/\s+/)[0] || "that"}. Try /help.` }, as);
        return;
      }
    }

    // An open question from a task run in this thread.
    if (answering && collecting) {
      const field = collecting.missing_inputs[0];
      const values: Record<string, unknown> = {};
      if (field) {
        const template = (await this.agentTemplates(agent)).find((item) => item.id === collecting.template_id);
        const spec = template?.inputs[field];
        if (spec?.type === "files") values[field] = await this.saveFiles(adapter, agent.project_id, collecting.id, message);
        else values[field] = text;
      }
      const { errors } = await this.runner.provideInputs(collecting.id, values, agent);
      if (errors.length) await adapter.send(message.place, { text: errors.join(" ") }, as);
      return;
    }

    // A file sent with no task in progress may start an upload-triggered template.
    if (message.files.length && !thread?.session_id) {
      const template = (await this.agentTemplates(agent)).find((item) => item.triggers.some((trigger) => trigger.kind === "upload"));
      if (template) return this.startTaskFromChat(adapter, bot, agent, member, message, template, text);
    }

    if (!agent.free_form) {
      await adapter.send(message.place, { text: `I run tasks; try /help to see them.` }, as);
      return;
    }
    await this.converse(adapter, bot, agent, member, message, thread, false, watching && !message.addressed);
  }

  private async saveFiles(adapter: ChannelAdapter, projectId: string, runId: string, message: InboundMessage): Promise<string[]> {
    const entry = await getProject(projectId);
    if (!entry) return [];
    const dir = join(entry.repo_path, ".konductor", "uploads", runId);
    const saved: string[] = [];
    for (const file of message.files) {
      const bytes = await adapter.download(file).catch(() => null);
      if (!bytes) {
        await adapter.send(message.place, { text: `${file.name} is too large for the chat platform. Upload it in Konductor and send me the link instead.` });
        continue;
      }
      await mkdir(dir, { recursive: true });
      const path = join(dir, basename(file.name).replace(/[^\w.-]+/g, "_"));
      await writeFile(path, bytes);
      saved.push(path);
    }
    return saved;
  }

  private async sendHelp(adapter: ChannelAdapter, place: ChannelPlace, agent: PersistentAgent, as?: SpeakerIdentity): Promise<void> {
    const templates = await this.agentTemplates(agent);
    const lines = [
      `I'm ${agent.name}.${agent.free_form ? " Ask me anything about the project." : ""}`,
      ...(templates.length ? ["", "Tasks:"] : []),
      ...templates.map((template) => {
        const command = template.triggers.find((trigger) => trigger.kind === "command");
        return `/${command?.kind === "command" ? command.command : `run ${template.id}`}  ${template.title ?? template.id}`;
      }),
      "",
      "/new <text>  a new conversation",
      "/stop  stop the work in this thread",
      "/triggers  my schedules and commands",
    ];
    await adapter.send(place, { text: lines.join("\n") }, as);
  }

  private async sendTriggers(adapter: ChannelAdapter, place: ChannelPlace, agent: PersistentAgent, as?: SpeakerIdentity): Promise<void> {
    const templates = await this.agentTemplates(agent);
    const lines = [
      ...agent.schedules.map((schedule) => `${schedule.enabled ? "On" : "Off"}: ${schedule.template_id} at "${schedule.cron}"${schedule.time_zone ? ` ${schedule.time_zone}` : ""}`),
      ...templates.flatMap((template) => template.triggers
        .filter((trigger) => trigger.kind !== "manual" && trigger.kind !== "schedule")
        .map((trigger) => `${template.id}: ${trigger.raw}`)),
    ];
    await adapter.send(place, { text: lines.length ? lines.join("\n") : "No schedules or triggers here." }, as);
  }

  private async stopHere(adapter: ChannelAdapter, place: ChannelPlace, thread: ChatThread | null, as?: SpeakerIdentity): Promise<void> {
    if (thread?.task_run_id) {
      const run = await getTaskRun(thread.task_run_id);
      if (run && !["succeeded", "failed", "stopped"].includes(run.status)) {
        await this.runner.stopRun(run.id);
        await adapter.send(place, { text: "Stopped." }, as);
        return;
      }
    }
    if (thread?.session_id && this.deps.supervisor.liveBySession(thread.session_id)) {
      await this.deps.supervisor.interrupt(thread.session_id).catch(() => {});
      await adapter.send(place, { text: "Stopped." }, as);
      return;
    }
    await adapter.send(place, { text: "Nothing is running here." }, as);
  }

  // ---- conversations --------------------------------------------------------------------------

  private async converse(
    adapter: ChannelAdapter,
    bot: ChatBot,
    agent: PersistentAgent,
    link: ChatLink,
    message: InboundMessage,
    thread: ChatThread | null,
    fresh: boolean,
    watchOnly = false,
  ): Promise<void> {
    const as = this.speaker(agent, adapter);
    const text = watchOnly
      ? `[Group message from ${link.label}. Reply only if you have something useful to add; otherwise answer exactly ${NO_REPLY}.]\n${message.text}`
      : message.text;
    if (!fresh && thread?.session_id) {
      const session = await getSession(thread.session_id);
      if (session && session.status !== "archived") {
        this.remember(session.id, agent);
        this.relay(session.id, adapter, { chat_id: thread.chat_id, thread_id: thread.thread_id }, as, message.chat_type === "group" && agent.manners.group_mode === "watch");
        await this.deps.supervisor.send(session.id, text, link.label, this.actorOf(link));
        return;
      }
    }
    const refusal = await this.budgetRefusal(agent);
    if (refusal) {
      await adapter.send(message.place, { text: refusal }, as);
      return;
    }
    // A direct message outside a topic opens one topic per conversation where the bot can.
    let place = message.place;
    if (message.chat_type === "direct" && !place.thread_id) {
      const opened = await adapter.openThread(place.chat_id, message.text.split("\n")[0]!.slice(0, 60) || agent.name, as);
      if (opened) place = opened;
    }
    const entry = await getProject(agent.project_id);
    const config = entry ? await readConfig(entry.repo_path) : null;
    const templates = await this.agentTemplates(agent);
    const brief = await conversationBrief({
      projectId: agent.project_id,
      config,
      agent,
      chatKey: chatMemoryKey(bot.id, place.chat_id),
      chatTitle: null,
      channel: bot.kind === "telegram" ? "Telegram" : "Slack",
      tasks: templates.map((template) => {
        const command = template.triggers.find((trigger) => trigger.kind === "command");
        return { id: template.id, title: template.title ?? template.id, command: command?.kind === "command" ? command.command : null };
      }),
      author: link.label,
      message: text,
    });
    const { session } = await this.deps.supervisor.launch(agent.project_id, {
      ...(agent.profile_id ? { profile_id: agent.profile_id } : {}),
      prompt: message.text,
      title: `${agent.name}: ${message.text.split("\n")[0]!.slice(0, 60)}`,
      visibility: "project",
      owner_user_id: link.user_id,
      actor: this.actorOf(link),
      source: "dashboard",
      ...(agent.access.environment !== "none" ? { environment_kind: agent.access.environment } : {}),
      ...(agent.budget.per_run_usd ? { max_budget_usd: agent.budget.per_run_usd } : {}),
    }, {
      brief,
      permissionMode: "ask",
      autoPermission: this.agentPermissions(agent),
      actor: this.actorOf(link),
    });
    this.remember(session.id, agent);
    await saveChatThread({
      channel: bot.kind,
      bot_id: bot.id,
      chat_id: place.chat_id,
      thread_id: place.thread_id,
      agent_id: agent.id,
      project_id: agent.project_id,
      session_id: session.id,
      task_run_id: null,
      user_id: link.user_id,
    });
    this.relay(session.id, adapter, place, as, message.chat_type === "group" && agent.manners.group_mode === "watch");
  }

  private agentPermissions(agent: PersistentAgent) {
    return (request: { tool_name: string | null }) => decideToolPermission(
      { tools: agent.access.tools, approvals: agent.access.approvals, mode: "autonomous", allowMemoryWrites: agent.memory.agent || agent.memory.chat },
      request.tool_name ?? "",
    );
  }

  /** Standing rules for sessions this runtime owns, for the supervisor's resume path. */
  sessionPermissions(sessionId: string) {
    const task = this.runner.sessionPermissions(sessionId);
    if (task) return task;
    const agentId = this.sessionAgents.get(sessionId);
    if (!agentId) return null;
    const agent = this.agentCache.get(agentId);
    return agent ? this.agentPermissions(agent) : null;
  }

  private readonly sessionAgents = new Map<string, string>();
  private readonly agentCache = new Map<string, PersistentAgent>();

  private remember(sessionId: string, agent: PersistentAgent): void {
    this.sessionAgents.set(sessionId, agent.id);
    this.agentCache.set(agent.id, agent);
  }

  /** After a restart: which sessions belong to which agents, so a resume keeps their tool rules. */
  async indexSessions(): Promise<void> {
    const agents = new Map((await listPersistentAgents()).map((agent) => [agent.id, agent]));
    for (const thread of await listChatThreads()) {
      const agent = agents.get(thread.agent_id);
      if (agent && thread.session_id && !thread.task_run_id) this.remember(thread.session_id, agent);
    }
  }

  sessionPermissionMode(sessionId: string): "ask" | null {
    return this.sessionAgents.has(sessionId) || this.runner.isTaskSession(sessionId) ? "ask" : null;
  }

  // ---- task runs from chat ----------------------------------------------------------------------

  private async startTaskFromChat(adapter: ChannelAdapter, bot: ChatBot, agent: PersistentAgent, link: ChatLink, message: InboundMessage, template: TaskTemplate, args: string): Promise<void> {
    const as = this.speaker(agent, adapter);
    const parsed = parseArgs(args);
    const inputs: Record<string, unknown> = { ...parsed.values };
    // Free text fills the first required text input that is still empty.
    if (parsed.rest) {
      const field = Object.entries(template.inputs).find(([name, spec]) => inputs[name] === undefined && (spec.type === "string" || spec.type === "text") && spec.required)
        ?? Object.entries(template.inputs).find(([name, spec]) => inputs[name] === undefined && (spec.type === "string" || spec.type === "text"));
      if (field) inputs[field[0]] = parsed.rest;
    }
    let place = message.place;
    if (message.chat_type === "direct" && !place.thread_id) {
      const opened = await adapter.openThread(place.chat_id, `${template.title ?? template.id}`, as);
      if (opened) place = opened;
    }
    const channel: TaskChannelRef = { kind: bot.kind, bot_id: bot.id, chat_id: place.chat_id, thread_id: place.thread_id };
    // Files sent with the command fill the upload input.
    const upload = template.triggers.find((trigger) => trigger.kind === "upload");
    const pending = message.files.length && upload?.kind === "upload" ? upload.input : null;
    try {
      const thread = await saveChatThread({
        channel: bot.kind, bot_id: bot.id, chat_id: place.chat_id, thread_id: place.thread_id,
        agent_id: agent.id, project_id: agent.project_id, session_id: null, task_run_id: null, user_id: link.user_id,
      });
      if (pending) inputs[pending] = await this.saveFiles(adapter, agent.project_id, thread.id, message);
      const run = await this.runner.start({
        projectId: agent.project_id,
        templateId: template.id,
        inputs,
        trigger: { kind: "command", user_id: link.user_id, label: link.label },
        agent,
        channel,
        requesterLabel: link.label,
      });
      await saveChatThread({ ...thread, task_run_id: run.id, session_id: run.session_id });
      if (run.session_id) this.relay(run.session_id, adapter, place, as, false);
      if (run.status === "failed") await adapter.send(place, { text: `Could not start ${template.id}: ${run.error ?? "unknown error"}` }, as);
    } catch (error) {
      await adapter.send(place, { text: `Could not start ${template.id}: ${error instanceof Error ? error.message : String(error)}` }, as);
    }
  }

  private async placesForRun(run: TaskRun): Promise<Array<{ adapter: ChannelAdapter; place: ChannelPlace; agent: PersistentAgent | null }>> {
    const channel = run.trigger.channel;
    if (!channel) return [];
    const adapter = this.adapters.get(channel.bot_id);
    if (!adapter) return [];
    const agent = run.agent_id ? await getPersistentAgent(run.agent_id) : null;
    return [{ adapter, place: { chat_id: channel.chat_id, thread_id: channel.thread_id }, agent }];
  }

  private async onTaskEvent(event: TaskRunEvent): Promise<void> {
    const targets = await this.placesForRun(event.run);
    for (const { adapter, place, agent } of targets) {
      const as = agent ? this.speaker(agent, adapter) : undefined;
      if (event.kind === "needs_input") {
        const buttons = event.options?.length
          ? [event.options.slice(0, 8).map((option) => {
            const key = short();
            this.buttons.set(key, { kind: "input", runId: event.run.id, field: event.field, value: option });
            return { label: option, data: `in:${key}` };
          })]
          : undefined;
        await adapter.send(place, { text: event.prompt, ...(buttons ? { buttons } : {}) }, as);
      }
      if (event.kind === "started" && event.run.session_id) {
        for (const thread of await listChatThreadsForTaskRun(event.run.id)) await saveChatThread({ ...thread, session_id: event.run.session_id });
        this.relay(event.run.session_id, adapter, place, as, false);
        await adapter.send(place, { text: `Started ${event.run.template_id} v${event.run.template_version}${event.run.mode !== "gated" ? ` (${event.run.mode})` : ""}.` }, as);
      }
      if (event.kind === "retrying") {
        await adapter.send(place, { text: `Checks failed (attempt ${event.run.attempts}): ${event.failures.map((failure) => failure.name).join("; ")}. Fixing.` }, as);
      }
      if (event.kind === "finished") await adapter.send(place, { text: this.report(event.run) }, as);
    }
  }

  /** The run report: summary, outputs, checks, cost. */
  report(run: TaskRun): string {
    const icon = run.status === "succeeded" ? "Done" : run.status === "stopped" ? "Stopped" : "Failed";
    const lines = [`${icon}: ${run.template_id} v${run.template_version}${run.mode === "shadow" ? " (shadow, nothing was sent)" : ""}`];
    if (run.summary) lines.push("", run.summary);
    if (run.error && run.status !== "succeeded") lines.push("", run.error);
    const outputs = run.outputs.filter((output) => output.kind !== "chat_message");
    if (outputs.length) {
      lines.push("", "Outputs:");
      for (const output of outputs) lines.push(`- ${output.kind}${output.ref ? ` ${output.ref}` : ""}${output.title ? `: ${output.title}` : ""}${output.url ? ` ${output.url}` : ""}`);
    }
    for (const output of run.outputs.filter((item) => item.kind === "chat_message" && item.text && run.mode !== "shadow")) lines.push("", output.text!);
    if (run.checks.length) {
      lines.push("", "Checks:");
      for (const check of run.checks) lines.push(`${check.ok ? "✓" : "✗"} ${check.name}`);
    }
    const tail = [run.cost_usd !== null ? `$${run.cost_usd.toFixed(2)}` : null, run.session_id ? `session ${run.session_id}` : null].filter(Boolean);
    if (tail.length) lines.push("", tail.join(" · "));
    const base = this.deps.dashboardUrl();
    if (base && run.session_id) lines.push(`${base.replace(/\/+$/, "")}/sessions/${run.session_id}`);
    return lines.join("\n");
  }

  // ---- live relay of a session into chat ------------------------------------------------------------

  private relay(sessionId: string, adapter: ChannelAdapter, place: ChannelPlace, as: SpeakerIdentity | undefined, watch: boolean): void {
    const existing = this.relays.get(sessionId);
    if (existing) {
      existing.place = place;
      existing.watch = watch;
      return;
    }
    const relay: Relay = { sessionId, adapter, place, as, unsubscribe: () => {}, streams: new Map(), activity: null, prompts: new Map(), watch, chain: Promise.resolve(), finished: new Set() };
    relay.unsubscribe = subscribe(sessionId, (events) => {
      relay.chain = relay.chain
        .then(() => this.onSessionEvents(relay, events))
        .catch((error) => this.log(`relay ${sessionId}: ${String(error)}`));
    });
    this.relays.set(sessionId, relay);
  }

  private streamText(entry: { text: string }, relay: Relay): string {
    return relay.activity ? `${entry.text}\n\n… ${relay.activity}`.trim() : entry.text;
  }

  private async onSessionEvents(relay: Relay, events: SessionEvent[]): Promise<void> {
    const approvalsActive = await this.deps.approvals.active().catch(() => false);
    for (const event of events) {
      const payload = event.payload;
      switch (payload.type) {
        case "message.delta": {
          let entry = relay.streams.get(payload.message_id);
          if (!entry) {
            if (relay.watch || relay.finished.has(payload.message_id)) break;
            const stream = relay.adapter.stream(relay.place, relay.as);
            entry = { stream, text: "" };
            relay.streams.set(payload.message_id, entry);
            this.streamOwners.set(stream.id, relay.sessionId);
          }
          entry.text += payload.text;
          await entry.stream.update(this.streamText(entry, relay));
          break;
        }
        case "message.assistant": {
          const entry = relay.streams.get(payload.message_id);
          relay.streams.delete(payload.message_id);
          relay.finished.add(payload.message_id);
          if (relay.finished.size > 200) relay.finished.delete(relay.finished.values().next().value!);
          relay.activity = null;
          const text = payload.text.trim();
          if (!text || text === NO_REPLY) {
            await entry?.stream.cancel();
            break;
          }
          if (entry) {
            this.streamOwners.delete(entry.stream.id);
            await entry.stream.finish({ text });
          } else {
            await relay.adapter.send(relay.place, { text }, relay.as);
          }
          break;
        }
        case "tool.started": {
          relay.activity = payload.name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "").replace(/_/g, " ");
          for (const entry of relay.streams.values()) await entry.stream.update(this.streamText(entry, relay));
          break;
        }
        case "turn.completed": {
          relay.activity = null;
          for (const [id, entry] of relay.streams) {
            relay.streams.delete(id);
            this.streamOwners.delete(entry.stream.id);
            if (entry.text.trim() && entry.text.trim() !== NO_REPLY) await entry.stream.finish({ text: entry.text.trim() });
            else await entry.stream.cancel();
          }
          break;
        }
        case "permission.requested": {
          if (approvalsActive) break;
          const requestId = payload.request_id;
          const summary = payload.summary;
          setTimeout(() => void this.showPermission(relay, requestId, summary).catch(() => {}), PROMPT_DELAY_MS);
          break;
        }
        case "permission.resolved": {
          const messageId = relay.prompts.get(payload.request_id);
          if (messageId) {
            relay.prompts.delete(payload.request_id);
            await relay.adapter.edit(relay.place, messageId, { text: `${payload.decision === "allow" ? "Approved" : "Denied"}${payload.by ? ` by ${payload.by}` : ""}.` }).catch(() => {});
          }
          break;
        }
        case "approval.requested": {
          const sent = await relay.adapter.askApproval(relay.place, {
            summary: `Approval needed (${payload.tier}): ${payload.summary}`,
            data_prefix: `ap:${payload.approval_id}`,
            approver: null,
          }, relay.as);
          relay.prompts.set(payload.approval_id, sent.message_id);
          break;
        }
        case "approval.resolved": {
          const messageId = relay.prompts.get(payload.approval_id);
          if (messageId) {
            relay.prompts.delete(payload.approval_id);
            await relay.adapter.edit(relay.place, messageId, { text: `${payload.status === "approved" ? "Approved" : payload.status === "denied" ? "Denied" : payload.status}${payload.by ? ` by ${payload.by}` : ""}.` }).catch(() => {});
          }
          break;
        }
        case "limit.reached":
          await relay.adapter.send(relay.place, { text: payload.message }, relay.as);
          break;
        case "error":
          if (payload.fatal) await relay.adapter.send(relay.place, { text: `Something went wrong: ${payload.message.slice(0, 300)}` }, relay.as);
          break;
        default:
          break;
      }
    }
  }

  private async showPermission(relay: Relay, requestId: string, summary: string): Promise<void> {
    if (!this.deps.supervisor.pendingPermissions(relay.sessionId).some((item) => item.request_id === requestId)) return;
    const session = await getSession(relay.sessionId);
    const key = short();
    this.buttons.set(key, { kind: "permission", sessionId: relay.sessionId, requestId, requesterUserId: session?.owner_user_id ?? null });
    const owner = session?.owner_user_id ? (await listChatLinks({ user_id: session.owner_user_id })).find((link) => link.channel === relay.adapter.kind) : null;
    const sent = await relay.adapter.askApproval(relay.place, { summary: `Allow this? ${summary}`, data_prefix: `pm:${key}`, approver: owner?.external_user_id ?? null }, relay.as);
    relay.prompts.set(requestId, sent.message_id);
  }

  // ---- buttons, stop, managed bots ---------------------------------------------------------------

  async onAction(action: InboundAction): Promise<void> {
    if (action.kind === "stop") {
      const sessionId = this.streamOwners.get(action.stream_id);
      if (sessionId) await this.deps.supervisor.interrupt(sessionId).catch(() => {});
      return;
    }
    if (action.kind === "bot_created") return this.onBotCreated(action);
    const adapter = this.adapters.get(action.bot_id);
    const bot = await getChatBot(action.bot_id);
    if (!adapter || !bot) return;
    const link = await getChatLink(bot.kind, action.from.external_user_id);
    if (!link) {
      await adapter.ack(action.action_id, "Link your account first.");
      return;
    }
    const [kind, key, choice] = action.data.split(":");
    if (kind === "stop" && key) {
      const sessionId = this.streamOwners.get(key);
      if (sessionId) await this.deps.supervisor.interrupt(sessionId).catch(() => {});
      await adapter.ack(action.action_id, "Stopping.");
      return;
    }
    if (kind === "ap" && key) {
      try {
        await this.deps.approvals.resolve(key, { decision: choice === "a" ? "approve" : "deny", user_id: link.user_id, grant_scope: "once", reason: `From ${bot.kind}` });
        await adapter.ack(action.action_id, choice === "a" ? "Approved." : "Denied.");
      } catch (error) {
        await adapter.ack(action.action_id, error instanceof Error ? error.message : "Not allowed.");
      }
      return;
    }
    const target = key ? this.buttons.get(key) : undefined;
    if (!target) {
      await adapter.ack(action.action_id, "This button has expired.");
      return;
    }
    if (target.kind === "permission") {
      const session = await getSession(target.sessionId);
      const agent = session ? await this.agentOfSession(session) : null;
      if (agent && await this.refusal(agent, link)) {
        await adapter.ack(action.action_id, "You can't answer this.");
        return;
      }
      // A template that names the requester as approver: only they answer.
      if (target.requesterUserId && link.user_id && target.requesterUserId !== link.user_id) {
        await adapter.ack(action.action_id, "Only the person who asked for this answers it.");
        return;
      }
      this.buttons.delete(key!);
      await this.deps.supervisor.respondPermission(target.sessionId, target.requestId, choice === "a" ? "allow" : "deny", null, link.label, this.actorOf(link)).catch(() => {});
      await adapter.ack(action.action_id, choice === "a" ? "Approved." : "Denied.");
      return;
    }
    if (target.kind === "input") {
      const run = await getTaskRun(target.runId);
      if (run?.trigger.user_id && link.user_id && run.trigger.user_id !== link.user_id) {
        await adapter.ack(action.action_id, "Only the person who started this run answers.");
        return;
      }
      this.buttons.delete(key!);
      const agent = run?.agent_id ? await getPersistentAgent(run.agent_id) : null;
      await this.runner.provideInputs(target.runId, { [target.field]: target.value }, agent);
      await adapter.ack(action.action_id, target.value);
    }
  }

  private async agentOfSession(session: Session): Promise<PersistentAgent | null> {
    for (const thread of await listChatThreadsForSession(session.id)) {
      const agent = await getPersistentAgent(thread.agent_id);
      if (agent) return agent;
    }
    return null;
  }

  /** Pending managed-bot creations: suggested username → agent id. */
  static pendingKey(username: string): string {
    return `pending-bot:${username.toLowerCase()}`;
  }

  /** A member finished creating an agent's bot through the manager bot. */
  private async onBotCreated(action: Extract<InboundAction, { kind: "bot_created" }>): Promise<void> {
    const manager = await getChatBot(action.bot_id);
    const managerAdapter = this.adapters.get(action.bot_id);
    if (!manager || manager.role !== "manager" || !(managerAdapter instanceof TelegramAdapter)) return;
    const link = await getChatLink("telegram", action.owner.external_user_id);
    const agentId = action.created.username ? await readChatCursor(AgentRuntime.pendingKey(action.created.username)) : null;
    const reply = (text: string) => managerAdapter.send({ chat_id: action.owner.external_user_id, thread_id: null }, { text }).catch(() => {});
    if (!link) {
      await reply("Link your Konductor account first, then create the bot again from Konductor.");
      return;
    }
    const agent = agentId ? await getPersistentAgent(agentId) : null;
    if (!agent) {
      await reply(`I don't know which agent @${action.created.username ?? "that bot"} is for. Start bot creation from Konductor.`);
      return;
    }
    const token = await getManagedBotToken(managerAdapter.api, action.created.external_id);
    const botId = `tg_${action.created.external_id}`;
    await writeChannelSecret(botId, "token", token);
    const api = new TelegramApi(token);
    const topics = await configureBotSettings(api, { topics: true });
    await saveChatBot({
      id: botId, kind: "telegram", role: "agent", external_id: action.created.external_id,
      username: action.created.username, display_name: action.created.name, agent_id: agent.id,
      delivery: manager.delivery, topics_enabled: topics,
    });
    if (!agent.channels.some((channel) => channel.bot_id === botId)) {
      await updatePersistentAgent(agent.id, { channels: [...agent.channels, { kind: "telegram", bot_id: botId, chats: [] }] });
    }
    await writeChatCursor(AgentRuntime.pendingKey(action.created.username ?? ""), "");
    await this.reload();
    await reply(`@${action.created.username} is ready as ${agent.name}.${agentListens(agent.status) ? "" : " Publish the agent to start talking to it."}`);
  }

  // ---- schedules ---------------------------------------------------------------------------------

  async tickSchedules(now = new Date()): Promise<void> {
    const minute = now.toISOString().slice(0, 16);
    for (const agent of await listPersistentAgents()) {
      if (agent.status !== "published") continue;
      for (const schedule of agent.schedules) {
        if (!schedule.enabled || !cronMatches(schedule.cron, now, schedule.time_zone)) continue;
        const key = `${agent.id}/${schedule.id}`;
        if (this.firedMinutes.get(key) === minute) continue;
        this.firedMinutes.set(key, minute);
        await this.runSchedule(agent, schedule).catch((error) => this.log(`schedule ${key} failed: ${String(error)}`));
      }
    }
  }

  private async runSchedule(agent: PersistentAgent, schedule: PersistentAgent["schedules"][number]): Promise<void> {
    let channel: TaskChannelRef | null = null;
    if (schedule.chat) {
      const bot = await getChatBot(schedule.chat.bot_id);
      if (bot) channel = { kind: bot.kind, bot_id: bot.id, chat_id: schedule.chat.chat_id, thread_id: schedule.chat.thread_id };
    } else if (agent.people.owner_user_id || !(await isAuthenticationRequired().catch(() => false))) {
      // Reports go to the owner's direct messages with the agent's first bot.
      const channelSpec = agent.channels[0];
      const adapter = channelSpec ? this.adapters.get(channelSpec.bot_id) : null;
      const owner = (await listChatLinks({ user_id: agent.people.owner_user_id ?? null })).find((link) => link.channel === adapter?.kind);
      const place = adapter && owner ? await adapter.directPlace(owner.external_user_id) : null;
      if (adapter && place) {
        const thread = await adapter.openThread(place.chat_id, `${schedule.template_id} ${new Date().toISOString().slice(0, 10)}`, this.speaker(agent, adapter)) ?? place;
        channel = { kind: adapter.kind, bot_id: adapter.botId, chat_id: thread.chat_id, thread_id: thread.thread_id };
      }
    }
    const run = await this.runner.start({
      projectId: agent.project_id,
      templateId: schedule.template_id,
      inputs: schedule.inputs,
      trigger: { kind: "schedule", user_id: agent.people.owner_user_id, label: `schedule ${schedule.id}` },
      agent,
      channel,
    });
    if (channel) {
      await saveChatThread({
        channel: channel.kind, bot_id: channel.bot_id, chat_id: channel.chat_id, thread_id: channel.thread_id,
        agent_id: agent.id, project_id: agent.project_id, session_id: run.session_id, task_run_id: run.id, user_id: agent.people.owner_user_id,
      });
    }
  }

  /** Start every listening agent's templates that declare `event:<name>`. */
  async fireEvent(projectId: string, event: string, inputs: Record<string, unknown>): Promise<TaskRun[]> {
    const runs: TaskRun[] = [];
    for (const agent of await listPersistentAgents({ project_id: projectId })) {
      if (agent.status !== "published") continue;
      for (const template of await this.agentTemplates(agent)) {
        if (!template.triggers.some((trigger) => trigger.kind === "event" && trigger.event === event)) continue;
        runs.push(await this.runner.start({ projectId, templateId: template.id, inputs, trigger: { kind: "event", label: `event ${event}` }, agent }));
      }
    }
    return runs;
  }

  // ---- budgets --------------------------------------------------------------------------------------

  /** Refuse new work once an agent has spent its daily or monthly budget. */
  async budgetRefusal(agent: PersistentAgent): Promise<string | null> {
    if (!agent.budget.per_day_usd && !agent.budget.per_month_usd) return null;
    const now = new Date();
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const runs = await listTaskRuns({ agent_id: agent.id, since: month, limit: 1000 });
    const spent = (since: string) => runs.filter((run) => run.created_at >= since).reduce((sum, run) => sum + (run.cost_usd ?? 0), 0);
    if (agent.budget.per_day_usd && spent(day) >= agent.budget.per_day_usd) return `${agent.name} has used today's budget ($${agent.budget.per_day_usd}).`;
    if (agent.budget.per_month_usd && spent(month) >= agent.budget.per_month_usd) return `${agent.name} has used this month's budget ($${agent.budget.per_month_usd}).`;
    return null;
  }
}
