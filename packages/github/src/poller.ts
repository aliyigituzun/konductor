import { readConfig, readRegistry } from "@konductor/store";
import { readGitHubApp } from "@konductor/store";
import { readerClient } from "./credentials.js";
import { resyncProject, type ResyncResult } from "./sync.js";

/**
 * Local instances have no public URL for webhooks: while the dashboard is open
 * (it reported demand in the last two minutes) they poll every 60 seconds with
 * conditional requests. Server instances with an App rely on webhooks and only
 * resync on startup and on demand.
 */

const POLL_MS = 60_000;
const DEMAND_WINDOW_MS = 2 * 60_000;

let lastDemand = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Called on dashboard requests; polling only happens while someone is looking. */
export function notePollDemand(now = Date.now()): void {
  lastDemand = now;
}

export async function resyncAll(filter?: { project_id?: string }): Promise<Array<{ project_id: string; repo: string } & ResyncResult>> {
  const registry = await readRegistry();
  const results: Array<{ project_id: string; repo: string } & ResyncResult> = [];
  for (const entry of registry.projects) {
    if (filter?.project_id && entry.id !== filter.project_id) continue;
    const config = await readConfig(entry.repo_path).catch(() => null);
    const repo = config?.github.repo;
    if (!config || !repo) continue;
    const reader = await readerClient(config);
    if (!reader) {
      results.push({ project_id: entry.id, repo, issues: 0, todos: 0, errors: ["No GitHub credential can read this repository."] });
      continue;
    }
    results.push({ project_id: entry.id, repo, ...(await resyncProject(entry.repo_path, repo, reader.client)) });
  }
  return results;
}

async function tick(): Promise<void> {
  if (running || Date.now() - lastDemand > DEMAND_WINDOW_MS) return;
  running = true;
  try {
    await resyncAll();
  } catch {
    // Polling is best effort; "Resync with GitHub" reports errors.
  } finally {
    running = false;
  }
}

/** Startup: one full resync, then the poller when this instance has no App. */
export async function startGitHubSync(): Promise<void> {
  void resyncAll().catch(() => undefined);
  if (timer || (await readGitHubApp())) return;
  timer = setInterval(() => void tick(), POLL_MS);
  timer.unref?.();
}

export function stopGitHubSync(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
