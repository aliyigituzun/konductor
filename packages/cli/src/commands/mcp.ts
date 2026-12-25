import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  LocalBackend,
  RemoteBackend,
  createMcpServer,
  mcpConfigBlocks,
  mcpEndpoint,
  optionalRunValue,
  readAccessToken,
  readMcpAuthor,
  requireMcpAccessToken,
  resolveMcpRunContext,
  type Backend,
} from "@konductor/mcp";
import {
  RECEIVER_PID,
  RECEIVER_LOG,
  isTokenlessLocalAccessAllowed,
  readConfig,
  readInstanceSettings,
  resolveRemote,
} from "@konductor/store";
import { RECEIVER_SCRIPT, otlpAppliesTo } from "@konductor/telemetry";
import { hostBaseUrl } from "@konductor/host";
import { parseFlag, resolvedHostPort } from "./host-client.js";

// The run-context helpers moved to @konductor/mcp with the tool registry; these
// re-exports keep existing imports working.
export {
  bindMcpRunContext,
  identityCanUseAssets,
  requireMcpAccessToken,
  resolveMcpRunContext,
  MCP_TOOL_PERMISSIONS,
  type McpRunContext,
} from "@konductor/mcp";

async function ensureReceiverRunning(cwd: string): Promise<void> {
  if (existsSync(RECEIVER_PID)) {
    try {
      const pid = parseInt(await readFile(RECEIVER_PID, "utf-8"), 10);
      if (!isNaN(pid)) {
        process.kill(pid, 0); // throws if not running
        return; // already up
      }
    } catch {
      // stale pid — fall through to start
    }
  }

  if (!existsSync(join(cwd, ".konductor"))) return; // not an initialized project

  const proc = Bun.spawn(["bun", "run", RECEIVER_SCRIPT], {
    env: { ...process.env, KONDUCTOR_PROJECT_DIR: cwd },
    stdout: Bun.file(RECEIVER_LOG),
    stderr: Bun.file(RECEIVER_LOG),
    detached: true,
  });
  await writeFile(RECEIVER_PID, String(proc.pid), "utf-8");
  proc.unref();
  process.stderr.write(`[konductor mcp] telemetry receiver started (pid ${proc.pid})\n`);
}

export type McpServeMode =
  | { mode: "local" }
  | { mode: "remote"; url: string; token: string | null; projectId: string | null; remote: string | null };

/**
 * Which backend `mcp serve` uses. `--remote <name>` / `KONDUCTOR_REMOTE` names a
 * stored remote; `--host <url>` / `KONDUCTOR_HOST_URL` a host directly. Otherwise
 * the current directory's project is served locally. A "current" remote alone never
 * switches mode: host-launched agents must keep talking to their own checkout.
 */
export async function selectMcpServeMode(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<McpServeMode> {
  const projectFlag = optionalRunValue(parseFlag(args, "--project") ?? env["KONDUCTOR_PROJECT_ID"]);
  const remoteName = optionalRunValue(parseFlag(args, "--remote") ?? env["KONDUCTOR_REMOTE"]);
  if (remoteName) {
    const remote = await resolveRemote(remoteName);
    if (!remote) throw new Error(`No remote named ${remoteName}.`);
    return {
      mode: "remote",
      url: remote.url,
      // Agents use the delegated token: it acts for the member but can never resolve.
      token: remote.agent_token,
      projectId: projectFlag ?? remote.default_project_id,
      remote: remote.name,
    };
  }
  const hostUrl = optionalRunValue(parseFlag(args, "--host") ?? env["KONDUCTOR_HOST_URL"]);
  if (hostUrl) return { mode: "remote", url: hostUrl, token: null, projectId: projectFlag, remote: null };
  return { mode: "local" };
}

export async function runMcpServe(args: string[]): Promise<void> {
  // A host-launched session may run in a checkout without konductor.config.json (a
  // fresh worktree); the host then names the project directory explicitly.
  const cwd = optionalRunValue(process.env["KONDUCTOR_PROJECT_DIR"]) ?? process.cwd();
  const selected = await selectMcpServeMode(args);
  let backend: Backend;
  let tokenlessAs: string | null = null;
  if (selected.mode === "remote") {
    // An explicit token (env or --token-file) wins over the remote's stored one.
    const token = requireMcpAccessToken((await readAccessToken(args)) ?? selected.token);
    backend = await RemoteBackend.connect({ url: selected.url, token, projectId: selected.projectId, cwd });
  } else {
    const configAtStartup = await readConfig(cwd);
    if (!configAtStartup) {
      throw new Error(
        "This directory is not an initialized Konductor project. " +
        "Pass --host <url> or --remote <name> to connect to a Konductor host.",
      );
    }
    const rawToken = await readAccessToken(args);
    if (rawToken) {
      backend = await LocalBackend.open({
        cwd,
        projectId: configAtStartup.project_id,
        token: rawToken,
        requestedRun: resolveMcpRunContext(process.env),
      });
    } else if (await isTokenlessLocalAccessAllowed()) {
      // A local-only home: whoever runs this already owns the projects here.
      const local = await LocalBackend.openLocalOperator({
        cwd,
        projectId: configAtStartup.project_id,
        author: readMcpAuthor(args),
      });
      tokenlessAs = local.session.identity.label;
      backend = local;
    } else {
      throw new Error(
        "This Konductor is shared (team server or sign-in on), so MCP needs an access token. " +
        "Set KONDUCTOR_ACCESS_TOKEN or use --token-file; `konductor tokens create` issues one.",
      );
    }
  }

  const server = createMcpServer(backend);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (selected.mode === "local") {
    // Start the background OTEL receiver so telemetry is collected automatically
    // while Claude Code is running. Errors are non-fatal.
    // Structured transports report usage as session events; OTLP is for tmux runs.
    if (otlpAppliesTo(process.env)) ensureReceiverRunning(cwd).catch(() => {});
    process.stderr.write(
      `[konductor mcp] server ready (stdio transport)\n` +
      `[konductor mcp] cwd: ${cwd}\n` +
      (tokenlessAs ? `[konductor mcp] no token: acting as ${tokenlessAs} (local-only home)\n` : "") +
      `[konductor mcp] waiting for Claude Code — press Ctrl+C to stop\n`
    );
  } else {
    process.stderr.write(
      `[konductor mcp] server ready (stdio transport, remote backend)\n` +
      `[konductor mcp] host: ${selected.url}\n` +
      `[konductor mcp] project: ${backend.projectId()}\n`
    );
  }
  // Server runs until stdin closes (the client disconnects)
}

/** The host URL `mcp config` should point agents at when no remote is named. */
async function localHostUrl(cwd: string): Promise<string> {
  try {
    const instance = readInstanceSettings();
    if (instance.public_url) return instance.public_url;
  } catch {
    // No host database yet: fall back to the local host address.
  }
  return hostBaseUrl(await resolvedHostPort(cwd));
}

/** `konductor mcp config [--remote <name> | --host <url>] [--project <id>] [--adapter <id>] [--author <name>]` */
export async function runMcpConfig(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const adapter = parseFlag(args, "--adapter");
  let url: string;
  let projectId = optionalRunValue(parseFlag(args, "--project"));
  let stdioArgs: string[];
  const remoteName = optionalRunValue(parseFlag(args, "--remote") ?? process.env["KONDUCTOR_REMOTE"]);
  const hostFlag = optionalRunValue(parseFlag(args, "--host"));
  if (remoteName) {
    const remote = await resolveRemote(remoteName);
    if (!remote) throw new Error(`No remote named ${remoteName}.`);
    url = remote.url;
    projectId ??= remote.default_project_id;
    stdioArgs = ["--remote", remote.name];
  } else if (hostFlag) {
    url = hostFlag;
    stdioArgs = ["--host", hostFlag];
  } else {
    url = await localHostUrl(cwd);
    projectId ??= (await readConfig(cwd))?.project_id ?? null;
    stdioArgs = [];
  }
  if (projectId && stdioArgs.length > 0) stdioArgs.push("--project", projectId);
  // Only a local stdio server can go without a token, so only it takes an author.
  const local = stdioArgs.length === 0;
  const author = local ? optionalRunValue(parseFlag(args, "--author")) : null;
  if (author) stdioArgs.push("--author", author);
  const endpoint = mcpEndpoint(url, projectId);
  const blocks = mcpConfigBlocks({ endpoint, stdioArgs }).filter((block) => !adapter || block.adapter === adapter);
  if (blocks.length === 0) {
    throw new Error(`Unknown adapter ${adapter}. Use claude_code, codex, gemini, opencode, or stdio.`);
  }
  console.log(`MCP endpoint: ${endpoint}`);
  if (local && await isTokenlessLocalAccessAllowed().catch(() => false)) {
    console.log(
      "Local-only home: the stdio server (`konductor mcp serve`) needs no token" +
      (author ? ` and writes as ${author}.` : "; add --author <name> to sign what agents write."),
    );
    console.log("The HTTP endpoint still needs KONDUCTOR_ACCESS_TOKEN.");
  } else {
    console.log("Set KONDUCTOR_ACCESS_TOKEN to a Konductor access token in the agent's environment.");
  }
  for (const block of blocks) {
    console.log(`\n# ${block.title} (${block.file})`);
    console.log(block.text);
  }
}
