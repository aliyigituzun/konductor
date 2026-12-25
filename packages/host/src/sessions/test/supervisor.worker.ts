/**
 * Supervisor scenarios against fake transport drivers and a real local
 * environment. Runs in a child process with an isolated KONDUCTOR_HOME (the store
 * binds it at import) and prints one JSON object of observations.
 */
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as store from "@konductor/store";
import { hostname } from "node:os";
import type { AgentHandle } from "@konductor/schema";
import { CLAUDE_AGENT_SDK_CAPABILITIES, TmuxTransport, TmuxTransportDriver, type StartSpec } from "@konductor/agents";
import { createEnvironmentRegistry } from "@konductor/environments";
import { EnvironmentManager } from "../environments.js";
import { SessionSupervisor } from "../supervisor.js";
import { createHostRoutes } from "../routes.js";
import { MemoryConsolidator } from "../../memory/consolidation.js";
import { FakeDriver } from "./fake-driver.js";

const home = process.env["KONDUCTOR_HOME"]!;
const repo = join(home, "..", "repo");
await mkdir(repo, { recursive: true });
await writeFile(join(repo, "README.md"), "# Demo\n");
for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.email=t@e.com", "-c", "user.name=t", "commit", "-q", "-m", "seed"]]) {
  await Bun.spawn(["git", "-C", repo, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
}
const config = store.normalizeConfig({ project_id: "demo", project_name: "Demo" });
config.agents!.default_profile = "claude";
config.agents!.profiles.push({
  id: "claude", title: "Claude", adapter: "claude_code", provider: "anthropic", args: [], binary: "sh",
  worktree: false, default_mcp: false, default_working_dir: "project_root", default_env: {},
} as never);
await store.writeConfig(repo, config);
const paths = store.repoLocal(repo);
await store.upsertProject({
  id: "demo", name: "Demo", repo_path: repo, last_sync: null, status_path: paths.currentStatus,
  telemetry_path: paths.latestTelemetry, history_dir: paths.historyDir, initialized_at: new Date().toISOString(), active_run_count: 0,
});

const sdk = new FakeDriver("claude_agent_sdk", CLAUDE_AGENT_SDK_CAPABILITIES);
/** tmux without a tmux server: every window opens, and stays until `closed`. */
class FakeTmux extends TmuxTransport {
  readonly started: StartSpec[] = [];
  closed = false;
  override async start(spec: StartSpec): Promise<AgentHandle> {
    this.started.push(spec);
    this.closed = false;
    return { slug: spec.slug, run_id: spec.run_id, session_name: spec.session, window_id: `@${this.started.length}`, pane_id: `%${this.started.length}` };
  }
  override async attachable(handle: AgentHandle) { return this.closed ? null : handle; }
  override async status() { return { status: "working" as const, reason: "", matched: null, exit_code: null }; }
  override async read() { return ""; }
  override async alive() { return !this.closed; }
  override async stop() { this.closed = true; }
}
const fakeTmux = new FakeTmux();
const tmux = new TmuxTransportDriver({ tmuxSession: "konductor", transport: fakeTmux });
let inContainer = false;
const environments = new EnvironmentManager(createEnvironmentRegistry());
const supervisor = new SessionSupervisor({
  drivers: { claude_agent_sdk: sdk, tmux },
  environments,
  hostPort: 1,
  cliScript: "/dev/null",
  flushMs: 2,
  tmuxAvailable: async () => true,
  containerized: () => inContainer,
});
const routes = createHostRoutes({
  supervisor,
  environments,
  consolidator: new MemoryConsolidator(null),
  json: (data, status = 200) => Response.json(data, { status }),
  jsonError: (error) => Response.json({ error: String(error), code: (error as { code?: string }).code }, { status: (error as { status?: number }).status ?? 500 }),
});
const request = async (method: string, path: string, body?: unknown) => {
  const url = new URL(`http://host${path}`);
  const res = await routes.handle(new Request(url.href, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), url);
  return { status: res!.status, json: await res!.json() as Record<string, unknown> };
};

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const status = async (id: string) => (await store.getSession(id))?.status;
const types = async (id: string) => (await store.listEvents(id)).map((event) => event.payload.type);

const out: Record<string, unknown> = {};

// ---- launch → events → status ----
const { session, run } = await supervisor.launch("demo", { prompt: "hello", title: "Greeting" });
await until(async () => (await status(session.id)) === "idle", "idle after launch");
const afterLaunch = await store.getSession(session.id);
out.launch = {
  transport: run.transport,
  run_kind: run.run_kind,
  run_session: run.session_id,
  title: afterLaunch?.title,
  usage_in: afterLaunch?.usage?.input_tokens,
  harness: afterLaunch?.harness_session_id === sdk.started[0]!.harnessSessionId,
  types: await types(session.id),
  environment: (await store.getEnvironment(afterLaunch!.environment_id!))?.kind,
  agent_status: (await store.readGlobalRunSummary(run.id))?.agent_status,
  brief_has_memory_hint: sdk.started[0]!.spec.initial_prompt?.includes("hello") ?? false,
  konductor_env: sdk.started[0]!.spec.env["KONDUCTOR_SESSION_ID"] === session.id,
  brief_preamble: sdk.started[0]!.spec.initial_prompt?.startsWith("You are working inside Konductor") ?? false,
  brief_no_pack: !(sdk.started[0]!.spec.initial_prompt?.includes("## Prompt Pack") ?? true),
};

// ---- permission round-trip through the native route ----
await supervisor.send(session.id, "ask", "bob");
await until(async () => (await status(session.id)) === "blocked", "blocked");
const detail = await request("GET", `/sessions/${session.id}`);
const pending = detail.json["pending_permissions"] as Array<{ request_id: string; seq: number }>;
const answered = await request("POST", `/sessions/${session.id}/permissions/${pending[0]!.request_id}`, { decision: "allow", by: "alice" });
await until(async () => (await status(session.id)) === "idle", "idle after permission");
const resolved = (await store.listEvents(session.id, { types: ["permission.resolved"] }))[0]?.payload as { by: string; decision: string };
const missing = await request("POST", `/sessions/${session.id}/permissions/nope`, { decision: "allow" });
out.permission = { pending: pending.length, answered: answered.status, by: resolved.by, decision: resolved.decision, missing: missing.status };

// ---- stop, then resume with a usage baseline ----
const usageBeforeResume = (await store.getSession(session.id))!.usage;
await supervisor.stop(session.id);
const stopped = await store.readGlobalRunSummary(run.id);
out.stop = { session: await status(session.id), run: stopped?.status, ended: stopped?.ended_at !== null };
await supervisor.resume(session.id, { prompt: "again" });
await until(async () => (await status(session.id)) === "idle", "idle after resume");
const resumed = sdk.started[1]!.spec;
out.resume = {
  run_kind: resumed.run_kind,
  baseline_in: resumed.usage_baseline?.input_tokens,
  baseline_matches: JSON.stringify(resumed.usage_baseline) === JSON.stringify(usageBeforeResume),
  harness: resumed.resume_harness_session_id === sdk.started[0]!.harnessSessionId,
  runs: (await store.listRunsForSession(session.id)).map((item) => item.run_kind).sort(),
};

// ---- fork mid-log (transcript) and at the end (native) ----
const events = await store.listEvents(session.id);
const midSeq = events.find((event) => event.payload.type === "message.assistant")!.seq;
const midFork = await supervisor.fork(session.id, { seq: midSeq, title: "Branch" });
await until(async () => (await status(midFork.id)) === "idle", "fork idle");
const ancestry = await store.listEventsWithAncestry(midFork.id);
const forkSpec = sdk.started[2]!.spec;
const endSeq = (await store.getSession(session.id))!.last_seq;
const nativeFork = await supervisor.fork(session.id, { seq: endSeq, start: true });
await until(async () => (await status(nativeFork.id)) === "idle", "native fork idle");
out.fork = {
  forked_from: midFork.forked_from?.session_id === session.id,
  inherited: ancestry.filter((event) => event.session_id === session.id).every((event) => event.seq <= midSeq),
  inherited_count: ancestry.filter((event) => event.session_id === session.id).length,
  transcript_primed: (forkSpec.initial_prompt?.includes("<transcript>") && forkSpec.initial_prompt.includes("[assistant] echo:")) ?? false,
  transcript_fork_flag: forkSpec.fork ?? false,
  native_flag: sdk.started[3]!.spec.fork,
  native_harness: sdk.started[3]!.spec.resume_harness_session_id === (await store.getSession(session.id))!.harness_session_id,
  own_environment: midFork.environment_id !== session.environment_id,
};

// ---- takeover and handback ----
const takeoverPath = `/sessions/${session.id}/takeover`;
const runsBefore = (await store.listRunsForSession(session.id)).length;
const ready = (await request("GET", takeoverPath)).json;
const untouched = (await store.listRunsForSession(session.id)).length === runsBefore && fakeTmux.started.length === 0;
const takeover = await supervisor.takeover(session.id, { by: "carol" });
await until(async () => (await store.getSession(session.id))?.transport === "tmux", "tmux takeover");
const argv = fakeTmux.started[0]!.command;
const again = (await request("POST", takeoverPath)).json as unknown as typeof takeover;
const noSsh = await supervisor.takeoverStatus(session.id);
store.writeInstanceSettings({ mode: "server", public_url: "https://k.example.com", ssh_access: { host: "agent-host", user: "dev", port: 2222, container: null } });
const withSsh = await supervisor.takeoverStatus(session.id);
inContainer = true;
const unnamed = await supervisor.takeoverStatus(session.id);
store.writeInstanceSettings({ ssh_access: { host: "agent-host", user: null, port: null, container: "konductor-1" } });
const named = await supervisor.takeoverStatus(session.id);
inContainer = false;
fakeTmux.closed = true;
const stale = await supervisor.takeoverStatus(session.id);
const stalePost = await request("POST", takeoverPath);
fakeTmux.closed = false;
store.writeInstanceSettings({ mode: "local", public_url: null, ssh_access: null });
out.attach = {
  ready: { state: ready["state"], attach: ready["attach"], untouched },
  target: (ready["target"] as { execution_host: unknown }).execution_host,
  hostname: hostname(),
  command: takeover.attach.command,
  legacy_command: takeover.attach_command,
  same_run: again.run.id === takeover.run.id && again.attach.command === takeover.attach.command,
  windows_opened: fakeTmux.started.length,
  no_ssh: { state: noSsh.state, ssh_command: noSsh.attach?.ssh_command, problem: noSsh.target.ssh_problem },
  ssh: { kind: withSsh.target.execution_host.kind, command: withSsh.attach?.ssh_command },
  unnamed: { command: unnamed.attach?.ssh_command, problem: unnamed.target.ssh_problem },
  named: named.attach?.ssh_command,
  stale: { state: stale.state, attach: stale.attach, post: stalePost.status, code: stalePost.json["code"] },
};
const back = await supervisor.handback(session.id, "carol");
await until(async () => (await store.getSession(session.id))?.transport === "claude_agent_sdk" && (await status(session.id)) === "idle", "handback idle");
const handoffs = (await store.listEvents(session.id, { types: ["transport.handoff"] })).map((event) => {
  const payload = event.payload as { from: string; to: string };
  return `${payload.from}>${payload.to}`;
});
out.takeover = {
  run_kind: takeover.run.run_kind,
  slug: typeof takeover.run.slug === "string",
  terminal_ws: takeover.terminal_ws,
  argv: argv.slice(-2),
  handoffs,
  handback_kind: sdk.started[4]!.spec.run_kind,
  handback_resume: sdk.started[4]!.spec.resume_harness_session_id === sdk.started[0]!.harnessSessionId,
  transport: back.transport,
};

// ---- a sandbox has no terminal to take over ----
{
  const environment = await store.createEnvironment({
    project_id: "demo", kind: "e2b", spec: { kind: "e2b", project_id: "demo" } as never, external_id: "sbx", workdir: "/home/user/workspace",
  });
  const sandboxed = await store.createSession({
    project_id: "demo", profile_id: "claude", adapter_id: "claude_code", title: "Sandboxed", transport: "claude_agent_sdk",
    status: "idle", environment_id: environment.id, harness_session_id: "h1",
  } as never);
  const opened = fakeTmux.started.length;
  const preview = await supervisor.takeoverStatus(sandboxed.id);
  const post = await request("POST", `/sessions/${sandboxed.id}/takeover`);
  out.sandbox = { state: preview.state, reason: preview.reason, kind: preview.target.execution_host.kind, post: post.status, code: post.json["code"], opened: fakeTmux.started.length - opened };
}

// ---- a run that ends on its own is finalized ----
const second = await supervisor.launch("demo", { prompt: "finish" });
await until(async () => (await status(second.session.id)) === "idle", "second idle");
sdk.started[5]!.finish();
await until(async () => (await store.readGlobalRunSummary(second.run.id))?.status === "succeeded", "run finalized");
// The run summary is written before the session is patched; wait for both.
await until(async () => (await store.getSession(second.session.id))?.active_run_id === null, "session released");
out.finalize = {
  session: await status(second.session.id),
  active: (await store.getSession(second.session.id))?.active_run_id,
  exit: (await store.readGlobalRunSummary(second.run.id))?.exit_code,
};

// ---- run policy and the project concurrency cap ----
{
  const live = supervisor.liveRuns().filter((item) => item.projectId === "demo").length;
  const capped = store.normalizeConfig({ ...(await store.readConfig(repo)) });
  capped.agents!.max_concurrent_sessions = live + 1;
  capped.agents!.profiles = capped.agents!.profiles.map((profile) =>
    profile.id === "claude" ? { ...profile, effort: "high", limits: { max_budget_usd: 2 } } : profile);
  await store.writeConfig(repo, capped);
  const policyLaunch = await supervisor.launch("demo", { prompt: "limited", max_turns: 7 });
  const spec = sdk.started.at(-1)!.spec;
  const summary = await store.readGlobalRunSummary(policyLaunch.run.id);
  let refused: string | undefined;
  try {
    await supervisor.launch("demo", { prompt: "one too many" });
  } catch (error) {
    refused = (error as { code?: string }).code;
  }
  let badLimit: string | undefined;
  try {
    await supervisor.launch("demo", { prompt: "bad", max_budget_usd: -1 });
  } catch (error) {
    badLimit = (error as { code?: string }).code;
  }
  out.policy = {
    effort: spec.effort,
    limits: spec.limits,
    budget_enforcement: summary?.policy?.budget_enforcement,
    turn_enforcement: summary?.policy?.turn_enforcement,
    kickoff: typeof summary?.kickoff?.estimated_tokens === "number",
    refused,
    bad_limit: badLimit,
  };
  await supervisor.stop(policyLaunch.session.id);
  const uncapped = store.normalizeConfig({ ...(await store.readConfig(repo)) });
  delete uncapped.agents!.max_concurrent_sessions;
  await store.writeConfig(repo, uncapped);
}

// ---- a successful git push in a tool call is logged by the host ----
const git = async (...args: string[]) => {
  const proc = Bun.spawn(["git", "-C", repo, "-c", "user.email=t@e.com", "-c", "user.name=t", ...args], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text.trim();
};
const before = await git("rev-parse", "--short", "HEAD");
await git("commit", "-q", "--allow-empty", "-m", "Fix login");
const after = await git("rev-parse", "--short", "HEAD");
const pushing = await supervisor.launch("demo", { prompt: "push it" });
await until(async () => (await status(pushing.session.id)) === "idle", "push session idle");
await supervisor.send(pushing.session.id, "please push", "carol");
await until(async () => (await status(pushing.session.id)) === "idle", "idle after message");
const pusher = sdk.started.at(-1)!;
pusher.push({ type: "tool.started", tool_call_id: "push-1", name: "Bash", input: { command: "git push origin main" }, paths: [] });
pusher.push({ type: "tool.completed", tool_call_id: "push-1", name: "Bash", ok: true, output: `To example.com:demo.git\n   ${before}..${after}  main -> main\n`, blob_ref: null });
pusher.push({ type: "tool.started", tool_call_id: "push-2", name: "Bash", input: { command: "git push origin stale" }, paths: [] });
pusher.push({ type: "tool.completed", tool_call_id: "push-2", name: "Bash", ok: false, output: " ! [rejected]  stale -> stale", blob_ref: null });
const pushedLine = async () => (await store.readUpdates(repo)).find((entry) => entry.run_id === pushing.run.id && entry.message.startsWith("Pushed"));
await until(async () => Boolean(await pushedLine()), "push logged");
const pushUpdates = (await store.readUpdates(repo)).filter((entry) => entry.run_id === pushing.run.id && entry.message.startsWith("Pushed"));
out.push = {
  count: pushUpdates.length,
  message: pushUpdates[0]?.message.replace(before, "OLD").replaceAll(after, "NEW"),
  agent: pushUpdates[0]?.agent,
};

// ---- remote kinds need a public URL ----
try {
  await supervisor.launch("demo", { prompt: "remote", environment_kind: "e2b" });
  out.remote = "launched";
} catch (error) {
  out.remote = (error as { code?: string }).code;
}

// ---- more than one repository ----
{
  const api = join(repo, "..", "api");
  await mkdir(api, { recursive: true });
  const withRepos = store.normalizeConfig({ ...(await store.readConfig(repo)), repositories: [{ id: "api", path: "../api", description: "Backend" }] });
  await store.writeConfig(repo, withRepos);
  const launched = await supervisor.launch("demo", { prompt: "backend work", repository_id: "api" });
  const environment = await store.getEnvironment(launched.session.environment_id!);
  let missing: string | undefined;
  try {
    await supervisor.launch("demo", { prompt: "nowhere", repository_id: "nope" });
  } catch (error) {
    missing = (error as { code?: string }).code;
  }
  const brief = sdk.started.at(-1)!.spec.initial_prompt ?? "";
  out.repos = {
    session: launched.session.repository_id,
    spec: environment?.spec.repository_id,
    workdir_is_api: environment?.workdir ? (await realpath(environment.workdir)) === (await realpath(api)) : false,
    brief: brief.includes("- api (you are working here)"),
    missing,
  };
  await supervisor.stop(launched.session.id);
  await store.writeConfig(repo, store.normalizeConfig({ ...(await store.readConfig(repo)), repositories: [] }));
}

// ---- archive ----
const archived = await supervisor.archive(second.session.id);
out.archive = {
  status: archived.status,
  environment: (await store.getEnvironment(second.session.environment_id!))?.state,
};

// ---- deterministic consolidation ----
await store.writeMemory("demo", { kind: "gotcha", title: "Port", body: "Dev server uses 5173.", tags: [], confidence: 0.9, supersedes: [] }, { author: "a" });
await store.writeMemory("demo", { kind: "gotcha", title: "port", body: "Dev server  uses 5173.", tags: ["web"], confidence: 0.9, supersedes: [] }, { author: "b" });
const pinned = await store.writeMemory("demo", { kind: "convention", title: "Bun", body: "Use bun, never npm.", tags: [], confidence: 0.5, supersedes: [] }, { author: "a" });
await store.pinMemory("demo", pinned.id, true);
await store.writeMemory("demo", { kind: "fact", title: "Old", body: "Expired fact.", tags: [], confidence: 0.5, supersedes: [], expires_at: "2020-01-01T00:00:00.000Z" } as never, { author: "a" });
const consolidated = await new MemoryConsolidator(null).consolidate("demo", repo);
const active = await store.listMemory("demo", { status: "active" });
out.consolidate = {
  archived: consolidated.archived,
  merged: consolidated.merged,
  session: consolidated.session_id,
  version: consolidated.digest?.version,
  pinned_first: consolidated.digest?.body.startsWith("### Pinned\n- Bun") ?? false,
  covers: consolidated.digest?.entry_ids.length,
  active: active.length,
  pinned_kept: active.some((entry) => entry.id === pinned.id && entry.pinned),
};

// ---- host restart: a structured run whose process died becomes suspended ----
await supervisor.shutdown();
const orphanSession = await store.createSession({ project_id: "demo", profile_id: "claude", adapter_id: "claude_code", title: "Orphan", transport: "claude_agent_sdk", status: "working" });
await store.writeRunSummary(repo, {
  ...(await store.readGlobalRunSummary(run.id))!,
  id: "run-orphan", session_id: orphanSession.id, status: "running", ended_at: null, transport: "claude_agent_sdk",
});
await store.updateSession(orphanSession.id, { active_run_id: "run-orphan" });
const restarted = new SessionSupervisor({ drivers: { claude_agent_sdk: sdk, tmux }, environments, hostPort: 1, cliScript: "/dev/null", tmuxAvailable: async () => false });
await restarted.adopt();
out.adopt = {
  session: await status(orphanSession.id),
  run: (await store.readGlobalRunSummary("run-orphan"))?.status,
  error: (await types(orphanSession.id)).includes("error"),
};

// ---- a fleet machine that is offline: its environment is kept, not replaced ----
let machine: "TASK_STATE_RUNNING" | "TASK_STATE_UNREACHABLE" = "TASK_STATE_RUNNING";
let submitted = 0;
const cancelled: string[] = [];
const fleetTask = () => ({ id: "t_1", state: machine, node_id: "n_a", workdir: "/w/tasks/t_1" });
const fleetRegistry = createEnvironmentRegistry({
  fleet: {
    connect: async () => ({
      submitWorkspace: async () => (submitted++, fleetTask()),
      getTask: async () => fleetTask(),
      cancelTask: async (id: string) => void cancelled.push(id),
      status: async () => ({ nodes_online: 1, nodes_total: 1 }),
      process: () => { throw new Error("not used"); },
      close: () => {},
    }),
  },
});
await Bun.spawn(["git", "-C", repo, "remote", "add", "origin", "https://example.invalid/demo.git"]).exited;
const fleet = await new EnvironmentManager(fleetRegistry).provision("demo", repo, { kind: "fleet" });
// A new manager has no live handle, as after a host restart.
const later = new EnvironmentManager(fleetRegistry);
machine = "TASK_STATE_UNREACHABLE";
const offline = await later.attach(fleet.record.id, repo).catch((error) => error);
const kept = await store.getEnvironment(fleet.record.id);
machine = "TASK_STATE_RUNNING";
const reattached = await later.attach(fleet.record.id, repo);
machine = "TASK_STATE_UNREACHABLE";
const removed = await new EnvironmentManager(fleetRegistry).destroy(fleet.record.id, repo);
out.fleet_offline = {
  code: offline.code, status: offline.status, state: kept?.state, noted: kept?.last_error?.includes("offline"),
  same: reattached.record.id === fleet.record.id, cleared: reattached.record.last_error, submitted, removed: removed?.state, cancelled,
};

console.log(JSON.stringify(out));
process.exit(0);
