import {
  PersistentAgentSchema,
  TERMINAL_TASK_RUN_STATUSES,
  TaskModeSchema,
  type ChatBot,
  type PersistentAgent,
  type PersistentAgentStatus,
  type TaskRun,
} from "@konductor/schema";
import {
  PersistentAgentExistsError,
  createChatLinkToken,
  createPersistentAgent,
  deleteChatBot,
  deletePersistentAgent,
  getAuthUser,
  listAllAuthUsers,
  getChatBot,
  getPersistentAgent,
  getProject,
  getTaskRun,
  isAuthenticationRequired,
  listChatBots,
  listChatLinks,
  listPersistentAgentVersions,
  listPersistentAgents,
  listTaskRuns,
  patchChatBot,
  publishPersistentAgent,
  readConfig,
  readInstanceSettings,
  removeChatLink,
  rollbackPersistentAgent,
  saveChatBot,
  updatePersistentAgent,
  writeChannelSecret,
  writeChatCursor,
} from "@konductor/store";
import { HostApiError } from "../errors.js";
import { requireHostLocal } from "../caller.js";
import { AgentRuntime } from "./runtime.js";
import { SlackAdapter, slackAppManifest } from "./channels/slack.js";
import { TelegramApi, configureBotSettings, newBotLink, suggestBotUsername, type TelegramBotInfo } from "./channels/telegram.js";
import { installStarter, lintTemplate, listStarters, listTemplateFiles, loadTemplate } from "./templates.js";

/**
 * Host routes for persistent agents, chat bots, account links, task templates and
 * task runs. Only callers holding the host-local key reach them: the dashboard API
 * (which has authenticated the person and passes `user_id`) and the CLI on this
 * machine. With sign-in on, creating and changing agents and bots is for
 * administrators. Telegram's webhook (`/channels/telegram/:bot`) is the one public
 * route; it is authenticated by its secret header.
 */

type Handler = (m: RegExpMatchArray, req: Request, url: URL, data: Record<string, unknown>) => Promise<Response>;

const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Fields an operator may set on an agent; lifecycle moves through its own routes. */
const EDITABLE = ["name", "avatar_url", "soul", "profile_id", "channels", "tasks", "free_form", "memory", "access", "schedules", "people", "manners", "budget"] as const;

const TRANSITIONS: Record<string, { from: PersistentAgentStatus[]; to: PersistentAgentStatus }> = {
  test: { from: ["draft", "paused", "published"], to: "testing" },
  pause: { from: ["published", "testing"], to: "paused" },
  resume: { from: ["paused"], to: "published" },
  suspend: { from: ["draft", "testing", "published", "paused"], to: "suspended" },
  retire: { from: ["draft", "testing", "published", "paused", "suspended"], to: "retired" },
};

export function agentMetrics(runs: TaskRun[]): Record<string, unknown> {
  const finished = runs.filter((run) => TERMINAL_TASK_RUN_STATUSES.includes(run.status));
  const succeeded = finished.filter((run) => run.status === "succeeded");
  const durations = finished.flatMap((run) => (run.started_at && run.ended_at ? [Date.parse(run.ended_at) - Date.parse(run.started_at)] : []));
  const costs = succeeded.flatMap((run) => (run.cost_usd !== null ? [run.cost_usd] : []));
  const byTemplate: Record<string, number> = {};
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  for (const run of runs.filter((item) => item.created_at >= weekAgo)) byTemplate[run.template_id] = (byTemplate[run.template_id] ?? 0) + 1;
  return {
    runs: runs.length,
    finished: finished.length,
    success_rate: finished.length ? succeeded.length / finished.length : null,
    first_try_rate: succeeded.length ? succeeded.filter((run) => run.attempts === 0).length / succeeded.length : null,
    median_minutes: durations.length ? durations.sort((a, b) => a - b)[Math.floor(durations.length / 2)]! / 60_000 : null,
    cost_per_successful_run_usd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) / costs.length : null,
    runs_last_7_days_by_template: byTemplate,
  };
}

export function createAgentRoutes(ctx: {
  runtime: AgentRuntime;
  json: (data: unknown, status?: number) => Response;
  jsonError: (error: unknown) => Response;
}) {
  const { runtime, json } = ctx;

  async function body(req: Request): Promise<Record<string, unknown>> {
    if (req.method === "GET" || req.method === "DELETE") return {};
    const text = await req.text();
    if (!text.trim()) return {};
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new HostApiError("Request body must be JSON.", { status: 400, code: "INVALID_JSON" });
    }
  }

  /** With sign-in on, only administrators create or change agents and bots. */
  async function requireManager(data: Record<string, unknown>, url: URL): Promise<string | null> {
    const userId = str(data["user_id"]) ?? url.searchParams.get("user_id");
    // Every route here is host-local. Without a user id the caller is the machine's
    // operator (the local CLI), as elsewhere on the host; the dashboard API always
    // passes the signed-in person, who must then be an administrator.
    if (!userId || !(await isAuthenticationRequired().catch(() => false))) return userId;
    const user = await getAuthUser(userId);
    if (!user || user.role !== "admin" || user.status === "disabled") {
      throw new HostApiError("Only an administrator manages agents and their bots.", { status: 403, code: "ADMIN_REQUIRED" });
    }
    return user.id;
  }

  async function resolveMember(idOrEmail: string): Promise<string> {
    const byId = await getAuthUser(idOrEmail);
    if (byId) return byId.id;
    const matches = (await listAllAuthUsers()).filter((user) => user.email.toLowerCase() === idOrEmail.toLowerCase() && user.status !== "disabled");
    if (matches.length === 1) return matches[0]!.id;
    if (!matches.length) throw new HostApiError(`No member ${idOrEmail}.`, { status: 404, code: "AUTH_USER_NOT_FOUND" });
    throw new HostApiError(`${idOrEmail} has ${matches.length} accounts; pass one id: ${matches.map((user) => `${user.id} (${user.display_name || user.scope_id})`).join(", ")}.`, { status: 409, code: "CHAT_LINK_INVALID" });
  }

  async function requireAgent(id: string): Promise<PersistentAgent> {
    const agent = await getPersistentAgent(id);
    if (!agent) throw new HostApiError(`No agent ${id}.`, { status: 404, code: "PERSISTENT_AGENT_NOT_FOUND" });
    return agent;
  }

  async function repoOf(projectId: string): Promise<string> {
    const entry = await getProject(projectId);
    if (!entry) throw new HostApiError(`Project ${projectId} not found.`, { status: 404, code: "PROJECT_NOT_FOUND" });
    return entry.repo_path;
  }

  /** Problems that keep an agent from listening. */
  async function agentProblems(agent: PersistentAgent): Promise<string[]> {
    const problems: string[] = [];
    if (agent.channels.length === 0) problems.push("Give the agent a bot first (Telegram or Slack).");
    for (const channel of agent.channels) {
      const bot = await getChatBot(channel.bot_id);
      if (!bot) problems.push(`Bot ${channel.bot_id} does not exist.`);
      else if (bot.status === "disabled") problems.push(`Bot ${bot.id} is disabled.`);
    }
    const repo = await repoOf(agent.project_id);
    const files = await listTemplateFiles(repo);
    for (const task of agent.tasks) {
      const file = files.find((item) => item.template?.id === task);
      if (!file) problems.push(`Task template ${task} is missing from konductor/tasks/.`);
    }
    const config = await readConfig(repo);
    const profileId = agent.profile_id ?? config?.agents?.default_profile;
    const profile = config?.agents?.profiles.find((item) => item.id === profileId);
    if (!profile) problems.push(`Profile ${profileId ?? "(default)"} is not in the project configuration.`);
    else if (profile.permission_mode === "bypass") problems.push(`Profile ${profile.id} bypasses permissions; agents need one that asks, so their tool rules hold.`);
    return problems;
  }

  async function startBot(): Promise<void> {
    await runtime.reload();
  }

  const routes: Array<{ method: string; pattern: RegExp; handler: Handler }> = [
    // ---- agents -------------------------------------------------------------------------
    {
      method: "GET", pattern: /^\/persistent-agents$/, handler: async (_m, _req, url) => {
        const projectId = url.searchParams.get("project_id");
        return json({ agents: await listPersistentAgents(projectId ? { project_id: projectId } : {}) });
      },
    },
    {
      method: "POST", pattern: /^\/persistent-agents$/, handler: async (_m, _req, url, data) => {
        const userId = await requireManager(data, url);
        const projectId = str(data["project_id"]);
        if (!projectId) throw new HostApiError("project_id is required.", { status: 400, code: "PERSISTENT_AGENT_INVALID" });
        await repoOf(projectId);
        const fields: Record<string, unknown> = { id: data["id"], project_id: projectId, created_by_user_id: userId };
        for (const key of EDITABLE) if (data[key] !== undefined) fields[key] = data[key];
        if (!fields["people"]) fields["people"] = { owner_user_id: userId };
        const parsed = PersistentAgentSchema.omit({ created_at: true, updated_at: true }).safeParse(fields);
        if (!parsed.success) throw new HostApiError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "), { status: 400, code: "PERSISTENT_AGENT_INVALID" });
        try {
          return json({ agent: await createPersistentAgent(parsed.data) }, 201);
        } catch (error) {
          if (error instanceof PersistentAgentExistsError) throw new HostApiError(error.message, { status: 409, code: "PERSISTENT_AGENT_EXISTS" });
          throw error;
        }
      },
    },
    {
      method: "GET", pattern: /^\/persistent-agents\/([^/]+)$/, handler: async (m) => {
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        return json({
          agent,
          versions: (await listPersistentAgentVersions(agent.id)).map((version) => ({ version: version.version, published_at: version.published_at, published_by_user_id: version.published_by_user_id })),
          problems: await agentProblems(agent),
          metrics: agentMetrics(await listTaskRuns({ agent_id: agent.id, limit: 1000 })),
        });
      },
    },
    {
      method: "PATCH", pattern: /^\/persistent-agents\/([^/]+)$/, handler: async (m, _req, url, data) => {
        await requireManager(data, url);
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        if (agent.status === "retired") throw new HostApiError("A retired agent cannot change.", { status: 409, code: "PERSISTENT_AGENT_STATE" });
        const patch: Record<string, unknown> = {};
        for (const key of EDITABLE) if (data[key] !== undefined) patch[key] = data[key];
        const parsed = PersistentAgentSchema.safeParse({ ...agent, ...patch });
        if (!parsed.success) throw new HostApiError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "), { status: 400, code: "PERSISTENT_AGENT_INVALID" });
        const updated = await updatePersistentAgent(agent.id, patch as Partial<PersistentAgent>);
        await runtime.reload();
        return json({ agent: updated });
      },
    },
    {
      method: "DELETE", pattern: /^\/persistent-agents\/([^/]+)$/, handler: async (m, _req, url, data) => {
        await requireManager(data, url);
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        if (!["draft", "retired"].includes(agent.status)) throw new HostApiError("Retire the agent before deleting it.", { status: 409, code: "PERSISTENT_AGENT_STATE" });
        await deletePersistentAgent(agent.id);
        await runtime.reload();
        return json({ deleted: agent.id });
      },
    },
    {
      method: "POST", pattern: /^\/persistent-agents\/([^/]+)\/(publish|test|pause|resume|suspend|retire|rollback)$/, handler: async (m, _req, url, data) => {
        const userId = await requireManager(data, url);
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        const action = m[2]!;
        let updated: PersistentAgent;
        if (action === "publish" || action === "rollback") {
          if (agent.status === "retired") throw new HostApiError("A retired agent cannot be published.", { status: 409, code: "PERSISTENT_AGENT_STATE" });
          if (action === "rollback") {
            const version = Number(data["version"]);
            if (!Number.isInteger(version) || version < 1) throw new HostApiError("version is required.", { status: 400, code: "PERSISTENT_AGENT_INVALID" });
            updated = await rollbackPersistentAgent(agent.id, version, userId).catch((error: unknown) => {
              throw new HostApiError(error instanceof Error ? error.message : String(error), { status: 404, code: "PERSISTENT_AGENT_NOT_FOUND" });
            });
          } else {
            const problems = await agentProblems(agent);
            if (problems.length) throw new HostApiError(problems.join(" "), { status: 409, code: "PERSISTENT_AGENT_STATE" });
            updated = await publishPersistentAgent(agent.id, userId);
          }
        } else {
          const transition = TRANSITIONS[action]!;
          if (!transition.from.includes(agent.status)) {
            throw new HostApiError(`A ${agent.status} agent cannot ${action}.`, { status: 409, code: "PERSISTENT_AGENT_STATE" });
          }
          if (action === "test") {
            const problems = await agentProblems(agent);
            if (problems.length) throw new HostApiError(problems.join(" "), { status: 409, code: "PERSISTENT_AGENT_STATE" });
          }
          if (action === "resume" && !agent.published_version) throw new HostApiError("Publish the agent first.", { status: 409, code: "PERSISTENT_AGENT_STATE" });
          updated = (await updatePersistentAgent(agent.id, {
            status: transition.to,
            suspended_reason: action === "suspend" ? str(data["reason"]) ?? "Suspended by an administrator." : null,
          }))!;
        }
        await runtime.reload();
        return json({ agent: updated });
      },
    },
    {
      method: "GET", pattern: /^\/persistent-agents\/([^/]+)\/runs$/, handler: async (m, _req, url) => {
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        return json({ runs: await listTaskRuns({ agent_id: agent.id, limit: Number(url.searchParams.get("limit") ?? 50) || 50 }) });
      },
    },
    {
      // Managed bots: a link that creates this agent's own Telegram bot through the manager bot.
      method: "POST", pattern: /^\/persistent-agents\/([^/]+)\/telegram-bot$/, handler: async (m, _req, url, data) => {
        await requireManager(data, url);
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        const managers = (await listChatBots("telegram")).filter((bot) => bot.role === "manager" && bot.status !== "disabled");
        const manager = managers.find((bot) => bot.id === str(data["manager_bot_id"])) ?? managers[0];
        if (!manager?.username) throw new HostApiError("Connect a Telegram manager bot first (konductor bots telegram --manager).", { status: 409, code: "CHAT_BOT_NOT_FOUND" });
        const username = str(data["username"]) ?? suggestBotUsername(agent.id, (manager.username.replace(/_?bot$/i, "") || "konductor").slice(0, 10));
        if (!/^[a-z][a-z0-9_]{3,30}bot$/i.test(username)) throw new HostApiError("Telegram bot usernames are 5-32 letters, digits or _ and end in bot.", { status: 400, code: "PERSISTENT_AGENT_INVALID" });
        await writeChatCursor(AgentRuntime.pendingKey(username), agent.id);
        return json({ link: newBotLink(manager.username, username, agent.name), username, manager: manager.username });
      },
    },
    {
      method: "POST", pattern: /^\/persistent-agents\/([^/]+)\/sync-commands$/, handler: async (m) => {
        const agent = await requireAgent(decodeURIComponent(m[1]!));
        for (const channel of agent.channels) await runtime.syncCommands(channel.bot_id).catch(() => {});
        return json({ ok: true });
      },
    },

    // ---- bots -------------------------------------------------------------------------------
    {
      method: "GET", pattern: /^\/chat-bots$/, handler: async () => {
        const bots = await listChatBots();
        return json({ bots: bots.map((bot) => ({ ...bot, listening: Boolean(runtime.adapter(bot.id)) })) });
      },
    },
    {
      method: "POST", pattern: /^\/chat-bots\/telegram$/, handler: async (_m, _req, url, data) => {
        await requireManager(data, url);
        const token = str(data["token"]);
        if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new HostApiError("Paste the bot token from @BotFather (digits:letters).", { status: 400, code: "CHAT_BOT_TOKEN_INVALID" });
        const role = data["role"] === "manager" ? "manager" : "agent";
        const api = new TelegramApi(token);
        let info: TelegramBotInfo;
        try {
          info = await api.call<TelegramBotInfo>("getMe");
        } catch (error) {
          throw new HostApiError(`Telegram refused the token: ${error instanceof Error ? error.message : String(error)}`, { status: 400, code: "CHANNEL_ERROR" });
        }
        const topics = info.has_topics_enabled || await configureBotSettings(api, { topics: true });
        const manages = role === "manager" ? (info.can_manage_bots || await configureBotSettings(api, { manageBots: true })) : false;
        const id = `tg_${info.id}`;
        await writeChannelSecret(id, "token", token);
        const agentId = str(data["agent_id"]);
        const settings = (() => { try { return readInstanceSettings(); } catch { return null; } })();
        const bot = await saveChatBot({
          id, kind: "telegram", role, external_id: String(info.id), username: info.username ?? null, display_name: info.first_name,
          agent_id: role === "agent" ? agentId : null,
          default_agent_id: str(data["default_agent_id"]),
          delivery: settings?.mode === "server" && settings.public_url ? "webhook" : "polling",
          topics_enabled: Boolean(topics),
          can_manage_bots: Boolean(manages),
        });
        if (agentId) {
          const agent = await requireAgent(agentId);
          if (!agent.channels.some((channel) => channel.bot_id === id)) await updatePersistentAgent(agent.id, { channels: [...agent.channels, { kind: "telegram", bot_id: id, chats: [] }] });
        }
        await startBot();
        const notes: string[] = [];
        if (!topics) notes.push("Turn on Threaded Mode for this bot in @BotFather so each conversation gets its own topic.");
        if (role === "manager" && !manages) notes.push("Turn on Bot Management Mode for this bot in @BotFather (Bot Settings) so it can create agent bots.");
        return json({ bot, notes }, 201);
      },
    },
    {
      method: "POST", pattern: /^\/chat-bots\/slack$/, handler: async (_m, _req, url, data) => {
        await requireManager(data, url);
        const botToken = str(data["bot_token"]);
        const appToken = str(data["app_token"]);
        if (!botToken?.startsWith("xoxb-") || !appToken?.startsWith("xapp-")) {
          throw new HostApiError("Slack needs the bot token (xoxb-) and an app-level token with connections:write (xapp-).", { status: 400, code: "CHAT_BOT_TOKEN_INVALID" });
        }
        const probe = new SlackAdapter({ botId: "probe", botToken, appToken });
        let identity: { team_id: string; bot_user_id: string; team: string | null };
        try {
          identity = await probe.identity();
        } catch (error) {
          throw new HostApiError(`Slack refused the token: ${error instanceof Error ? error.message : String(error)}`, { status: 400, code: "CHANNEL_ERROR" });
        }
        const id = `slack_${identity.team_id.toLowerCase()}`;
        await writeChannelSecret(id, "token", botToken);
        await writeChannelSecret(id, "app_token", appToken);
        const bot = await saveChatBot({
          id, kind: "slack", role: "app", external_id: identity.team_id, username: identity.bot_user_id, display_name: identity.team,
          default_agent_id: str(data["default_agent_id"]), delivery: "socket",
        });
        const defaultAgent = str(data["default_agent_id"]);
        if (defaultAgent) {
          const agent = await requireAgent(defaultAgent);
          if (!agent.channels.some((channel) => channel.bot_id === id)) await updatePersistentAgent(agent.id, { channels: [...agent.channels, { kind: "slack", bot_id: id, chats: [] }] });
        }
        await startBot();
        return json({ bot }, 201);
      },
    },
    {
      method: "GET", pattern: /^\/chat-bots\/slack\/manifest$/, handler: async (_m, _req, url) => json(slackAppManifest(url.searchParams.get("name") ?? "Konductor")),
    },
    {
      method: "PATCH", pattern: /^\/chat-bots\/([^/]+)$/, handler: async (m, _req, url, data) => {
        await requireManager(data, url);
        const id = decodeURIComponent(m[1]!);
        const patch: Partial<ChatBot> = {};
        if (data["default_agent_id"] !== undefined) patch.default_agent_id = str(data["default_agent_id"]);
        if (data["agent_id"] !== undefined) patch.agent_id = str(data["agent_id"]);
        if (data["status"] === "disabled" || data["status"] === "active") patch.status = data["status"];
        const bot = await patchChatBot(id, patch);
        if (!bot) throw new HostApiError(`No bot ${id}.`, { status: 404, code: "CHAT_BOT_NOT_FOUND" });
        await runtime.reload();
        return json({ bot });
      },
    },
    {
      method: "DELETE", pattern: /^\/chat-bots\/([^/]+)$/, handler: async (m, _req, url, data) => {
        await requireManager(data, url);
        const id = decodeURIComponent(m[1]!);
        if (!(await getChatBot(id))) throw new HostApiError(`No bot ${id}.`, { status: 404, code: "CHAT_BOT_NOT_FOUND" });
        for (const agent of await listPersistentAgents()) {
          if (agent.channels.some((channel) => channel.bot_id === id)) await updatePersistentAgent(agent.id, { channels: agent.channels.filter((channel) => channel.bot_id !== id) });
        }
        await deleteChatBot(id);
        await runtime.reload();
        return json({ deleted: id });
      },
    },

    // ---- account links ------------------------------------------------------------------------
    {
      method: "POST", pattern: /^\/chat-links$/, handler: async (_m, _req, url, data) => {
        // The dashboard API passes the signed-in person; locally it is the operator.
        const callerId = str(data["user_id"]);
        const auth = await isAuthenticationRequired().catch(() => false);
        // `user` (an id or email) links someone else's account: the local operator may,
        // and so may an administrator from the dashboard.
        const target = str(data["user"]);
        let userId = callerId;
        if (target) {
          if (callerId && callerId !== target) await requireManager(data, url);
          userId = await resolveMember(target);
        }
        if (auth && !userId) {
          throw new HostApiError("Sign-in is on: say whose account to link (konductor bots link --user <email or id>).", { status: 400, code: "SESSION_REQUIRED" });
        }
        const user = userId ? await getAuthUser(userId) : null;
        const label = str(data["label"]) ?? user?.display_name ?? user?.email ?? "Operator";
        const { token, expires_at } = await createChatLinkToken(user?.id ?? null, label);
        // A disabled bot answers nobody, so it is no place to send a code.
        const links = (await listChatBots()).filter((bot) => bot.status !== "disabled").flatMap((bot) => {
          const adapter = runtime.adapter(bot.id);
          const link = adapter?.linkUrl(token) ?? null;
          return [{ bot_id: bot.id, kind: bot.kind, username: bot.username, url: link, instructions: link ? `Open ${link}` : `Send "link ${token}" to the app in a direct message.` }];
        });
        return json({ token, expires_at, links });
      },
    },
    {
      method: "GET", pattern: /^\/chat-links$/, handler: async (_m, _req, url) => {
        const userId = url.searchParams.get("user_id");
        return json({ links: await listChatLinks(userId ? { user_id: userId } : {}) });
      },
    },
    {
      method: "DELETE", pattern: /^\/chat-links\/(telegram|slack)\/([^/]+)$/, handler: async (m, _req, url, data) => {
        const userId = str(data["user_id"]) ?? url.searchParams.get("user_id");
        const auth = await isAuthenticationRequired().catch(() => false);
        const links = await listChatLinks();
        const link = links.find((item) => item.channel === m[1] && item.external_user_id === decodeURIComponent(m[2]!));
        if (auth && link && link.user_id !== userId) await requireManager(data, url);
        return json({ removed: await removeChatLink(m[1] as "telegram" | "slack", decodeURIComponent(m[2]!)) });
      },
    },

    // ---- task templates and runs ------------------------------------------------------------------
    {
      method: "GET", pattern: /^\/task-starters$/, handler: async () => json({ starters: await listStarters() }),
    },
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/task-templates$/, handler: async (m) => {
        const repo = await repoOf(decodeURIComponent(m[1]!));
        const files = await listTemplateFiles(repo);
        return json({
          templates: await Promise.all(files.map(async (file) => ({
            path: file.path,
            error: file.error,
            template: file.template,
            problems: file.template ? await lintTemplate(repo, file.template) : [],
          }))),
        });
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/task-templates\/install$/, handler: async (m, _req, url, data) => {
        await requireManager(data, url);
        const starter = str(data["starter"]);
        if (!starter) throw new HostApiError("starter is required.", { status: 400, code: "TASK_TEMPLATE_NOT_FOUND" });
        return json(await installStarter(await repoOf(decodeURIComponent(m[1]!)), starter), 201);
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/task-runs$/, handler: async (m, _req, _url, data) => {
        const projectId = decodeURIComponent(m[1]!);
        const templateId = str(data["template_id"]);
        if (!templateId) throw new HostApiError("template_id is required.", { status: 400, code: "TASK_TEMPLATE_NOT_FOUND" });
        const mode = TaskModeSchema.safeParse(data["mode"]);
        const agentId = str(data["agent_id"]);
        const agent = agentId ? await requireAgent(agentId) : null;
        const userId = str(data["user_id"]);
        const user = userId ? await getAuthUser(userId) : null;
        const run = await runtime.runner.start({
          projectId,
          templateId,
          inputs: (data["inputs"] && typeof data["inputs"] === "object" ? data["inputs"] : {}) as Record<string, unknown>,
          trigger: { kind: "manual", user_id: user?.id ?? null, label: user?.display_name ?? user?.email ?? "operator" },
          agent,
          ...(mode.success ? { mode: mode.data } : {}),
        });
        return json({ run }, 201);
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/task-templates\/([^/]+)\/evals$/, handler: async (m) => {
        const projectId = decodeURIComponent(m[1]!);
        const template = await loadTemplate(await repoOf(projectId), decodeURIComponent(m[2]!));
        if (!template.evals.length) throw new HostApiError(`${template.id} has no evals.`, { status: 400, code: "TASK_TEMPLATE_INVALID" });
        // One case at a time, so an eval never trips the project's session cap.
        const batch = new Date().toISOString();
        void (async () => {
          for (const evalCase of template.evals) {
            const run = await runtime.runner.start({ projectId, templateId: template.id, inputs: evalCase.inputs, trigger: { kind: "eval", label: `eval ${batch}` }, evalCase, mode: "shadow" }).catch(() => null);
            if (!run) continue;
            while (true) {
              const current = await getTaskRun(run.id);
              if (!current || TERMINAL_TASK_RUN_STATUSES.includes(current.status) || current.status === "collecting_inputs") break;
              await Bun.sleep(2000);
            }
          }
        })();
        return json({ template_id: template.id, version: template.version, cases: template.evals.map((item) => item.name), batch }, 202);
      },
    },
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/task-templates\/([^/]+)\/evals$/, handler: async (m) => {
        const projectId = decodeURIComponent(m[1]!);
        const templateId = decodeURIComponent(m[2]!);
        const runs = (await listTaskRuns({ project_id: projectId, template_id: templateId, limit: 500 })).filter((run) => run.eval_case);
        const latest = new Map<string, TaskRun>();
        for (const run of runs) if (!latest.has(run.eval_case!)) latest.set(run.eval_case!, run);
        const results = [...latest.values()];
        const done = results.filter((run) => TERMINAL_TASK_RUN_STATUSES.includes(run.status));
        return json({
          results: results.map((run) => ({ case: run.eval_case, version: run.template_version, status: run.status, checks: run.checks, run_id: run.id })),
          pass_rate: done.length ? done.filter((run) => run.status === "succeeded").length / done.length : null,
        });
      },
    },
    {
      method: "GET", pattern: /^\/projects\/([^/]+)\/task-runs$/, handler: async (m, _req, url) => {
        return json({
          runs: await listTaskRuns({
            project_id: decodeURIComponent(m[1]!),
            ...(url.searchParams.get("template_id") ? { template_id: url.searchParams.get("template_id")! } : {}),
            ...(url.searchParams.get("agent_id") ? { agent_id: url.searchParams.get("agent_id")! } : {}),
            limit: Number(url.searchParams.get("limit") ?? 50) || 50,
          }),
        });
      },
    },
    {
      method: "POST", pattern: /^\/projects\/([^/]+)\/task-events$/, handler: async (m, _req, _url, data) => {
        const event = str(data["event"]);
        if (!event) throw new HostApiError("event is required.", { status: 400, code: "TASK_INPUTS_INVALID" });
        const runs = await runtime.fireEvent(decodeURIComponent(m[1]!), event, (data["inputs"] && typeof data["inputs"] === "object" ? data["inputs"] : {}) as Record<string, unknown>);
        return json({ runs });
      },
    },
    {
      method: "GET", pattern: /^\/task-runs\/([^/]+)$/, handler: async (m) => {
        const run = await getTaskRun(decodeURIComponent(m[1]!));
        if (!run) throw new HostApiError("Task run not found.", { status: 404, code: "TASK_RUN_NOT_FOUND" });
        return json({ run, report: runtime.report(run) });
      },
    },
    {
      method: "POST", pattern: /^\/task-runs\/([^/]+)\/stop$/, handler: async (m) => json({ run: await runtime.runner.stopRun(decodeURIComponent(m[1]!)) }),
    },
  ];

  return {
    async handle(req: Request, url: URL): Promise<Response | null> {
      const webhook = url.pathname.match(/^\/channels\/telegram\/([^/]+)$/);
      if (webhook && req.method === "POST") return runtime.handleWebhook(decodeURIComponent(webhook[1]!), req);
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = url.pathname.match(route.pattern);
        if (!match) continue;
        try {
          await requireHostLocal(req);
          return await route.handler(match, req, url, await body(req));
        } catch (error) {
          return ctx.jsonError(error);
        }
      }
      return null;
    },
  };
}
