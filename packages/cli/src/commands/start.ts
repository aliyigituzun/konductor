import { fmt, header } from "../ui/format.js";
import {
  isAuthenticationRequired,
  readConfig,
  readHostState,
  readInstanceSettings,
} from "@konductor/store";
import { InstanceSettingsSchema, type InstanceSettings } from "@konductor/schema";
import { hostBaseUrl, isLoopbackAddress, NATIVE_ROUTE_GUARD_AVAILABLE } from "@konductor/host";
import { loadAdapters, tmuxVersion } from "@konductor/agents";
import {
  dashboardMode,
  formatHostRequestError,
  hostFetch,
  isHostRunning,
  parseFlag,
  readHostPid,
  resolvedHostPort,
  runningHostPort,
  startHostProcess,
  stopHostProcess,
  waitForHost,
} from "./host-client.js";
import {
  DASHBOARD_LOG_FILE,
  DEV_DASHBOARD_URL,
  runningDashboardPid,
  startDashboardDev,
  stopDashboard,
} from "./dashboard.js";

/** One line on stderr pointing a deprecated command at its replacement. */
export function deprecated(old: string, replacement: string): void {
  process.stderr.write(`${fmt.yellow("!")} \`${old}\` is deprecated; use \`${replacement}\`.\n`);
}

function instanceSettings(): InstanceSettings {
  try {
    return readInstanceSettings();
  } catch {
    // No host database yet: a fresh machine is a local instance.
    return InstanceSettingsSchema.parse({});
  }
}

export type BindCheck = {
  ok: boolean;
  /** What must change before this bind is allowed. */
  problems: string[];
  warnings: string[];
};

/**
 * The non-loopback bind safeguard. Binding anything but loopback needs
 * authentication enabled in some configuration scope (so `/api/*` and the dashboard
 * need a session) and the native CLI routes behind the token guard. This is not a
 * login wall: a loopback host never asks for credentials.
 */
export function checkBind(input: {
  bindHost: string;
  authenticationEnabled: boolean;
  guardAvailable: boolean;
  tls: InstanceSettings["tls"];
  tlsEnv: string | undefined;
}): BindCheck {
  if (isLoopbackAddress(input.bindHost)) return { ok: true, problems: [], warnings: [] };
  const problems: string[] = [];
  if (!input.authenticationEnabled) {
    problems.push(
      "Authentication is not enabled. Enable it in Configuration → Authentication, or run `konductor setup --server`.",
    );
  }
  if (!input.guardAvailable) {
    problems.push("This host build does not guard its native CLI routes with access tokens.");
  }
  const warnings: string[] = [];
  if (!["0.0.0.0", "::", "[::]"].includes(input.bindHost)) {
    warnings.push(
      `Local tools reach the host at 127.0.0.1; with --bind ${input.bindHost} they cannot. Prefer --bind 0.0.0.0 and a firewall.`,
    );
  }
  if (input.tls !== "terminated_upstream" && input.tlsEnv !== "1") {
    warnings.push(
      "Nothing records TLS termination in front of this host; access tokens and session cookies would cross the network in clear text. " +
      "Put a TLS reverse proxy or tunnel in front, then set KONDUCTOR_TLS_TERMINATED=1 or the instance TLS setting to terminated_upstream.",
    );
  }
  return { ok: problems.length === 0, problems, warnings };
}

function hasDisplay(): boolean {
  if (process.env["SSH_CONNECTION"] || process.env["SSH_TTY"]) return false;
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
}

function openBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" });
  } catch {
    // No opener: the URL is printed anyway.
  }
}

/** The URL people use to reach the host: the public URL in server mode, else the bind address. */
function displayHostUrl(instance: InstanceSettings, bindHost: string, port: number): string {
  if (instance.public_url) return instance.public_url.replace(/\/+$/, "");
  if (isLoopbackAddress(bindHost) || bindHost === "0.0.0.0" || bindHost === "::") return hostBaseUrl(port);
  return `http://${bindHost.includes(":") ? `[${bindHost}]` : bindHost}:${port}`;
}

/** Agent launches need a default profile, its harness, and tmux; say so, but still start. */
async function preflightWarnings(cwd: string): Promise<string[]> {
  const config = await readConfig(cwd);
  if (!config) return [];
  const warnings: string[] = [];
  const profile = config.agents?.profiles.find((item) => item.id === config.agents?.default_profile);
  if (profile) {
    const registry = await loadAdapters(cwd).catch(() => null);
    const adapter = registry?.adapters.find((item) => item.manifest.id === profile.adapter);
    const binary = profile.binary ?? adapter?.manifest.binary;
    if (binary && !Bun.which(binary)) warnings.push(`Default agent binary not found on PATH: ${binary}`);
  }
  if (!(await tmuxVersion().catch(() => null))) warnings.push("tmux is not installed; agents cannot be launched until it is.");
  return warnings;
}

async function printStatus(cwd: string): Promise<void> {
  console.log(header("konductor status"));
  const instance = instanceSettings();
  const hostPid = await readHostPid();
  const running = await isHostRunning();
  const port = await runningHostPort(cwd);
  const url = displayHostUrl(instance, instance.bind_host, port);
  console.log(`  ${fmt.dim("instance:")}  ${instance.mode}`);
  if (running) {
    let runs = "";
    try {
      const body = await (await hostFetch(cwd, "/health")).json() as { running_runs?: string[] };
      if (body.running_runs) runs = ` · ${body.running_runs.length} run${body.running_runs.length === 1 ? "" : "s"}`;
    } catch {
      runs = " · not answering";
    }
    console.log(`  ${fmt.dim("host:")}      ${fmt.green("running")} (pid ${hostPid})${runs}`);
    console.log(`  ${fmt.dim("url:")}       ${url}`);
    console.log(`  ${fmt.dim("mcp:")}       ${url}/mcp`);
  } else {
    console.log(`  ${fmt.dim("host:")}      ${fmt.gray("stopped")}${hostPid ? ` ${fmt.gray(`(stale pid ${hostPid})`)}` : ""}`);
  }
  const dashboardPid = await runningDashboardPid();
  if (dashboardPid) {
    console.log(`  ${fmt.dim("dashboard:")} ${fmt.green("running")} (pid ${dashboardPid}) ${DEV_DASHBOARD_URL}`);
  } else if (running && dashboardMode() === "built") {
    console.log(`  ${fmt.dim("dashboard:")} served by the host at ${url}`);
  } else {
    console.log(`  ${fmt.dim("dashboard:")} ${fmt.gray("stopped")}`);
  }
  console.log();
}

export const START_USAGE =
  "Usage: konductor start [--headless] [--foreground] [--dev] [--port <n>] [--bind <addr>] [--open|--no-open] [--status]";

/**
 * `konductor start`: the host, then the dashboard, then the browser.
 *
 * `--headless` starts only the host (it still serves a built dashboard) and keeps it
 * up without the idle shutdown, which is what a service unit runs.
 */
export async function runStart(args: string[]): Promise<void> {
  const cwd = process.cwd();
  if (args.includes("--help") || args.includes("-h")) {
    console.log(START_USAGE);
    return;
  }
  if (args.includes("--status")) {
    await printStatus(cwd);
    return;
  }
  const headless = args.includes("--headless");
  const foreground = args.includes("--foreground");
  const instance = instanceSettings();
  const portFlag = parseFlag(args, "--port");
  const port = portFlag ? Number.parseInt(portFlag, 10) : instance.bind_port ?? await resolvedHostPort(cwd);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`${fmt.red("✗")} --port must be a port number.`);
    process.exit(1);
  }
  const bindHost = parseFlag(args, "--bind") ?? instance.bind_host;

  console.log(header("konductor start"));

  const bind = checkBind({
    bindHost,
    authenticationEnabled: await isAuthenticationRequired().catch(() => false),
    guardAvailable: NATIVE_ROUTE_GUARD_AVAILABLE,
    tls: instance.tls,
    tlsEnv: process.env["KONDUCTOR_TLS_TERMINATED"],
  });
  if (!bind.ok) {
    console.error(`${fmt.red("✗")} Refusing to bind ${fmt.bold(bindHost)}: only loopback is allowed until this is fixed:`);
    for (const problem of bind.problems) console.error(`  - ${problem}`);
    console.error(`  Or keep the host on loopback and reach it through an SSH tunnel:`);
    console.error(`    ssh -N -L ${port}:127.0.0.1:${port} <user>@<this machine>`);
    process.exit(1);
  }
  for (const warning of bind.warnings) console.error(`${fmt.yellow("!")} ${warning}`);

  const keepAlive = headless || foreground || !isLoopbackAddress(bindHost) || instance.mode === "server";
  const children: Bun.Subprocess[] = [];
  const alreadyRunning = await isHostRunning();

  if (alreadyRunning) {
    const state = await readHostState().catch(() => null);
    console.log(`${fmt.yellow("!")} Host already running (pid ${await readHostPid()}).`);
    if (state?.port && state.port !== port) {
      console.log(`  It listens on port ${state.port}; run ${fmt.bold("konductor stop")} first to change it.`);
    }
  } else {
    for (const warning of await preflightWarnings(cwd)) console.log(`${fmt.yellow("!")} ${warning}`);
    const started = await startHostProcess(cwd, {
      port,
      hostname: bindHost,
      keepAlive,
      foreground,
    });
    if (foreground) children.push(started.proc);
    try {
      await waitForHost(cwd, 8000, port);
      console.log(`${fmt.green("✓")} Host started (pid ${started.pid})`);
    } catch (error) {
      console.error(`${fmt.red("✗")} Host process started but did not become ready.`);
      console.error(`  ${fmt.dim(formatHostRequestError(error).split("\n").join("\n  "))}`);
      process.exit(1);
    }
  }

  const hostPort = alreadyRunning ? await runningHostPort(cwd) : port;
  const hostUrl = displayHostUrl(instance, bindHost, hostPort);
  let dashboardUrl: string | null = null;
  if (!headless) {
    const mode = dashboardMode({ dev: args.includes("--dev") });
    if (mode === "built") {
      dashboardUrl = hostUrl;
    } else if (mode === "dev") {
      const existing = await runningDashboardPid();
      if (existing) {
        console.log(`${fmt.yellow("!")} Dashboard already running (pid ${existing}).`);
      } else {
        const proc = await startDashboardDev({ foreground });
        if (foreground) children.push(proc);
        console.log(`${fmt.green("✓")} Dashboard dev server started (pid ${proc.pid})`);
        if (!foreground) console.log(`  ${fmt.dim("logs:")} ${DASHBOARD_LOG_FILE}`);
      }
      dashboardUrl = DEV_DASHBOARD_URL;
    } else {
      console.log(`${fmt.yellow("!")} No dashboard build or source found; running the host only.`);
    }
  }

  console.log(`  ${fmt.dim("host:")}      ${hostUrl}`);
  console.log(`  ${fmt.dim("mcp:")}       ${hostUrl}/mcp`);
  if (dashboardUrl) console.log(`  ${fmt.dim("dashboard:")} ${fmt.cyan(dashboardUrl)}`);
  if (!foreground) console.log(`  ${fmt.dim("stop:")}      ${fmt.bold("konductor stop")}`);
  console.log();

  const open = args.includes("--open") ? true : args.includes("--no-open") ? false : !headless && hasDisplay();
  if (open && dashboardUrl) {
    // Vite needs a moment to bind.
    setTimeout(() => openBrowser(dashboardUrl!), dashboardUrl === DEV_DASHBOARD_URL ? 1500 : 0);
  }

  if (foreground && children.length > 0) {
    const stopChildren = () => {
      for (const child of children) {
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
      }
    };
    process.on("SIGINT", stopChildren);
    process.on("SIGTERM", stopChildren);
    await Promise.race(children.map((child) => child.exited));
    stopChildren();
    await Promise.all(children.map((child) => child.exited));
    await stopDashboard().catch(() => {});
  } else if (open && dashboardUrl === DEV_DASHBOARD_URL) {
    await Bun.sleep(1600);
  }
}

/** `konductor stop`: the dashboard first, then the host. */
export async function runStop(_args: string[] = []): Promise<void> {
  console.log(header("konductor stop"));
  const dashboard = await stopDashboard();
  if (dashboard.wasRunning) console.log(`${fmt.green("✓")} Dashboard stopped (pid ${dashboard.pid})`);
  const host = await stopHostProcess();
  if (host.wasRunning) console.log(`${fmt.green("✓")} Host stopped (pid ${host.pid})`);
  if (!dashboard.wasRunning && !host.wasRunning) console.log(`${fmt.yellow("!")} Nothing was running.`);
  console.log();
}
