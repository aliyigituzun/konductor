import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readConfig, readHostState, hostGlobal } from "@konductor/store";
import { DEFAULT_HOST_PORT, hostBaseUrl, HOST_SERVER_SCRIPT } from "@konductor/host";
import { hostLocalHeaders, readAccessToken } from "@konductor/mcp";
import { withOpenFileLimit } from "./process-limits.js";

export class HostRequestError extends Error {
  code: string;
  hint: string | null;
  details: string[];

  constructor(
    message: string,
    options: {
      code?: string;
      hint?: string | null;
      details?: string[];
    } = {},
  ) {
    super(message);
    this.name = "HostRequestError";
    this.code = options.code ?? "HOST_REQUEST_FAILED";
    this.hint = options.hint ?? null;
    this.details = options.details ?? [];
  }
}

export function parseFlag(args: string[], name: string, short?: string): string | undefined {
  const index = args.findIndex((arg) => arg === name || (short ? arg === short : false));
  if (index < 0) return undefined;
  return args[index + 1];
}

export async function resolvedHostPort(cwd: string): Promise<number> {
  const config = await readConfig(cwd);
  return config?.host?.port ?? DEFAULT_HOST_PORT;
}

/**
 * Credentials for the host's native routes. They are only enforced when the host is
 * guarded (server mode or a non-loopback bind); on a local host they are ignored.
 * The host-local key proves this process runs on the host machine; an access token
 * from the environment is sent too, for a CLI that is not.
 */
export async function hostAuthHeaders(): Promise<Record<string, string>> {
  const headers = await hostLocalHeaders();
  const token = await readAccessToken([]).catch(() => null);
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

export async function hostFetch(
  cwd: string,
  path: string,
  init?: RequestInit,
  portOverride?: number,
): Promise<Response> {
  const port = portOverride ?? await runningHostPort(cwd);
  try {
    const headers = new Headers(init?.headers);
    for (const [key, value] of Object.entries(await hostAuthHeaders())) {
      if (!headers.has(key)) headers.set(key, value);
    }
    return await fetch(`${hostBaseUrl(port)}${path}`, { ...init, headers });
  } catch (error) {
    const host = hostGlobal();
    const pid = await readHostPid();
    const running = await isHostRunning();
    const details = [
      `Host URL: ${hostBaseUrl(port)}`,
      `Host log: ${host.logFile}`,
    ];
    if (pid !== null) {
      details.push(`Host pid: ${pid}${running ? "" : " (stale)"}`);
    }
    details.push(
      error instanceof Error ? `Fetch error: ${error.message}` : `Fetch error: ${String(error)}`,
    );
    throw new HostRequestError(
      running
        ? "Konductor host is running but did not answer the request."
        : "Konductor host is not running.",
      {
        code: "HOST_UNREACHABLE",
        hint: running
          ? "Inspect the host log and restart it with `konductor stop` then `konductor start --headless`."
          : "Start it with `konductor start --headless` and try again.",
        details,
      },
    );
  }
}

export function formatHostRequestError(error: unknown): string {
  if (error instanceof HostRequestError) {
    return [
      error.message,
      error.hint ? `Hint: ${error.hint}` : null,
      ...error.details,
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/** `port` pins the check to a host just started there, so another host answering on
 * the configured port (before the new one writes its state) is not taken as ready. */
export async function waitForHost(cwd: string, timeoutMs = 4000, port?: number): Promise<void> {
  const started = Date.now();
  let lastError: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await hostFetch(cwd, "/health", undefined, port);
      if (res.ok) return;
      lastError = new Error(`Health check failed with HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(200);
  }
  throw lastError ?? new HostRequestError("Konductor host did not become ready in time.");
}

/** Start the local host on demand for commands that launch an agent. */
export async function ensureHostRunning(cwd: string): Promise<void> {
  if (await isHostRunning()) {
    await waitForHost(cwd);
    return;
  }
  await startHostProcess(cwd);
  await waitForHost(cwd);
}

export async function readHostPid(): Promise<number | null> {
  const file = hostGlobal().pidFile;
  if (!existsSync(file)) return null;
  try {
    const raw = await readFile(file, "utf-8");
    const pid = parseInt(raw.trim(), 10);
    return Number.isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

export async function isHostRunning(): Promise<boolean> {
  const pid = await readHostPid();
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The port of the host that is running now (its state file), else the configured one. */
export async function runningHostPort(cwd: string): Promise<number> {
  if (await isHostRunning()) {
    const state = await readHostState().catch(() => null);
    if (state?.port) return state.port;
  }
  return resolvedHostPort(cwd);
}

export type StartHostOptions = {
  port?: number;
  /** Bind address (`KONDUCTOR_HOST_HOSTNAME`); loopback when absent. */
  hostname?: string;
  /** Disable the idle shutdown, for headless and server hosts. */
  keepAlive?: boolean;
  /** Stay attached: output to this terminal, no pid-file detaching. */
  foreground?: boolean;
};

export async function startHostProcess(
  cwd: string,
  options: StartHostOptions = {},
): Promise<{ pid: number; port: number; proc: Bun.Subprocess }> {
  const port = options.port ?? await resolvedHostPort(cwd);
  const host = hostGlobal();
  await mkdir(host.dir, { recursive: true });
  const proc = Bun.spawn(withOpenFileLimit(["bun", "run", HOST_SERVER_SCRIPT]), {
    env: {
      ...process.env,
      KONDUCTOR_HOST_PORT: String(port),
      ...(options.hostname ? { KONDUCTOR_HOST_HOSTNAME: options.hostname } : {}),
      ...(options.keepAlive ? { KONDUCTOR_HOST_KEEPALIVE: "1" } : {}),
    },
    cwd,
    stdin: "ignore",
    stdout: options.foreground ? "inherit" : Bun.file(host.logFile),
    stderr: options.foreground ? "inherit" : Bun.file(host.logFile),
    detached: !options.foreground,
  });
  await writeFile(host.pidFile, String(proc.pid), "utf-8");
  if (!options.foreground) proc.unref();
  return { pid: proc.pid, port, proc };
}

/** SIGTERM the host from its pid file and remove the file. */
export async function stopHostProcess(): Promise<{ pid: number | null; wasRunning: boolean }> {
  const pid = await readHostPid();
  if (pid === null) return { pid: null, wasRunning: false };
  let wasRunning = false;
  try {
    process.kill(pid, "SIGTERM");
    wasRunning = true;
  } catch {
    // Not running.
  }
  if (wasRunning) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(100);
      } catch {
        break;
      }
    }
  }
  await unlink(hostGlobal().pidFile).catch(() => {});
  return { pid, wasRunning };
}

/** The dashboard app inside this checkout; overridable for packaged installs and tests. */
export function webDir(): string {
  return process.env["KONDUCTOR_WEB_DIR"] ?? join(import.meta.dir, "../../../../apps/web");
}

function newestMtime(dir: string): number {
  let newest = 0;
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else newest = Math.max(newest, statSync(full).mtimeMs);
    }
  };
  try { walk(dir); } catch { /* unreadable: treat as old */ }
  return newest;
}

/**
 * How `konductor start` serves the dashboard.
 *
 * `built`: `apps/web/dist` exists and is newer than `apps/web/src`, so the host
 * serves it and no extra process runs. `dev`: the source is present but there is no
 * current build (or `--dev`), so Vite runs. `none`: neither exists.
 */
export function dashboardMode(options: { dev?: boolean } = {}): "dev" | "built" | "none" {
  const web = webDir();
  const hasSource = existsSync(join(web, "package.json"));
  const dist = process.env["KONDUCTOR_DASHBOARD_DIR"] ?? join(web, "dist");
  const hasBuild = existsSync(join(dist, "index.html"));
  if (options.dev) return hasSource ? "dev" : hasBuild ? "built" : "none";
  if (hasBuild && hasSource) {
    const buildTime = statSync(join(dist, "index.html")).mtimeMs;
    return newestMtime(join(web, "src")) > buildTime ? "dev" : "built";
  }
  if (hasBuild) return "built";
  return hasSource ? "dev" : "none";
}
