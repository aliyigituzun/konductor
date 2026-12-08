import { join } from "node:path";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { fmt } from "../ui/format.js";
import { GLOBAL_DIR, globalRegistry } from "@konductor/store";
import { webDir } from "./host-client.js";
import { withOpenFileLimit } from "./process-limits.js";

export const DASHBOARD_PID_FILE = join(GLOBAL_DIR, "dashboard.pid");
export const DASHBOARD_LOG_FILE = join(GLOBAL_DIR, "dashboard.log");
export const DEV_DASHBOARD_URL = "http://localhost:5173";

export async function readDashboardPid(): Promise<number | null> {
  try {
    const raw = await readFile(DASHBOARD_PID_FILE, "utf-8");
    const pid = parseInt(raw.trim(), 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

export function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function runningDashboardPid(): Promise<number | null> {
  const pid = await readDashboardPid();
  return pid && isPidRunning(pid) ? pid : null;
}

/** Stop the Vite dashboard from its pid file; the file is removed either way. */
export async function stopDashboard(): Promise<{ pid: number | null; wasRunning: boolean }> {
  const pid = await readDashboardPid();
  let wasRunning = false;
  if (pid && isPidRunning(pid)) {
    // Vite runs detached in its own process group; signal the group so its
    // children go too, and fall back to the pid alone.
    try { process.kill(-pid, "SIGTERM"); } catch { /* not a group leader */ }
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
    wasRunning = true;
  }
  await unlink(DASHBOARD_PID_FILE).catch(() => {});
  return { pid, wasRunning };
}

/** Spawn the Vite dev server for the dashboard, detached or attached. */
export async function startDashboardDev(options: { foreground: boolean }): Promise<Bun.Subprocess> {
  const spawnEnv = { ...process.env, KONDUCTOR_REGISTRY: globalRegistry() };
  const proc = Bun.spawn(withOpenFileLimit(["bun", "run", "dev"]), {
    cwd: webDir(),
    env: spawnEnv,
    stdin: "ignore",
    stdout: options.foreground ? "inherit" : Bun.file(DASHBOARD_LOG_FILE),
    stderr: options.foreground ? "inherit" : Bun.file(DASHBOARD_LOG_FILE),
    detached: !options.foreground,
  });
  await writeFile(DASHBOARD_PID_FILE, String(proc.pid), "utf-8");
  if (!options.foreground) proc.unref();
  return proc;
}

/** Deprecated alias: `konductor dashboard [--background|-b] [--stop]`. */
export async function runDashboard(args: string[]): Promise<void> {
  const { runStart, deprecated } = await import("./start.js");
  if (args.includes("--stop")) {
    deprecated("konductor dashboard --stop", "konductor stop");
    const { pid, wasRunning } = await stopDashboard();
    console.log(wasRunning
      ? `${fmt.green("✓")} Dashboard stopped (pid ${pid})\n`
      : `${fmt.yellow("!")} No dashboard process found.`);
    return;
  }
  const background = args.includes("--background") || args.includes("-b");
  deprecated("konductor dashboard", background ? "konductor start --dev" : "konductor start --dev --foreground");
  await runStart(["--dev", ...(background ? [] : ["--foreground"])]);
}
