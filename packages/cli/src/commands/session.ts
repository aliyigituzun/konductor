import { readConfig, resolveRemote } from "@konductor/store";
import { hostBaseUrl } from "@konductor/host";
import { fmt, relativeTime, table } from "../ui/format.js";
import { ensureHostRunning, formatHostRequestError, hostAuthHeaders, parseFlag, runningHostPort } from "./host-client.js";

/**
 * `konductor session|memory|env`: sessions, project memory, and environments over
 * the host's native routes, locally or on a remote (`--remote <name>`, or
 * KONDUCTOR_REMOTE) with the remote's bearer token.
 */

type Client = {
  base: string;
  headers: Record<string, string>;
  remote: string | null;
  projectId: string | null;
};

type Json = Record<string, unknown>;

function fail(message: string, extra: string[] = []): never {
  console.error(`${fmt.red("✗")} ${message}`);
  for (const line of extra) console.error(`  ${fmt.dim(line)}`);
  process.exit(1);
}

/** Positional arguments, with `--flag value` pairs and bare switches removed. */
function positionals(args: string[], switches: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      if (!switches.includes(arg)) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

async function client(cwd: string, args: string[]): Promise<Client> {
  const remoteName = parseFlag(args, "--remote") ?? (process.env["KONDUCTOR_REMOTE"] || undefined);
  const explicitProject = parseFlag(args, "--project") ?? null;
  if (remoteName) {
    let remote;
    try {
      remote = await resolveRemote(remoteName);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    if (!remote) fail(`No remote named ${remoteName}.`);
    const config = await readConfig(cwd).catch(() => null);
    return {
      base: remote.url.replace(/\/+$/, ""),
      headers: { Authorization: `Bearer ${remote.token}` },
      remote: remote.name,
      projectId: explicitProject ?? remote.default_project_id ?? config?.project_id ?? null,
    };
  }
  try {
    await ensureHostRunning(cwd);
  } catch (error) {
    fail("Could not start Konductor host.", [formatHostRequestError(error)]);
  }
  const config = await readConfig(cwd).catch(() => null);
  return {
    base: hostBaseUrl(await runningHostPort(cwd)),
    headers: await hostAuthHeaders(),
    remote: null,
    projectId: explicitProject ?? config?.project_id ?? null,
  };
}

function project(c: Client): string {
  if (!c.projectId) fail("No project here.", ["Run inside a Konductor project, or pass --project <id>."]);
  return encodeURIComponent(c.projectId);
}

async function call<T = Json>(c: Client, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${c.base}${path}`, {
      method,
      headers: { ...c.headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    fail(`Could not reach ${c.remote ? `remote ${c.remote}` : "the host"}.`, [error instanceof Error ? error.message : String(error)]);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text.trim() ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const err = (parsed ?? {}) as { error?: string; code?: string; hint?: string; details?: string[] };
    fail(err.error ?? `HTTP ${res.status}`, [
      ...(err.code ? [`code: ${err.code}`] : []),
      ...(err.hint ? [`hint: ${err.hint}`] : []),
      ...(err.details ?? []),
    ]);
  }
  return parsed as T;
}

function statusColor(status: string): string {
  switch (status) {
    case "working":
    case "starting":
      return fmt.cyan(status);
    case "idle":
    case "done":
      return fmt.green(status);
    case "blocked":
    case "suspended":
      return fmt.yellow(status);
    case "failed":
      return fmt.red(status);
    default:
      return fmt.dim(status);
  }
}

function clip(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One line per event, terse. Deltas are skipped; the assembled message follows. */
export function describeEvent(event: { seq: number; payload: Json }): string | null {
  const p = event.payload as Json & { type: string };
  const seq = fmt.dim(String(event.seq).padStart(4));
  const s = (key: string) => String(p[key] ?? "");
  switch (p.type) {
    case "message.delta":
    case "raw":
      return null;
    case "message.user":
      return `${seq} ${fmt.bold("you")}  ${clip(s("text"), 400)}`;
    case "message.assistant":
      return `${seq} ${fmt.cyan("agent")} ${clip(s("text"), 400)}`;
    case "thinking":
      return `${seq} ${fmt.dim(`thinking ${clip(s("text"), 80)}`)}`;
    case "tool.started":
      return `${seq} ${fmt.yellow("tool")}  ${s("name")} ${fmt.dim(clip(JSON.stringify(p["input"] ?? ""), 80))}`;
    case "tool.completed":
      return `${seq} ${fmt.dim(`  ↳ ${p["ok"] === false ? "error " : ""}${clip(s("output"), 100)}`)}`;
    case "permission.requested":
      return `${seq} ${fmt.yellow("asks")}  ${clip(s("summary"))} ${fmt.dim(`[${s("request_id")}]`)}`;
    case "permission.resolved":
      return `${seq} ${fmt.dim(`  ↳ ${s("decision")}${p["by"] ? ` by ${s("by")}` : ""}`)}`;
    case "status.changed":
      return `${seq} ${fmt.dim("status")} ${statusColor(s("status"))}${p["reason"] ? fmt.dim(` ${clip(s("reason"), 80)}`) : ""}`;
    case "run.started":
      return `${seq} ${fmt.dim(`run started (${s("run_kind")} over ${s("transport")})`)}`;
    case "run.ended":
      return `${seq} ${fmt.dim(`run ended: ${s("outcome")}${p["error"] ? ` — ${clip(s("error"), 80)}` : ""}`)}`;
    case "transport.handoff":
      return `${seq} ${fmt.dim(`handoff ${s("from")} → ${s("to")}`)}`;
    case "usage": {
      const u = (p["usage"] ?? {}) as Json;
      return `${seq} ${fmt.dim(`usage in ${u["input_tokens"] ?? 0} out ${u["output_tokens"] ?? 0}`)}`;
    }
    case "error":
      return `${seq} ${fmt.red("error")} ${clip(s("message"), 200)}`;
    case "terminal.output":
      return `${seq} ${fmt.dim(clip(s("text"), 200))}`;
    default:
      return `${seq} ${fmt.dim(p.type)}`;
  }
}

function wsUrl(base: string, path: string): string {
  return `${base.replace(/^http/, "ws")}${path}`;
}

// ---- session ---------------------------------------------------------------------

function sessionUsage(): never {
  console.error("Usage:");
  console.error("  konductor session list [--status <a,b>]");
  console.error("  konductor session show <id>");
  console.error("  konductor session tail <id> [--after <seq>] [--follow]");
  console.error("  konductor session send <id> <message>");
  console.error("  konductor session resume <id> [--prompt <text>]");
  console.error("  konductor session fork <id> --seq <n> [--title <t>] [--prompt <text>] [--no-start]");
  console.error("  konductor session attach <id>");
  console.error("  konductor session handback <id>");
  console.error("  konductor session stop <id>");
  console.error("  konductor session archive <id>");
  console.error("  (all accept --remote <name> and --project <id>)");
  process.exit(1);
}

type SessionRow = { id: string; title: string; status: string; transport: string; updated_at: string; usage: Json | null; active_run_id: string | null };

function printSession(session: SessionRow): void {
  console.log(`${fmt.bold(session.title)} ${fmt.dim(session.id)}`);
  console.log(`  ${fmt.dim("status:")}    ${statusColor(session.status)}`);
  console.log(`  ${fmt.dim("transport:")} ${session.transport}`);
}

async function tail(c: Client, id: string, args: string[]): Promise<void> {
  const after = Number.parseInt(parseFlag(args, "--after") ?? "0", 10) || 0;
  if (!args.includes("--follow") && !args.includes("-f")) {
    const events = await call<Array<{ seq: number; payload: Json }>>(c, "GET", `/sessions/${encodeURIComponent(id)}/events?after=${after}`);
    for (const event of events) {
      const line = describeEvent(event);
      if (line) console.log(line);
    }
    return;
  }
  const socket = new WebSocket(wsUrl(c.base, `/sessions/${encodeURIComponent(id)}/stream?after=${after}`), { headers: c.headers } as never);
  await new Promise<void>((resolve) => {
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data)) as { events?: Array<{ seq: number; payload: Json }>; session?: SessionRow };
      for (const event of data.events ?? []) {
        const line = describeEvent(event);
        if (line) console.log(line);
      }
      if (data.session && (data.session.status === "archived")) socket.close();
    };
    socket.onclose = () => resolve();
    socket.onerror = () => resolve();
  });
}

/**
 * Take the session over in a terminal. Locally this is a plain `tmux attach`; on
 * a remote it is the host's takeover WebSocket in raw mode (Ctrl-] detaches).
 */
async function attach(c: Client, id: string): Promise<void> {
  const result = await call<{ run: { id: string; slug: string }; attach_command: string }>(c, "POST", `/sessions/${encodeURIComponent(id)}/takeover`, {});
  if (!c.remote) {
    console.log(`${fmt.dim("attaching — detach with Ctrl-b d, then")} konductor session handback ${id}\n`);
    const proc = Bun.spawn(["sh", "-c", result.attach_command], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    process.exit(await proc.exited);
  }
  console.log(`${fmt.dim("attached to")} ${result.run.slug} ${fmt.dim("— detach with Ctrl-], then")} konductor session handback ${id} --remote ${c.remote}\n`);
  const socket = new WebSocket(wsUrl(c.base, `/runs/${encodeURIComponent(result.run.id)}/attach`), { headers: c.headers } as never);
  const stdin = process.stdin;
  await new Promise<void>((resolve) => {
    const done = () => {
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      resolve();
    };
    socket.onopen = () => {
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", (chunk: Buffer) => {
        if (chunk.includes(0x1d)) {
          socket.close();
          return;
        }
        socket.send(chunk);
      });
    };
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data)) as { type?: string; screen?: string | null };
      if ((data.type === "screen" || data.type === "snapshot") && typeof data.screen === "string") {
        process.stdout.write(`\x1b[H\x1b[2J${data.screen}`);
      }
    };
    socket.onclose = done;
    socket.onerror = done;
  });
  console.log();
}

export async function runSession(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const [sub, ...rest] = args;
  const [id, ...more] = positionals(rest, ["--follow", "-f", "--no-start"]);
  const need = () => {
    if (!id) sessionUsage();
    return encodeURIComponent(id);
  };
  if (!sub) sessionUsage();
  const c = await client(cwd, rest);
  switch (sub) {
    case "list":
    case "ls": {
      const status = parseFlag(rest, "--status");
      const sessions = await call<SessionRow[]>(c, "GET", `/projects/${project(c)}/sessions${status ? `?status=${encodeURIComponent(status)}` : ""}`);
      if (sessions.length === 0) {
        console.log(fmt.dim("No sessions."));
        return;
      }
      console.log(table(
        sessions.map((s) => [fmt.dim(s.id), statusColor(s.status), s.transport, clip(s.title, 60), relativeTime(s.updated_at)]),
        ["session", "status", "transport", "title", "updated"],
      ));
      return;
    }
    case "show": {
      const detail = await call<{ session: SessionRow & Json; runs: Array<Json>; environment: Json | null; pending_permissions: Array<Json> }>(c, "GET", `/sessions/${need()}`);
      printSession(detail.session);
      const usage = detail.session.usage as Json | null;
      if (usage) console.log(`  ${fmt.dim("usage:")}     in ${usage["input_tokens"]} out ${usage["output_tokens"]}${usage["cost_usd"] != null ? ` · $${Number(usage["cost_usd"]).toFixed(4)}` : ""}`);
      if (detail.environment) console.log(`  ${fmt.dim("env:")}       ${detail.environment["kind"]} ${fmt.dim(String(detail.environment["id"]))} ${detail.environment["state"]}`);
      for (const run of detail.runs) {
        console.log(`  ${fmt.dim("run:")}       ${run["id"]} ${run["run_kind"]} ${run["transport"]} ${run["status"]}`);
      }
      for (const request of detail.pending_permissions) {
        console.log(`  ${fmt.yellow("waiting:")}   ${clip(String(request["summary"]))} ${fmt.dim(`[${request["request_id"]}]`)}`);
      }
      return;
    }
    case "tail":
    case "events":
      need();
      return tail(c, id!, rest);
    case "send": {
      const text = more.join(" ").trim();
      if (!text) sessionUsage();
      const session = await call<SessionRow>(c, "POST", `/sessions/${need()}/messages`, { text });
      console.log(`${fmt.green("✓")} sent ${fmt.dim(`(${session.status})`)}`);
      return;
    }
    case "resume": {
      const session = await call<SessionRow>(c, "POST", `/sessions/${need()}/resume`, { prompt: parseFlag(rest, "--prompt") ?? null });
      console.log(`${fmt.green("✓")} resumed ${session.id} ${fmt.dim(`(${session.status})`)}`);
      return;
    }
    case "fork": {
      const seq = Number(parseFlag(rest, "--seq"));
      if (!Number.isInteger(seq)) fail("Pass the fork point with --seq <n>.");
      const session = await call<SessionRow>(c, "POST", `/sessions/${need()}/fork`, {
        seq,
        title: parseFlag(rest, "--title"),
        prompt: parseFlag(rest, "--prompt"),
        start: !rest.includes("--no-start"),
      });
      console.log(`${fmt.green("✓")} forked ${fmt.bold(session.id)} ${fmt.dim(`(${session.status})`)}`);
      return;
    }
    case "attach":
    case "takeover":
      need();
      return attach(c, id!);
    case "handback": {
      const session = await call<SessionRow>(c, "POST", `/sessions/${need()}/handback`, {});
      console.log(`${fmt.green("✓")} handed back ${fmt.dim(`(${session.transport}, ${session.status})`)}`);
      return;
    }
    case "stop":
    case "interrupt":
    case "archive": {
      const session = await call<SessionRow>(c, "POST", `/sessions/${need()}/${sub}`, {});
      console.log(`${fmt.green("✓")} ${sub === "stop" ? "stopped" : sub === "interrupt" ? "interrupted" : "archived"} ${fmt.dim(`(${session.status})`)}`);
      return;
    }
    default:
      sessionUsage();
  }
}

// ---- memory ----------------------------------------------------------------------

function memoryUsage(): never {
  console.error("Usage:");
  console.error("  konductor memory list [--status active|superseded|archived|all] [--kind <k>]");
  console.error("  konductor memory search <query>");
  console.error("  konductor memory add --kind <fact|convention|decision|gotcha|preference> --title <t> --body <b> [--tags a,b]");
  console.error("  konductor memory pin <id> [--off]");
  console.error("  konductor memory archive <id>");
  console.error("  konductor memory consolidate");
  process.exit(1);
}

type MemoryRow = { id: string; kind: string; title: string; body: string; pinned: boolean; status: string; tags: string[] };

function printMemory(entries: MemoryRow[]): void {
  if (entries.length === 0) {
    console.log(fmt.dim("No entries."));
    return;
  }
  console.log(table(
    entries.map((e) => [fmt.dim(e.id), `${e.pinned ? "pinned " : ""}${e.kind}`, clip(`${e.title}: ${e.body}`, 80), e.status === "active" ? "" : fmt.dim(e.status)]),
    ["id", "kind", "entry", ""],
  ));
}

export async function runMemory(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const [sub, ...rest] = args;
  if (!sub) memoryUsage();
  const words = positionals(rest, ["--off"]);
  const c = await client(cwd, rest);
  const base = `/projects/${project(c)}/memory`;
  switch (sub) {
    case "list":
    case "ls": {
      const params = new URLSearchParams();
      const status = parseFlag(rest, "--status");
      const kind = parseFlag(rest, "--kind");
      if (status) params.set("status", status);
      if (kind) params.set("kinds", kind);
      printMemory(await call<MemoryRow[]>(c, "GET", `${base}${params.size ? `?${params}` : ""}`));
      return;
    }
    case "search": {
      const q = words.join(" ").trim();
      if (!q) memoryUsage();
      printMemory(await call<MemoryRow[]>(c, "GET", `${base}?q=${encodeURIComponent(q)}`));
      return;
    }
    case "add": {
      const tags = parseFlag(rest, "--tags");
      const entry = await call<MemoryRow>(c, "POST", base, {
        kind: parseFlag(rest, "--kind") ?? "fact",
        title: parseFlag(rest, "--title"),
        body: parseFlag(rest, "--body"),
        ...(tags ? { tags: tags.split(",").map((t) => t.trim()).filter(Boolean) } : {}),
      });
      console.log(`${fmt.green("✓")} ${entry.id}`);
      return;
    }
    case "pin": {
      const [id] = words;
      if (!id) memoryUsage();
      const entry = await call<MemoryRow>(c, "PATCH", `${base}/${encodeURIComponent(id)}`, { pinned: !rest.includes("--off") });
      console.log(`${fmt.green("✓")} ${entry.pinned ? "pinned" : "unpinned"} ${entry.id}`);
      return;
    }
    case "archive": {
      const [id] = words;
      if (!id) memoryUsage();
      await call(c, "POST", `${base}/${encodeURIComponent(id)}/archive`, {});
      console.log(`${fmt.green("✓")} archived ${id}`);
      return;
    }
    case "consolidate": {
      const result = await call<{ digest: { version: number } | null; archived: number; merged: number; session_id: string | null }>(c, "POST", `${base}/consolidate`, {});
      console.log(`${fmt.green("✓")} expired ${result.archived}, merged ${result.merged}${
        result.session_id ? `; model pass running in session ${result.session_id}` : result.digest ? `; digest v${result.digest.version}` : ""
      }`);
      return;
    }
    default:
      memoryUsage();
  }
}

// ---- environments ----------------------------------------------------------------

export async function runEnv(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const [sub, ...rest] = args;
  if (sub !== "list" && sub !== "ls" && sub !== "providers") {
    console.error("Usage:");
    console.error("  konductor env list");
    console.error("  konductor env providers");
    process.exit(1);
  }
  const c = await client(cwd, rest);
  if (sub === "providers") {
    const providers = await call<Array<{ kind: string; available: boolean; reason?: string }>>(c, "GET", "/environments/providers");
    console.log(table(
      providers.map((p) => [p.kind, p.available ? fmt.green("available") : fmt.dim("unavailable"), fmt.dim(p.reason ?? "")]),
      ["kind", "", ""],
    ));
    return;
  }
  const envs = await call<Array<{ id: string; kind: string; state: string; workdir: string | null; updated_at: string }>>(c, "GET", `/projects/${project(c)}/environments`);
  if (envs.length === 0) {
    console.log(fmt.dim("No environments."));
    return;
  }
  console.log(table(
    envs.map((e) => [fmt.dim(e.id), e.kind, e.state, e.workdir ?? "-", relativeTime(e.updated_at)]),
    ["environment", "kind", "state", "workdir", "updated"],
  ));
}
