import { hostname } from "node:os";
import { InstanceInfoSchema, type InstanceInfo } from "@konductor/schema";
import { addRemote, readRemotesFile } from "@konductor/store";
import { fmt, header } from "../ui/format.js";
import { ask, askSecret, isInteractive, option, readSecretFile } from "../ui/prompt.js";

const USAGE = "Usage: konductor connect <url> [--name <name>] [--token <token> | --token-file <path>] [--no-use]";

export function remoteNameFromUrl(url: string): string {
  const host = new URL(url).hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(":") || host === "localhost") return "remote";
  const name = host.replace(/^www\./, "").split(".")[0]!.replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "");
  return name || "remote";
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { Accept: "application/json", ...(init.headers ?? {}) } });
  } catch (error) {
    throw new Error(`Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: response.status, body, headers: response.headers };
}

export async function fetchInstanceInfo(url: string): Promise<InstanceInfo> {
  const { status, body } = await fetchJson(`${url}/api/instance`);
  const parsed = InstanceInfoSchema.safeParse(body);
  if (status !== 200 || !parsed.success) throw new Error(`${url} does not look like a Konductor instance.`);
  return parsed.data;
}

/** Signs in with email and password and mints a personal token for this machine. */
async function mintToken(url: string, email: string, password: string): Promise<{ token: string; agent_token: string | null; email: string; default_project_id: string | null }> {
  const login = await fetchJson(`${url}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (login.status !== 200) throw new Error(login.body?.error ?? `Sign-in failed (${login.status}).`);
  const session = login.headers.getSetCookie().map((cookie) => cookie.split(";")[0]!).find((cookie) => cookie.startsWith("konductor_session="));
  if (!session) throw new Error("Sign-in did not return a session.");
  const minted = await fetchJson(`${url}/api/auth/cli-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: session },
    body: JSON.stringify({ name: `CLI: ${hostname()}` }),
  });
  // Leave no browser-style session behind; the token is what the CLI keeps.
  await fetchJson(`${url}/api/auth/logout`, { method: "POST", headers: { Cookie: session } }).catch(() => {});
  if (minted.status !== 201 || typeof minted.body?.token !== "string") {
    const hint = minted.body?.hint ? ` ${minted.body.hint}` : "";
    throw new Error(`${minted.body?.error ?? `Could not create a token (${minted.status}).`}${hint}`);
  }
  return {
    token: minted.body.token,
    agent_token: typeof minted.body.agent_token === "string" ? minted.body.agent_token : null,
    email: minted.body.user?.email ?? email,
    default_project_id: minted.body.default_project_id ?? null,
  };
}

export async function runConnect(args: string[]): Promise<void> {
  const target = args.find((arg, index) => !arg.startsWith("-") && !["--name", "--token", "--token-file", "--email"].includes(args[index - 1] ?? ""));
  if (!target) throw new Error(USAGE);
  const url = new URL(target.includes("://") ? target : `https://${target}`).toString().replace(/\/+$/, "");
  const name = option(args, "--name") ?? remoteNameFromUrl(url);

  console.log(header(`konductor connect ${url}`));
  const info = await fetchInstanceInfo(url);
  console.log(`${fmt.green("✓")} Reached Konductor ${info.version} (${info.mode}${info.configured ? "" : ", not configured"}).`);

  let token = option(args, "--token");
  const tokenFile = option(args, "--token-file");
  if (tokenFile) token = readSecretFile(tokenFile);
  let email: string | null = null;
  let defaultProject: string | null = null;
  let agentToken: string | null = null;
  if (!token) {
    if (!info.authentication_enabled) {
      throw new Error("Sign-in is off on that instance. Create a token there (konductor tokens create) and pass --token-file.");
    }
    if (!isInteractive()) throw new Error("No terminal to sign in from. Pass --token or --token-file.");
    const signInEmail = option(args, "--email") ?? await ask("Email");
    const password = await askSecret("Password");
    const minted = await mintToken(url, signInEmail, password);
    token = minted.token;
    agentToken = minted.agent_token;
    email = minted.email;
    defaultProject = minted.default_project_id;
    console.log(`${fmt.green("✓")} Signed in as ${email} and created a personal token for this machine${agentToken ? ", plus a narrower one for your agents" : ""}.`);
  }

  const makeCurrent = !args.includes("--no-use");
  const remote = await addRemote({ name, url, token, agent_token: agentToken, user_email: email, default_project_id: defaultProject, make_current: makeCurrent || !readRemotesFile().current });
  const current = readRemotesFile().current === remote.name;
  console.log(`${fmt.green("✓")} Saved remote ${fmt.bold(remote.name)}${current ? " (current)" : ""}.`);
  console.log(`\n  MCP endpoint: ${fmt.cyan(info.mcp_url ?? `${url}/mcp`)}`);
  console.log(`  Use it per command with ${fmt.bold(`--remote ${remote.name}`)} or KONDUCTOR_REMOTE=${remote.name}.\n`);
}
