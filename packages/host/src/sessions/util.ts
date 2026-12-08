import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentStatus, PromptPack, RunSummary, SessionStatus } from "@konductor/schema";
import { getProject, listProjectRuns, upsertProject } from "@konductor/store";

export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A copy-pasteable rendering of the argv actually launched. */
export function commandSummary(argv: string[]): string {
  return argv.map(shellQuote).join(" ");
}

function redactEnvValue(key: string, value: string): string {
  if (/(token|secret|password|key)/i.test(key)) return "***";
  return value;
}

export function sanitizeEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    out[key] = redactEnvValue(key, value);
  }
  return out;
}

export function excerpt(text: string, limit = 140): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

export function agentLabelFromRun(run: RunSummary): string {
  return run.profile_title || run.adapter_id;
}

/** AgentStatus as the session reports it. */
export function sessionStatusFor(status: AgentStatus): SessionStatus {
  return status === "dead" ? "failed" : status;
}

export const LIVE_SESSION_STATUSES: SessionStatus[] = ["starting", "working", "idle", "blocked"];

export function startupLog(
  run: RunSummary,
  prompt: string,
  packs: PromptPack[],
  mcpStatus: string,
  environment: string,
): string {
  const lines = [
    `[konductor host] Launch request accepted at ${run.started_at}`,
    `[konductor host] Run ID: ${run.id}`,
    `[konductor host] Session: ${run.session_id}`,
    `[konductor host] Project: ${run.project_id}`,
    `[konductor host] Profile: ${run.profile_id} (${run.profile_title})`,
    `[konductor host] Harness: ${run.adapter_id} · ${run.provider ?? "default provider"} · ${run.model ?? "default model"}`,
    `[konductor host] Transport: ${run.transport}`,
    `[konductor host] Environment: ${environment}`,
    `[konductor host] Orchestration: ${
      run.orchestration
        ? `≤${run.orchestration.max_subagents} subagents · ${run.orchestration.subagent_model ?? "default model"}`
        : "single agent"
    }`,
    `[konductor host] Source: ${run.source}`,
    `[konductor host] Working directory: ${run.working_directory ?? run.repo_path}`,
    `[konductor host] To-dos: ${run.todo_ids.length > 0 ? run.todo_ids.join(", ") : "(none)"}`,
    `[konductor host] Features: ${run.feature_item_ids.length > 0 ? run.feature_item_ids.join(", ") : "direct task"}`,
    `[konductor host] Prompt packs: ${packs.length > 0 ? packs.map((pack) => pack.id).join(", ") : "(none)"}`,
    `[konductor host] MCP: ${mcpStatus}`,
    `[konductor host] Command: ${run.command}`,
    `[konductor host] Prompt excerpt: ${excerpt(prompt, 220)}`,
    "[konductor host] Waiting for agent output...",
    "",
  ];
  return lines.join("\n");
}

/**
 * Hand a pane agent its task through a file.
 *
 * A newline sent to an agent TUI submits the input box early, cutting the prompt in
 * half, so the composed prompt never travels over send-keys. The agent gets a
 * one-line pointer to this file instead.
 */
export async function writeTaskFile(workingDirectory: string, runId: string, text: string): Promise<string> {
  const dir = join(workingDirectory, ".konductor", "tasks");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${runId}.md`);
  await writeFile(path, text, "utf-8");
  // Keep Konductor's scratch state out of the user's diffs without editing their
  // .gitignore, which is their file, not ours.
  try {
    const excludePath = join(workingDirectory, ".git", "info", "exclude");
    if (existsSync(excludePath)) {
      const current = await readFile(excludePath, "utf-8");
      if (!current.includes(".konductor/")) {
        await appendFile(excludePath, `${current.endsWith("\n") ? "" : "\n"}.konductor/\n`);
      }
    }
  } catch {
    // Best effort; a missing or read-only exclude file must not fail a launch.
  }
  return path;
}

/** The one-line pointer to the brief that starts a pane agent working. */
export function kickoffMessage(taskFile: string, workingDirectory: string): string {
  const relative = taskFile.startsWith(workingDirectory) ? taskFile.slice(workingDirectory.length + 1) : taskFile;
  return `Read ${relative} and carry out the task described in it, following the workflow that file specifies.`;
}

export async function syncProjectRegistry(repoPath: string, projectId: string, defaultProfile: string): Promise<void> {
  const entry = await getProject(projectId);
  if (!entry) return;
  const runs = await listProjectRuns(repoPath);
  await upsertProject({
    ...entry,
    default_profile: defaultProfile,
    active_run_count: runs.filter((run) => run.status === "running" || run.status === "queued").length,
    last_agent_activity_at: runs[0]?.started_at ?? entry.last_agent_activity_at ?? null,
  });
}
