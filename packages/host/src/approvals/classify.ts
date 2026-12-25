import type { ActionClass, EnvironmentKind } from "@konductor/schema";
import { DESTRUCTIVE_TOOLS, findTool } from "@konductor/mcp";

/**
 * Map a harness permission prompt onto an action class.
 *
 * Only boundary-crossing actions get their own class; everything else is either
 * `sandbox.work` (inside an isolated environment, allowed by default) or a plain
 * `harness.prompt` (on the server's own checkout, asked inline). The parsing is
 * deliberately conservative: anything it cannot read stays a harness prompt, so
 * the requester still sees it.
 */

export type HarnessAction = { class: ActionClass; target: string | null; summary: string | null };

const ISOLATED: ReadonlySet<EnvironmentKind> = new Set(["docker", "e2b", "daytona", "modal", "managed", "fleet"]);

export function isIsolatedEnvironment(kind: EnvironmentKind | null | undefined): boolean {
  return Boolean(kind && ISOLATED.has(kind));
}

/** A call to Konductor's own MCP server, as the harness names it. */
const KONDUCTOR_TOOL = /^mcp__konductor__(.+)$/;
/** Tool permissions that settle something for the team; the MCP server gates them itself. */
const UNOWNED_PERMISSIONS: ReadonlySet<string> = new Set(["assets.delete", "decisions.resolve", "memory.manage"]);

/**
 * A Konductor tool call is classed by what the tool does, so the policy's own
 * defaults apply: reads are `konductor.read`, the agent's own writes (to-dos,
 * status, updates, memory) are `konductor.write.own`. Destructive tools stay
 * harness prompts here and are also gated by the MCP server.
 */
export function konductorToolClass(toolName: string): ActionClass | null {
  const match = KONDUCTOR_TOOL.exec(toolName);
  const tool = match ? findTool(match[1]!) : undefined;
  if (!tool || DESTRUCTIVE_TOOLS.has(tool.name) || UNOWNED_PERMISSIONS.has(tool.permission)) return null;
  return tool.permission.endsWith(".read") ? "konductor.read" : "konductor.write.own";
}

const SHELL_TOOLS = /^(bash|shell|exec|exec_command|local_shell|run_command|command|terminal|execute|commandexecution)$/i;
const FETCH_TOOLS = /^(webfetch|web_fetch|fetch|websearch|web_search|browser)$/i;

function commandOf(input: unknown): string | null {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "cmd", "script"]) {
    const value = record[key];
    if (typeof value === "string") return value;
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ");
  }
  return null;
}

function urlOf(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  for (const key of ["url", "uri", "href"]) if (typeof record[key] === "string") return record[key] as string;
  return null;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/** Branch a `git push` command targets, when it names one. */
export function pushTarget(command: string): { branch: string | null; force: boolean } | null {
  // Global options before the subcommand, including the ones that take a value
  // (`git -C dir push`, `git -c key=value push`), must not hide a push.
  const match = command.match(/(?:^|[;&|]\s*|\s)git\s+((?:(?:-C|-c)\s+\S+\s+|--?[^\s;&|]+\s+)*)push\b([^;&|]*)/);
  if (!match) return null;
  const args = match[2]!.trim().split(/\s+/).filter(Boolean);
  const force = args.some((arg) => arg === "-f" || arg === "--force" || arg.startsWith("--force-with-lease") || arg.startsWith("+"));
  const positional = args.filter((arg) => !arg.startsWith("-"));
  const refspec = positional[1] ?? null;
  if (!refspec) return { branch: null, force };
  const destination = refspec.replace(/^\+/, "").split(":").pop()!.replace(/^refs\/heads\//, "");
  return { branch: destination === "HEAD" ? null : destination, force };
}

const SECRET_PATHS = [/\.konductor\/secrets/, /KONDUCTOR_HOME/, /\/secrets\/(host|tokens|providers|remotes)\b/, /host-local\.key/, /root\.key/];

export function classifyHarnessAction(input: {
  tool_name: string | null;
  tool_input: unknown;
  environment_kind: EnvironmentKind | null;
  protected_branches: readonly string[];
  /** The session's own branch, assumed for a bare `git push`. */
  session_branch: string | null;
}): HarnessAction {
  const tool = input.tool_name ?? "";
  const command = SHELL_TOOLS.test(tool) || !tool ? commandOf(input.tool_input) : null;
  const fallback: ActionClass = isIsolatedEnvironment(input.environment_kind) ? "sandbox.work" : "harness.prompt";
  const own = konductorToolClass(tool);
  if (own) return { class: own, target: null, summary: null };

  if (command) {
    if (SECRET_PATHS.some((pattern) => pattern.test(command))) {
      return { class: "secrets.read", target: null, summary: `Read Konductor secrets: ${command.slice(0, 120)}` };
    }
    const push = pushTarget(command);
    if (push) {
      const branch = push.branch ?? input.session_branch;
      const protectedBranch = branch !== null && input.protected_branches.includes(branch);
      if (protectedBranch || (push.force && branch === null)) {
        return { class: "git.push.protected", target: branch, summary: `Push to ${branch ?? "an unknown branch"}` };
      }
      return { class: "git.push.branch", target: branch, summary: `Push ${branch ?? "the current branch"}` };
    }
    if (/(?:^|[;&|]\s*|\s)gh\s+pr\s+create\b/.test(command)) {
      return { class: "git.pull_request", target: input.session_branch, summary: "Open a pull request" };
    }
    if (/(?:^|[;&|]\s*|\s)(curl|wget|http|nc|ssh|scp)\s/.test(command)) {
      const host = command.match(/https?:\/\/([^/\s'"]+)/)?.[1] ?? null;
      return { class: "network.egress", target: host, summary: host ? `Reach ${host}` : "Reach the network" };
    }
    return { class: fallback, target: null, summary: null };
  }

  if (FETCH_TOOLS.test(tool)) {
    const url = urlOf(input.tool_input);
    const host = url ? hostOf(url) : null;
    return { class: "network.egress", target: host, summary: host ? `Reach ${host}` : null };
  }
  return { class: fallback, target: null, summary: null };
}

/** The project's protected branches: its default branch plus the usual names. */
export function protectedBranches(defaultBranch: string | null | undefined): string[] {
  return [...new Set([defaultBranch, "main", "master"].filter((branch): branch is string => Boolean(branch)))];
}
