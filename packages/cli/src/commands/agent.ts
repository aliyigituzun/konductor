import { readFile } from "node:fs/promises";
import { attachCommand } from "@konductor/agents";
import { readConfig } from "@konductor/store";
import { fmt, header, table } from "../ui/format.js";
import { ensureHostRunning, formatHostRequestError, hostFetch, parseFlag } from "./host-client.js";
import { exitWithError } from "./errors.js";

type AgentRow = {
  slug: string;
  run_id: string;
  adapter_id: string;
  adapter_title: string;
  provider: string | null;
  model: string | null;
  session_id?: string;
  transport?: string;
  session_name: string | null;
  window_id: string | null;
  pane_id: string | null;
  attach_command: string;
  agent_status: string;
  reason: string;
  cwd: string | null;
  worktree_path: string | null;
  branch: string | null;
  feature_item_title: string | null;
  started_at: string | null;
};

function usage(): never {
  console.error("Usage:");
  console.error("  konductor agent start [--profile <id>] [--slug <name>] [--model <id>] [--provider <id>]");
  console.error("                        (--task <text> | --task-file <path>)");
  console.error("                        [--packs <a,b>] [--feature <id>] [--worktree] [--repo <id>]");
  console.error("                        [--orchestrate [--max-subagents <n>] [--subagent-model <id>]]");
  console.error("                        [--effort <level>] [--max-budget <usd>] [--max-turns <n>]");
  console.error("  konductor agent list");
  console.error("  konductor agent send <slug> <message>");
  console.error("  konductor agent read <slug> [--scrollback] [--lines <n>]");
  console.error("  konductor agent status <slug>");
  console.error("  konductor agent explain <slug>");
  console.error("  konductor agent stop <slug>");
  console.error("  konductor agent attach [<slug>]");
  process.exit(1);
}

async function currentProjectId(cwd: string): Promise<string> {
  const config = await readConfig(cwd);
  if (!config) {
    console.error(
      `${fmt.red("✗")} No konductor.config.json found. Run ${fmt.bold("konductor init")} first.`,
    );
    process.exit(1);
  }
  return config.project_id;
}

type HostError = { error?: string; code?: string; hint?: string; details?: string[] };

async function hostJson<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  const body = text.trim() ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    exitWithError(`${action}: `, body, res.status, "The host refused the request");
  }
  return body as T;
}

function statusColor(status: string): string {
  switch (status) {
    case "working":
      return fmt.cyan(status);
    case "idle":
      return fmt.green(status);
    case "blocked":
      return fmt.yellow(status);
    case "dead":
      return fmt.red(status);
    default:
      return fmt.dim(status);
  }
}

async function start(cwd: string, args: string[]): Promise<void> {
  const taskText = parseFlag(args, "--task", "-t");
  const taskFile = parseFlag(args, "--task-file");

  if (!taskText && !taskFile) {
    console.error(`${fmt.red("✗")} Provide the task with --task or --task-file.`);
    usage();
  }
  // A brief long enough to be worth writing down belongs in a file; --task is for
  // one-liners.
  const prompt = taskFile ? await readFile(taskFile, "utf-8") : taskText!;

  const projectId = await currentProjectId(cwd);
  try {
    await ensureHostRunning(cwd);
  } catch (error) {
    console.error(`${fmt.red("✗")} Could not start Konductor host.`);
    console.error(`  ${fmt.dim(formatHostRequestError(error))}`);
    process.exit(1);
  }
  const packs = parseFlag(args, "--packs");
  const maxSubagents = parseFlag(args, "--max-subagents");
  const effort = parseFlag(args, "--effort");
  const maxBudget = parseFlag(args, "--max-budget");
  const maxTurns = parseFlag(args, "--max-turns");
  const body = {
    profile_id: parseFlag(args, "--profile"),
    prompt,
    prompt_packs: packs ? packs.split(",").map((p) => p.trim()).filter(Boolean) : undefined,
    feature_item_id: parseFlag(args, "--feature") ?? null,
    slug: parseFlag(args, "--slug"),
    provider: parseFlag(args, "--provider"),
    model: parseFlag(args, "--model"),
    worktree: args.includes("--worktree") ? true : undefined,
    // Another project repository to work in (`konductor repos list`).
    repository_id: parseFlag(args, "--repo") ?? null,
    // Run overrides of the profile's effort and limits; the host validates them.
    ...(effort !== undefined ? { effort } : {}),
    ...(maxBudget !== undefined ? { max_budget_usd: Number(maxBudget) } : {}),
    ...(maxTurns !== undefined ? { max_turns: Number(maxTurns) } : {}),
    ...(args.includes("--orchestrate")
      ? {
        mode: "orchestrator" as const,
        max_subagents: maxSubagents !== undefined ? Number(maxSubagents) : undefined,
        subagent_model: parseFlag(args, "--subagent-model"),
      }
      : {}),
    source: "cli" as const,
  };

  const res = await hostFetch(cwd, `/projects/${encodeURIComponent(projectId)}/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const run = await hostJson<{
    id: string;
    session_id?: string | null;
    transport?: string;
    slug: string;
    adapter_id: string;
    provider: string | null;
    model: string | null;
    pane_id: string | null;
    window_id: string | null;
    session_name: string | null;
    working_directory?: string;
    branch: string | null;
  }>(res, "Could not start agent");

  console.log(`${fmt.green("✓")} Agent ${fmt.bold(run.slug)} started`);
  if (run.session_id) console.log(`  ${fmt.dim("session:")}  ${run.session_id}`);
  console.log(`  ${fmt.dim("run id:")}   ${run.id}`);
  if (run.transport) console.log(`  ${fmt.dim("transport:")} ${run.transport}`);
  console.log(`  ${fmt.dim("harness:")}  ${run.adapter_id} · ${run.provider ?? "default"} · ${run.model ?? "default model"}`);
  if (run.pane_id) console.log(`  ${fmt.dim("tmux:")}     ${run.session_name} window ${run.window_id} pane ${run.pane_id}`);
  if (run.working_directory) console.log(`  ${fmt.dim("cwd:")}      ${run.working_directory}`);
  if (run.branch) console.log(`  ${fmt.dim("branch:")}   ${run.branch}`);
  console.log();
  console.log(`  ${fmt.dim("watch:")}     konductor agent read ${run.slug}`);
  console.log(`  ${fmt.dim("take over:")} ${run.transport && run.transport !== "tmux" && run.session_id ? `konductor session attach ${run.session_id}` : `konductor agent attach ${run.slug}`}`);
  if (run.session_name && run.window_id) {
    console.log(`  ${fmt.dim("or:")}        ${attachCommand(run.session_name, run.window_id)}`);
  }
  console.log();
}

async function list(cwd: string): Promise<void> {
  const res = await hostFetch(cwd, "/agents");
  const { agents } = await hostJson<{ agents: AgentRow[] }>(res, "Could not list agents");

  console.log(header("konductor agents"));
  if (agents.length === 0) {
    console.log(`${fmt.dim("No live agents.")}\n`);
    return;
  }
  console.log(
    table(
      agents.map((agent) => [
        fmt.bold(agent.slug),
        agent.adapter_id,
        agent.model ? `${agent.provider ?? ""}/${agent.model}`.replace(/^\//, "") : fmt.dim(agent.provider ?? "default"),
        statusColor(agent.agent_status),
        agent.window_id ? `${agent.window_id} ${fmt.dim(agent.pane_id ?? "")}` : fmt.dim(agent.transport ?? "-"),
        agent.branch ?? "-",
        agent.feature_item_title ?? fmt.dim("direct task"),
      ]),
      ["agent", "adapter", "model", "status", "pane", "branch", "task"],
    ),
  );
  console.log();
  console.log(`${fmt.dim("Attach to one:")} konductor agent attach <agent>`);
  for (const agent of agents) {
    console.log(`  ${fmt.dim(agent.slug + ":")} ${agent.attach_command}`);
  }
  console.log();
}

async function send(cwd: string, args: string[]): Promise<void> {
  const [slug, ...rest] = args;
  const message = rest.join(" ").trim();
  if (!slug || !message) usage();

  const res = await hostFetch(cwd, `/agents/${encodeURIComponent(slug)}/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: message }),
  });
  await hostJson(res, `Could not send to "${slug}"`);
  console.log(`${fmt.green("✓")} Sent to ${fmt.bold(slug)}\n`);
}

async function read(cwd: string, args: string[]): Promise<void> {
  const [slug] = args;
  if (!slug) usage();
  const params = new URLSearchParams();
  if (args.includes("--scrollback")) params.set("source", "scrollback");
  const lines = parseFlag(args, "--lines", "-n");
  if (lines) params.set("lines", lines);
  if (args.includes("--ansi")) params.set("ansi", "1");

  const res = await hostFetch(
    cwd,
    `/agents/${encodeURIComponent(slug)}/read?${params.toString()}`,
  );
  const { text } = await hostJson<{ text: string }>(res, `Could not read "${slug}"`);
  console.log(text);
}

async function status(cwd: string, args: string[], verbose: boolean): Promise<void> {
  const [slug] = args;
  if (!slug) usage();

  if (!verbose) {
    const res = await hostFetch(cwd, `/agents/${encodeURIComponent(slug)}`);
    const agent = await hostJson<AgentRow>(res, `Could not read "${slug}"`);
    console.log(statusColor(agent.agent_status));
    return;
  }

  const res = await hostFetch(cwd, `/agents/${encodeURIComponent(slug)}/explain`);
  const detail = await hostJson<{
    status: string;
    reason: string;
    matched_pattern: string | null;
    pane_id: string | null;
    attach_command: string;
    adapter_id: string;
    screen_tail: string;
  }>(res, `Could not explain "${slug}"`);

  console.log(header(`agent ${slug}`));
  console.log(`  ${fmt.dim("status:")}  ${statusColor(detail.status)}`);
  console.log(`  ${fmt.dim("why:")}     ${detail.reason}`);
  console.log(`  ${fmt.dim("pattern:")} ${detail.matched_pattern ?? fmt.dim("none")}`);
  console.log(`  ${fmt.dim("adapter:")} ${detail.adapter_id}`);
  console.log(`  ${fmt.dim("pane:")}    ${detail.pane_id ?? "-"}`);
  console.log(`  ${fmt.dim("attach:")}  ${detail.attach_command}`);
  console.log(`\n${fmt.dim("screen tail:")}`);
  console.log(detail.screen_tail);
  console.log();
}

async function stop(cwd: string, args: string[]): Promise<void> {
  const [slug] = args;
  if (!slug) usage();
  const res = await hostFetch(cwd, `/agents/${encodeURIComponent(slug)}/stop`, { method: "POST" });
  await hostJson(res, `Could not stop "${slug}"`);
  console.log(`${fmt.green("✓")} Stopped ${fmt.bold(slug)}\n`);
}

/**
 * Hand the terminal to the operator.
 *
 * Attaches to the project's session and lands on the agent's window — the same
 * command the dashboard shows for copy-pasting. Konductor stays out of the way:
 * tmux inherits the terminal and this process just waits for it to detach.
 */
async function attach(cwd: string, args: string[]): Promise<void> {
  const [slug] = args;
  const config = await readConfig(cwd);
  const session = config?.host?.tmux_session ?? "konductor";

  let argv = ["tmux", "attach-session", "-t", `=${session}`];
  let target = session;
  if (slug) {
    const res = await hostFetch(cwd, `/agents/${encodeURIComponent(slug)}`);
    const agent = await hostJson<AgentRow>(res, `Could not find "${slug}"`);
    if (!agent.window_id || !agent.session_name) {
      // A structured session has no pane until it is taken over.
      const { runSession } = await import("./session.js");
      return runSession(["attach", agent.session_id ?? slug]);
    }
    argv = ["tmux", "attach-session", "-t", `=${agent.session_name}`, ";", "select-window", "-t", agent.window_id];
    target = `${agent.session_name} window ${agent.window_id} (${slug})`;
  }

  console.log(`${fmt.dim("attaching to")} ${target} ${fmt.dim("— detach with Ctrl-b d")}\n`);
  const proc = Bun.spawn(argv, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(await proc.exited);
}

export async function runAgent(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const [sub, ...rest] = args;

  try {
    switch (sub) {
      case "start":
        return await start(cwd, rest);
      case "list":
      case "ls":
        return await list(cwd);
      case "send":
        return await send(cwd, rest);
      case "read":
        return await read(cwd, rest);
      case "status":
        return await status(cwd, rest, false);
      case "explain":
        return await status(cwd, rest, true);
      case "stop":
        return await stop(cwd, rest);
      case "attach":
        return await attach(cwd, rest);
      default:
        return usage();
    }
  } catch (error) {
    console.error(formatHostRequestError(error));
    process.exit(1);
  }
}
