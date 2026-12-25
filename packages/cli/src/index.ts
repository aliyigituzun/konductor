#!/usr/bin/env bun
import { runInit } from "./commands/init.js";
import { runSetup } from "./commands/setup.js";
import { runConnect } from "./commands/connect.js";
import { runRemote } from "./commands/remote.js";
import { runProjects } from "./commands/projects.js";
import { runStatus } from "./commands/status.js";
import { runIssues } from "./commands/issues.js";
import { runStats } from "./commands/stats.js";
import { runSync } from "./commands/sync.js";
import { runDashboard } from "./commands/dashboard.js";
import { runMcpConfig, runMcpServe } from "./commands/mcp.js";
import { runStart, runStop } from "./commands/start.js";
import { runDoctor } from "./commands/doctor.js";
import { runTelemetry } from "./commands/telemetry.js";
import { runDelete } from "./commands/delete.js";
import { runHost } from "./commands/host.js";
import { runRun } from "./commands/run.js";
import { runAgent } from "./commands/agent.js";
import { runEnv, runMemory, runSession } from "./commands/session.js";
import { runAdapters } from "./commands/adapters.js";
import { runTokens } from "./commands/tokens.js";
import { runPorts } from "./commands/ports.js";
import { runPreview } from "./commands/preview.js";
import { runApprovals } from "./commands/approvals.js";
import { runAgents, runBots, runTasks } from "./commands/agents.js";
import { runGitHub } from "./commands/github.js";
import { runModules } from "./commands/modules.js";
import { runRepos } from "./commands/repos.js";
import { fmt } from "./ui/format.js";

const args = process.argv.slice(2);
const [command, ...rest] = args;

const USAGE = `
${fmt.bold("konductor")} — local-first project oversight for agent-assisted repos

${fmt.bold("Usage:")}
  konductor <command> [options]

${fmt.bold("Commands:")}
  setup             One-time machine bootstrap (generates the /root key)
  setup --server    Set this machine up as a team server
  connect <url>     Sign in to a team server and save it as a remote
  remote list       Show saved remotes (use <name>, remove <name>)
  init              Initialize this repo for Konductor
  delete            Remove a project from Konductor
  projects          List all registered projects (flags moved/missing ones)
  status            Show current project status
  issues            Show blockers, decisions, and dependencies
  stats             Show token and telemetry stats
  sync              Write history snapshot
  start             Start the host and the dashboard, then open it
  start --headless  Start only the host (no dashboard process, no browser)
  start --status    Show host, dashboard, and MCP endpoint state
  stop              Stop the dashboard and the host
  host start|stop|status  Deprecated aliases of start --headless / stop / start --status
  agent start       Launch a coding agent on a task
  agent list        Show the live agent fleet
  agent send        Send a follow-up message to a live agent
  agent read        Print an agent's screen
  agent status      Show one agent's status
  agent explain     Explain how that status was decided
  agent stop        Stop a live agent
  agent attach      Attach your terminal to an agent's pane
  session list      Sessions in this project (show, tail, send, resume, fork,
                    attach, handback, stop, archive; --remote <name>)
  memory list       Project memory (search, add, pin, archive, consolidate)
  env list          Environments in this project (providers)
  adapters list     Show supported agents and whether they are installed
  adapters show     Show one adapter's invocation details
  adapters setup    Prepare isolated MCP config for an agent harness
  approvals list    Agent requests waiting for a person (show, approve, deny;
                    --remote <name>)
  persistent list   Persistent agents in chat (create, show, set, schedule, bot,
                    test, publish, pause, resume, suspend, retire, rollback, runs)
  bots list         Telegram bots and Slack apps agents speak through (telegram,
                    slack, slack-manifest, link, links, set, disable, remove)
  tasks list        Task templates in konductor/tasks (starters, init, run, runs,
                    show, stop, eval)
  github status     GitHub App, connected repos, webhook deliveries (resync,
                    link <owner/name>, unlink, app)
  tokens list       List internal and external access identities
  tokens create     Create a project-scoped external MCP token
  tokens revoke     Revoke an access token
  tokens sync       Reconcile one internal token per agent profile
  tokens audit      Inspect token and MCP authorization events
  preview start     Run a branch's dev server for customer review
  preview list      Show preview instances for this project
  preview stop      Stop a preview instance
  modules list      Optional areas in this project (enable, disable, usage)
  repos list        Repositories this project spans (add, remove)
  ports list        Show the preview port range and reserved ports
  ports reserve     Mark a port or range as taken on this machine
  ports release     Remove a port reservation
  ports range       Set the pool previews draw from
  run list          List recorded runs for this project
  run show          Show one run summary
  run logs          Show stored terminal output for a run
  telemetry start   Start background OTEL receiver
  telemetry stop    Stop background OTEL receiver
  telemetry status  Show receiver status
  dashboard         Deprecated alias of start --dev
  mcp serve         Start the MCP server (stdio; local project, or --host/--remote)
  mcp config        Print MCP config blocks per adapter for a host's /mcp endpoint
  doctor            Check your Konductor setup

${fmt.bold("Options:")}
  --empty        (init only) Skip inference, write minimal config
  --allow-everything / --no-allow-everything
                 (init only) Answer the agent approvals question up front
  --project <id> (delete only) Delete a project by ID from anywhere
  --keep-local   (delete only) Remove from registry only, keep local files
  --force, -f    (delete only) Skip confirmation prompt
  --dry-run      (delete only) Preview what would be deleted without acting
  --foreground   (start) Stay attached; Ctrl-C stops what this invocation started
  --dev          (start) Run the Vite dev server instead of the built dashboard
  --port, --bind (start) Host port and bind address (non-loopback needs auth enabled)
  --open, --no-open (start) Force or suppress opening the browser
  --host <url>   (mcp serve, mcp config) Use a Konductor host over HTTP
  --remote <name> (mcp serve, mcp config) Use a saved remote
  --project <id> (mcp serve, mcp config) Project on the host (optional for single-project tokens)
  --adapter <id> (mcp config) Print one block: claude_code, codex, gemini, opencode, stdio
  --author <name> (mcp serve, mcp config) Name a tokenless local session writes as
                 (local-only home only; also KONDUCTOR_AUTHOR)
  --task, -t     (agent start) One-line task text
  --task-file    (agent start) File holding a longer brief
  --profile      (agent start) Agent profile to launch (harness + provider + model)
  --model        (agent start) Override the profile's model for this run
  --provider     (agent start) Override the profile's provider (multi-provider harnesses only)
  --slug         (agent start) Name to address this agent by
  --worktree     (agent start) Give the agent its own git worktree
  --scrollback   (agent read) Read history instead of the visible screen
  --token-file   (mcp serve, connect) Read an access token from a protected file
  --public-url, --bind, --admin-email, --admin-name, --admin-password-file,
  --default-environment, --e2b-key-file, --daytona-key-file, --modal-token-file,
  --anthropic-key-file, --tls, --service systemd|launchd|none,
  --github-owner <org>, --no-github, --yes
                 (setup --server) Answer every prompt from flags
  --name, --token (connect) Remote name; paste a token instead of signing in
  --help         Show this help message

${fmt.bold("Examples:")}
  konductor init
  konductor start
  konductor agent start --slug login --task "Fix the failing auth tests"
  konductor agent list
  konductor agent send login "also update the docs"
  konductor agent attach login
  KONDUCTOR_ACCESS_TOKEN_FILE=/private/token konductor mcp serve
  konductor mcp serve --author "Ada"   # local-only home: no token needed
  konductor status
  konductor doctor
`;

async function main() {
  if (!command || command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case "setup":
      await runSetup(rest);
      break;
    case "connect":
      await runConnect(rest);
      break;
    case "remote":
    case "remotes":
      await runRemote(rest);
      break;
    case "init":
      await runInit(rest);
      break;
    case "delete":
      await runDelete(rest);
      break;
    case "projects":
    case "list":
      await runProjects(rest);
      break;
    case "status":
      await runStatus(rest);
      break;
    case "issues":
      await runIssues(rest);
      break;
    case "stats":
      await runStats(rest);
      break;
    case "sync":
      await runSync(rest);
      break;
    case "host":
      await runHost(rest);
      break;
    case "run":
      await runRun(rest);
      break;
    case "agent":
    case "agents":
      await runAgent(rest);
      break;
    case "session":
    case "sessions":
      await runSession(rest);
      break;
    case "memory":
      await runMemory(rest);
      break;
    case "env":
    case "envs":
    case "environments":
      await runEnv(rest);
      break;
    case "adapters":
      await runAdapters(rest);
      break;
    case "token":
    case "tokens":
      await runTokens(rest);
      break;
    case "approval":
    case "approvals":
      await runApprovals(rest);
      break;
    case "persistent":
      await runAgents(rest);
      break;
    case "bots":
      await runBots(rest);
      break;
    case "tasks":
      await runTasks(rest);
      break;
    case "github":
      await runGitHub(rest);
      break;
    case "preview":
    case "previews":
      await runPreview(rest);
      break;
    case "ports":
      await runPorts(rest);
      break;
    case "repo":
    case "repos":
      await runRepos(rest);
      break;
    case "module":
    case "modules":
      await runModules(rest);
      break;
    case "start":
      await runStart(rest);
      break;
    case "stop":
      await runStop(rest);
      break;
    case "dashboard":
      await runDashboard(rest);
      break;
    case "mcp":
      if (rest[0] === "serve") {
        await runMcpServe(rest.slice(1));
      } else if (rest[0] === "config") {
        await runMcpConfig(rest.slice(1));
      } else {
        console.error(`Unknown mcp subcommand: ${rest[0]}`);
        console.error("Usage: konductor mcp serve [--host <url> | --remote <name>] [--project <id>] [--author <name>] | konductor mcp config");
        process.exit(1);
      }
      break;
    case "doctor":
      await runDoctor(rest);
      break;
    case "telemetry":
      await runTelemetry(rest);
      break;
    default:
      console.error(`${fmt.red("✗")} Unknown command: ${command}`);
      console.log(USAGE);
      process.exit(1);
  }
}

main().catch((e) => {
  console.error(`${fmt.red("✗")} Fatal error:`, e);
  process.exit(1);
});
