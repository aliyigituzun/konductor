import { readFile } from "node:fs/promises";
import type { ChatBot, PersistentAgent, TaskRun } from "@konductor/schema";
import { fmt, relativeTime, table } from "../ui/format.js";
import { call, client, fail, positionals, project, type Client } from "./session.js";

/**
 * `konductor persistent`, `konductor bots`, `konductor tasks`: persistent agents, the
 * chat bots that speak for them, and task templates and their runs. All three go
 * through the host on this machine (host-local key); bot tokens are read from a
 * file, an environment variable, or stdin, never from the command line.
 */

function option(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function options(args: string[], name: string): string[] {
  return args.flatMap((arg, index) => (arg === name && args[index + 1] ? [args[index + 1]!] : []));
}

/** Flags without a value; every other `--flag` takes the next argument. */
const SWITCHES = ["--manager", "--wait"];

function args(list: string[]): string[] {
  return positionals(list, SWITCHES);
}

async function secretFrom(fileFlag: string | null, envName: string, label: string): Promise<string> {
  if (fileFlag) return (await readFile(fileFlag, "utf-8")).trim();
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) {
    const piped = (await new Response(Bun.stdin.stream()).text()).trim();
    if (piped) return piped;
  }
  const typed = prompt(`${label}:`)?.trim();
  if (!typed) fail(`No ${label.toLowerCase()} given.`, [`Pass --token-file <path>, set ${envName}, or pipe it in.`]);
  return typed;
}

function statusLabel(status: string): string {
  if (status === "published" || status === "succeeded" || status === "active") return fmt.green(status);
  if (status === "testing" || status === "running" || status === "checking" || status === "retrying" || status === "collecting_inputs") return fmt.yellow(status);
  if (status === "failed" || status === "suspended" || status === "error") return fmt.red(status);
  return fmt.dim(status);
}

function inputPairs(list: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const pair of list) {
    const match = pair.match(/^([a-z][a-z0-9_]*)=([\s\S]*)$/);
    if (!match) fail(`Inputs are name=value; got ${pair}.`);
    values[match[1]!] = match[2]!;
  }
  return values;
}

const csv = (value: string | null) => (value === null ? undefined : value.split(",").map((item) => item.trim()).filter(Boolean));
const num = (value: string | null) => (value === null ? undefined : value === "none" ? null : Number(value));

// ---- agents -------------------------------------------------------------------------------

const AGENTS_USAGE = [
  "Usage:",
  "  konductor persistent list",
  "  konductor persistent create <id> --name <name> [--soul-file SOUL.md] [--profile <id>] [--tasks a,b]",
  "  konductor persistent show <id>",
  "  konductor persistent set <id> [--name] [--soul-file] [--profile] [--tasks a,b] [--tools a,b] [--approve a,b|none] [--environment none|worktree|local|...]",
  "                         [--avatar <url>] [--free-form on|off] [--group-mode mention_only|watch] [--owner <user-id>]",
  "                         [--budget-run <usd>] [--budget-day <usd>] [--budget-month <usd>] [--chat <bot-id>:<chat-id>[:<topic>]]",
  "  konductor persistent schedule <id> add <name> <template> \"<cron>\" [--tz Europe/Istanbul] [--input k=v]",
  "  konductor persistent schedule <id> remove <name>",
  "  konductor persistent bot <id> [--manager <bot-id>] [--username <name_bot>]   create the agent's own Telegram bot",
  "  konductor persistent test|publish|pause|resume|suspend|retire <id>",
  "  konductor persistent rollback <id> --version <n>",
  "  konductor persistent runs <id>",
  "  konductor persistent delete <id>",
].join("\n");

async function agentPatch(list: string[], current: PersistentAgent | null): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  const name = option(list, "--name");
  if (name) patch["name"] = name;
  const soul = option(list, "--soul-file");
  if (soul) patch["soul"] = await readFile(soul, "utf-8");
  const profile = option(list, "--profile");
  if (profile) patch["profile_id"] = profile === "default" ? null : profile;
  const tasks = csv(option(list, "--tasks"));
  if (tasks) patch["tasks"] = tasks;
  const avatar = option(list, "--avatar");
  if (avatar) patch["avatar_url"] = avatar === "none" ? null : avatar;
  const freeForm = option(list, "--free-form");
  if (freeForm) patch["free_form"] = freeForm === "on";
  const groupMode = option(list, "--group-mode");
  if (groupMode) patch["manners"] = { ...(current?.manners ?? {}), group_mode: groupMode };
  const owner = option(list, "--owner");
  if (owner) patch["people"] = { ...(current?.people ?? {}), owner_user_id: owner === "none" ? null : owner };
  const tools = csv(option(list, "--tools"));
  const environment = option(list, "--environment");
  const approve = csv(option(list, "--approve"));
  if (tools || environment || approve) {
    patch["access"] = {
      ...(current?.access ?? {}),
      ...(tools ? { tools } : {}),
      ...(environment ? { environment } : {}),
      ...(approve ? { approvals: Object.fromEntries(approve.filter((tool) => tool !== "none").map((tool) => [tool, "requester"])) } : {}),
    };
  }
  const budget = { run: num(option(list, "--budget-run")), day: num(option(list, "--budget-day")), month: num(option(list, "--budget-month")) };
  if (budget.run !== undefined || budget.day !== undefined || budget.month !== undefined) {
    patch["budget"] = {
      ...(current?.budget ?? {}),
      ...(budget.run !== undefined ? { per_run_usd: budget.run } : {}),
      ...(budget.day !== undefined ? { per_day_usd: budget.day } : {}),
      ...(budget.month !== undefined ? { per_month_usd: budget.month } : {}),
    };
  }
  const chats = options(list, "--chat");
  if (chats.length) {
    const channels = structuredClone(current?.channels ?? []);
    for (const spec of chats) {
      const [botId, chatId, topic] = spec.split(":");
      const channel = channels.find((item) => item.bot_id === botId);
      if (!botId || !chatId || !channel) fail(`--chat needs <bot-id>:<chat-id> for a bot the agent already has; got ${spec}.`);
      if (!channel.chats.some((chat) => chat.chat_id === chatId && chat.thread_id === (topic ?? null))) channel.chats.push({ chat_id: chatId, thread_id: topic ?? null, title: null });
    }
    patch["channels"] = channels;
  }
  return patch;
}

function printAgent(agent: PersistentAgent, extra: { problems?: string[]; versions?: Array<{ version: number; published_at: string }>; metrics?: Record<string, unknown> }): void {
  console.log(`${fmt.bold(agent.name)} ${fmt.dim(agent.id)}  ${statusLabel(agent.status)}${agent.published_version ? fmt.dim(` v${agent.published_version}`) : ""}`);
  console.log(`  project   ${agent.project_id}`);
  console.log(`  profile   ${agent.profile_id ?? "(project default)"}`);
  console.log(`  bots      ${agent.channels.map((channel) => `${channel.bot_id}${channel.chats.length ? ` (${channel.chats.map((chat) => chat.chat_id + (chat.thread_id ? `:${chat.thread_id}` : "")).join(", ")})` : ""}`).join("; ") || fmt.dim("none")}`);
  console.log(`  tasks     ${agent.tasks.join(", ") || fmt.dim("none")}${agent.free_form ? fmt.dim("  + free-form") : ""}`);
  console.log(`  tools     ${agent.access.tools.join(", ")}  ${fmt.dim(`environment ${agent.access.environment}`)}`);
  console.log(`  groups    ${agent.manners.group_mode}`);
  console.log(`  budget    run ${agent.budget.per_run_usd ?? "-"} / day ${agent.budget.per_day_usd ?? "-"} / month ${agent.budget.per_month_usd ?? "-"} USD`);
  for (const schedule of agent.schedules) console.log(`  schedule  ${schedule.id}: ${schedule.template_id} at "${schedule.cron}"${schedule.time_zone ? ` ${schedule.time_zone}` : ""}${schedule.enabled ? "" : fmt.dim(" (off)")}`);
  if (agent.suspended_reason) console.log(`  ${fmt.red("suspended")} ${agent.suspended_reason}`);
  if (extra.versions?.length) console.log(`  versions  ${extra.versions.map((version) => `v${version.version}`).join(", ")}`);
  if (extra.metrics && Number(extra.metrics["runs"]) > 0) {
    const rate = extra.metrics["success_rate"] as number | null;
    console.log(`  runs      ${extra.metrics["runs"]}${rate !== null ? `, ${Math.round(rate * 100)}% succeeded` : ""}`);
  }
  for (const problem of extra.problems ?? []) console.log(`  ${fmt.yellow("!")} ${problem}`);
}

export async function runAgents(list: string[]): Promise<void> {
  const [sub, id, ...rest] = args(list);
  if (!sub || sub === "--help" || sub === "help") {
    console.log(AGENTS_USAGE);
    return;
  }
  const c = await client(process.cwd(), list);
  switch (sub) {
    case "list": {
      const { agents } = await call<{ agents: PersistentAgent[] }>(c, "GET", `/persistent-agents?project_id=${project(c)}`);
      if (!agents.length) {
        console.log(fmt.dim("No agents yet. Create one with konductor persistent create <id> --name <name>."));
        return;
      }
      console.log(table(agents.map((agent) => [agent.id, agent.name, statusLabel(agent.status), agent.channels.map((channel) => channel.bot_id).join(", ") || "-", agent.tasks.join(", ") || "-"]), ["ID", "NAME", "STATUS", "BOTS", "TASKS"]));
      return;
    }
    case "create": {
      if (!id) fail(AGENTS_USAGE);
      const patch = await agentPatch(list, null);
      const { agent } = await call<{ agent: PersistentAgent }>(c, "POST", "/persistent-agents", { id, project_id: decodeURIComponent(project(c)), name: patch["name"] ?? id, ...patch });
      printAgent(agent, {});
      console.log(fmt.dim("\nNext: give it a bot (konductor persistent bot <id>, or konductor bots telegram --agent <id>), then konductor persistent test <id>."));
      return;
    }
    case "show": {
      if (!id) fail(AGENTS_USAGE);
      const data = await call<{ agent: PersistentAgent; problems: string[]; versions: Array<{ version: number; published_at: string }>; metrics: Record<string, unknown> }>(c, "GET", `/persistent-agents/${encodeURIComponent(id)}`);
      printAgent(data.agent, data);
      return;
    }
    case "set": {
      if (!id) fail(AGENTS_USAGE);
      const { agent: current } = await call<{ agent: PersistentAgent }>(c, "GET", `/persistent-agents/${encodeURIComponent(id)}`);
      const patch = await agentPatch(list, current);
      if (!Object.keys(patch).length) fail("Nothing to change.", [AGENTS_USAGE]);
      const { agent } = await call<{ agent: PersistentAgent }>(c, "PATCH", `/persistent-agents/${encodeURIComponent(id)}`, patch);
      printAgent(agent, {});
      return;
    }
    case "schedule": {
      if (!id) fail(AGENTS_USAGE);
      const [action, name, template, cron] = rest;
      const { agent: current } = await call<{ agent: PersistentAgent }>(c, "GET", `/persistent-agents/${encodeURIComponent(id)}`);
      let schedules = current.schedules.filter((schedule) => schedule.id !== name);
      if (action === "add") {
        if (!name || !template || !cron) fail(AGENTS_USAGE);
        schedules = [...schedules, { id: name, template_id: template, cron, time_zone: option(list, "--tz"), inputs: inputPairs(options(list, "--input")), chat: null, enabled: true }];
      } else if (action !== "remove" || !name) {
        fail(AGENTS_USAGE);
      }
      const { agent } = await call<{ agent: PersistentAgent }>(c, "PATCH", `/persistent-agents/${encodeURIComponent(id)}`, { schedules });
      printAgent(agent, {});
      return;
    }
    case "bot": {
      if (!id) fail(AGENTS_USAGE);
      const result = await call<{ link: string; username: string; manager: string }>(c, "POST", `/persistent-agents/${encodeURIComponent(id)}/telegram-bot`, {
        manager_bot_id: option(list, "--manager"),
        username: option(list, "--username"),
      });
      console.log(`Open this on a phone or desktop with Telegram, and confirm:\n\n  ${fmt.bold(result.link)}\n`);
      console.log(fmt.dim(`@${result.manager} creates @${result.username} and hands its token to Konductor. No BotFather token to paste.`));
      return;
    }
    case "test":
    case "publish":
    case "pause":
    case "resume":
    case "suspend":
    case "retire":
    case "rollback": {
      if (!id) fail(AGENTS_USAGE);
      const body: Record<string, unknown> = {};
      if (sub === "rollback") body["version"] = Number(option(list, "--version"));
      if (sub === "suspend") body["reason"] = option(list, "--reason");
      const { agent } = await call<{ agent: PersistentAgent }>(c, "POST", `/persistent-agents/${encodeURIComponent(id)}/${sub}`, body);
      console.log(`${agent.name} is ${statusLabel(agent.status)}${agent.published_version ? fmt.dim(` (v${agent.published_version})`) : ""}.`);
      return;
    }
    case "runs": {
      if (!id) fail(AGENTS_USAGE);
      const { runs } = await call<{ runs: TaskRun[] }>(c, "GET", `/persistent-agents/${encodeURIComponent(id)}/runs`);
      printRuns(runs);
      return;
    }
    case "delete": {
      if (!id) fail(AGENTS_USAGE);
      await call(c, "DELETE", `/persistent-agents/${encodeURIComponent(id)}`);
      console.log(`Deleted ${id}.`);
      return;
    }
    default:
      fail(`Unknown agents command: ${sub}`, [AGENTS_USAGE]);
  }
}

// ---- bots --------------------------------------------------------------------------------

const BOTS_USAGE = [
  "Usage:",
  "  konductor bots list",
  "  konductor bots telegram [--manager] [--agent <id>] [--default-agent <id>] [--token-file <path>]",
  "      token from --token-file, KONDUCTOR_TELEGRAM_TOKEN, stdin, or a prompt",
  "  konductor bots slack [--default-agent <id>] --bot-token-file <path> --app-token-file <path>",
  "      or KONDUCTOR_SLACK_BOT_TOKEN and KONDUCTOR_SLACK_APP_TOKEN",
  "  konductor bots slack-manifest [--name <app name>]   print the manifest to create the Slack app from",
  "  konductor bots link [--user <email|id>] [--label <name>]   link a Telegram or Slack account",
  "      --user is needed when sign-in is on: whose Konductor account the chat account becomes",
  "  konductor bots links                               linked chat accounts",
  "  konductor bots set <bot-id> [--default-agent <id>] [--agent <id>]",
  "  konductor bots disable|enable|remove <bot-id>",
].join("\n");

export async function runBots(list: string[]): Promise<void> {
  const [sub, id] = args(list);
  if (!sub || sub === "--help" || sub === "help") {
    console.log(BOTS_USAGE);
    return;
  }
  const c = await client(process.cwd(), list);
  switch (sub) {
    case "list": {
      const { bots } = await call<{ bots: Array<ChatBot & { listening: boolean }> }>(c, "GET", "/chat-bots");
      if (!bots.length) {
        console.log(fmt.dim("No bots. Add one with konductor bots telegram, or konductor bots slack."));
        return;
      }
      console.log(table(bots.map((bot) => [
        bot.id, bot.kind, bot.role, bot.username ? (bot.kind === "telegram" ? `@${bot.username}` : bot.username) : "-",
        bot.agent_id ?? bot.default_agent_id ?? "-", bot.delivery, bot.listening ? fmt.green("listening") : statusLabel(bot.status),
      ]), ["ID", "KIND", "ROLE", "ACCOUNT", "AGENT", "DELIVERY", "STATE"]));
      for (const bot of bots.filter((item) => item.error)) console.log(`${fmt.red("!")} ${bot.id}: ${bot.error}`);
      return;
    }
    case "telegram": {
      const token = await secretFrom(option(list, "--token-file"), "KONDUCTOR_TELEGRAM_TOKEN", "Telegram bot token from @BotFather");
      const { bot, notes } = await call<{ bot: ChatBot; notes: string[] }>(c, "POST", "/chat-bots/telegram", {
        token,
        role: list.includes("--manager") ? "manager" : "agent",
        agent_id: option(list, "--agent"),
        default_agent_id: option(list, "--default-agent"),
      });
      console.log(`Connected @${bot.username} as ${bot.id} (${bot.role}, ${bot.delivery}).`);
      for (const note of notes) console.log(`${fmt.yellow("!")} ${note}`);
      if (bot.role === "manager") console.log(fmt.dim("Create an agent's own bot with konductor persistent bot <agent-id>."));
      return;
    }
    case "slack": {
      const botToken = await secretFrom(option(list, "--bot-token-file"), "KONDUCTOR_SLACK_BOT_TOKEN", "Slack bot token (xoxb-)");
      const appToken = await secretFrom(option(list, "--app-token-file"), "KONDUCTOR_SLACK_APP_TOKEN", "Slack app-level token (xapp-)");
      const { bot } = await call<{ bot: ChatBot }>(c, "POST", "/chat-bots/slack", { bot_token: botToken, app_token: appToken, default_agent_id: option(list, "--default-agent") });
      console.log(`Connected Slack workspace ${bot.display_name ?? bot.external_id} as ${bot.id}.`);
      return;
    }
    case "slack-manifest": {
      const manifest = await call(c, "GET", `/chat-bots/slack/manifest?name=${encodeURIComponent(option(list, "--name") ?? "Konductor")}`);
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }
    case "link": {
      const result = await call<{ token: string; expires_at: string; links: Array<{ bot_id: string; kind: string; url: string | null; instructions: string }> }>(c, "POST", "/chat-links", { label: option(list, "--label"), user: option(list, "--user") });
      if (!result.links.length) fail("No bots are connected yet.", ["Add one with konductor bots telegram or konductor bots slack."]);
      console.log(`One-time link, valid until ${new Date(result.expires_at).toLocaleTimeString()}:\n`);
      for (const link of result.links) console.log(`  ${link.bot_id}: ${link.instructions}`);
      console.log(`\nAlready chatting with the bot? Paste this code into the chat instead:\n\n  ${fmt.bold(result.token)}`);
      console.log(fmt.dim("\nCheck who used it with konductor bots links."));
      return;
    }
    case "links": {
      const { links } = await call<{ links: Array<{ channel: string; external_user_id: string; external_username: string | null; label: string; linked_at: string }> }>(c, "GET", "/chat-links");
      if (!links.length) {
        console.log(fmt.dim("No linked chat accounts."));
        return;
      }
      console.log(table(links.map((link) => [link.channel, link.external_username ? `@${link.external_username}` : link.external_user_id, link.label, relativeTime(link.linked_at)]), ["CHANNEL", "ACCOUNT", "MEMBER", "LINKED"]));
      return;
    }
    case "set":
    case "disable":
    case "enable": {
      if (!id) fail(BOTS_USAGE);
      const body: Record<string, unknown> = sub === "set"
        ? { ...(option(list, "--default-agent") !== null ? { default_agent_id: option(list, "--default-agent") } : {}), ...(option(list, "--agent") !== null ? { agent_id: option(list, "--agent") } : {}) }
        : { status: sub === "disable" ? "disabled" : "active" };
      const { bot } = await call<{ bot: ChatBot }>(c, "PATCH", `/chat-bots/${encodeURIComponent(id)}`, body);
      console.log(`${bot.id}: ${statusLabel(bot.status)}${bot.default_agent_id ? `, default agent ${bot.default_agent_id}` : ""}.`);
      return;
    }
    case "remove": {
      if (!id) fail(BOTS_USAGE);
      await call(c, "DELETE", `/chat-bots/${encodeURIComponent(id)}`);
      console.log(`Removed ${id} and its token.`);
      return;
    }
    default:
      fail(`Unknown bots command: ${sub}`, [BOTS_USAGE]);
  }
}

// ---- tasks ---------------------------------------------------------------------------------

const TASKS_USAGE = [
  "Usage:",
  "  konductor tasks list                          templates in konductor/tasks/ and their problems",
  "  konductor tasks starters                      starter templates you can install",
  "  konductor tasks init <starter>                copy a starter (and its skills) into this repo",
  "  konductor tasks run <id> [name=value ...] [--agent <id>] [--mode shadow|gated|autonomous] [--wait]",
  "  konductor tasks runs [--limit n]",
  "  konductor tasks show <run-id>",
  "  konductor tasks stop <run-id>",
  "  konductor tasks eval <id> [--wait]            replay the template's evals in shadow mode",
].join("\n");

function printRuns(runs: TaskRun[]): void {
  if (!runs.length) {
    console.log(fmt.dim("No task runs."));
    return;
  }
  console.log(table(runs.map((run) => [
    run.id, `${run.template_id}@${run.template_version}`, statusLabel(run.status), run.mode, run.trigger.kind,
    run.cost_usd !== null ? `$${run.cost_usd.toFixed(2)}` : "-", relativeTime(run.created_at),
  ]), ["RUN", "TEMPLATE", "STATUS", "MODE", "TRIGGER", "COST", "STARTED"]));
}

async function waitFor(c: Client, runId: string): Promise<void> {
  let last = "";
  while (true) {
    const { run, report } = await call<{ run: TaskRun; report: string }>(c, "GET", `/task-runs/${encodeURIComponent(runId)}`);
    if (run.status !== last) {
      console.log(fmt.dim(`… ${run.status}`));
      last = run.status;
    }
    if (["succeeded", "failed", "stopped", "collecting_inputs"].includes(run.status)) {
      console.log(`\n${report}`);
      return;
    }
    await Bun.sleep(3000);
  }
}

export async function runTasks(list: string[]): Promise<void> {
  const positional = args(list);
  const [sub, id, ...rest] = positional;
  if (!sub || sub === "--help" || sub === "help") {
    console.log(TASKS_USAGE);
    return;
  }
  const c = await client(process.cwd(), list);
  switch (sub) {
    case "list": {
      const { templates } = await call<{ templates: Array<{ path: string; error: string | null; problems: string[]; template: { id: string; version: string; title?: string; triggers: Array<{ raw: string }>; mode: string } | null }> }>(c, "GET", `/projects/${project(c)}/task-templates`);
      if (!templates.length) {
        console.log(fmt.dim("No task templates. Install a starter: konductor tasks starters."));
        return;
      }
      for (const item of templates) {
        if (!item.template) {
          console.log(`${fmt.red("✗")} ${item.path}\n    ${item.error}`);
          continue;
        }
        console.log(`${item.problems.length ? fmt.yellow("!") : fmt.green("✓")} ${fmt.bold(item.template.id)} v${item.template.version}  ${item.template.title ?? ""}  ${fmt.dim(`${item.template.mode}; ${item.template.triggers.map((trigger) => trigger.raw).join(", ")}`)}`);
        for (const problem of item.problems) console.log(`    ${problem}`);
      }
      return;
    }
    case "starters": {
      const { starters } = await call<{ starters: Array<{ id: string; title: string; description: string }> }>(c, "GET", "/task-starters");
      console.log(table(starters.map((starter) => [starter.id, starter.title, starter.description]), ["ID", "TITLE", "WHAT IT DOES"]));
      return;
    }
    case "init": {
      if (!id) fail(TASKS_USAGE);
      const result = await call<{ template: string; skills: string[] }>(c, "POST", `/projects/${project(c)}/task-templates/install`, { starter: id });
      console.log(`Wrote ${result.template}${result.skills.length ? ` and ${result.skills.join(", ")}` : ""}. Set its owner, then add evals.`);
      return;
    }
    case "run": {
      if (!id) fail(TASKS_USAGE);
      const { run } = await call<{ run: TaskRun }>(c, "POST", `/projects/${project(c)}/task-runs`, {
        template_id: id,
        inputs: inputPairs(rest),
        agent_id: option(list, "--agent"),
        mode: option(list, "--mode"),
      });
      console.log(`Started ${run.id} (${run.template_id} v${run.template_version}, ${run.mode})${run.session_id ? `, session ${run.session_id}` : ""}.`);
      if (list.includes("--wait")) await waitFor(c, run.id);
      return;
    }
    case "runs": {
      const { runs } = await call<{ runs: TaskRun[] }>(c, "GET", `/projects/${project(c)}/task-runs?limit=${Number(option(list, "--limit") ?? 30) || 30}`);
      printRuns(runs);
      return;
    }
    case "show": {
      if (!id) fail(TASKS_USAGE);
      const { report } = await call<{ report: string }>(c, "GET", `/task-runs/${encodeURIComponent(id)}`);
      console.log(report);
      return;
    }
    case "stop": {
      if (!id) fail(TASKS_USAGE);
      const { run } = await call<{ run: TaskRun }>(c, "POST", `/task-runs/${encodeURIComponent(id)}/stop`, {});
      console.log(`${run.id} is ${statusLabel(run.status)}.`);
      return;
    }
    case "eval": {
      if (!id) fail(TASKS_USAGE);
      const started = await call<{ cases: string[]; version: string }>(c, "POST", `/projects/${project(c)}/task-templates/${encodeURIComponent(id)}/evals`, {});
      console.log(`Replaying ${started.cases.length} eval${started.cases.length === 1 ? "" : "s"} of ${id} v${started.version} in shadow mode, one at a time.`);
      if (!list.includes("--wait")) {
        console.log(fmt.dim(`Check results with konductor tasks eval ${id} --wait.`));
        return;
      }
      while (true) {
        const { results, pass_rate } = await call<{ results: Array<{ case: string; status: string; version: string }>; pass_rate: number | null }>(c, "GET", `/projects/${project(c)}/task-templates/${encodeURIComponent(id)}/evals`);
        const current = results.filter((result) => result.version === started.version && started.cases.includes(result.case));
        const done = current.filter((result) => ["succeeded", "failed", "stopped", "collecting_inputs"].includes(result.status));
        if (done.length >= started.cases.length) {
          console.log(table(current.map((result) => [result.case, statusLabel(result.status)]), ["CASE", "RESULT"]));
          if (pass_rate !== null) console.log(`\nPass rate: ${Math.round(pass_rate * 100)}%`);
          return;
        }
        await Bun.sleep(5000);
      }
    }
    default:
      fail(`Unknown tasks command: ${sub}`, [TASKS_USAGE]);
  }
}
