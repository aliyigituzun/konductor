import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The session supervisor end to end against fake transport drivers and a real
 * local environment. The scenarios run in a child process with its own
 * KONDUCTOR_HOME (see test/supervisor.worker.ts); this file checks what it saw.
 */

const WORKER = fileURLToPath(new URL("./test/supervisor.worker.ts", import.meta.url));
let root: string;
let out: Record<string, Record<string, unknown> | string>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-supervisor-"));
  const home = join(root, "home");
  await mkdir(home);
  const proc = Bun.spawn([process.execPath, "run", WORKER], {
    env: { ...process.env, KONDUCTOR_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`worker failed (${code}): ${stderr}`);
  out = JSON.parse(stdout.trim().split("\n").at(-1)!);
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("session supervisor", () => {
  test("launch persists events, folds status, and records the environment", () => {
    expect(out["launch"]).toMatchObject({
      transport: "claude_agent_sdk",
      run_kind: "launch",
      title: "Greeting",
      usage_in: 10,
      harness: true,
      environment: "local",
      agent_status: "idle",
      konductor_env: true,
      brief_preamble: true,
      brief_no_pack: true,
    });
    const types = (out["launch"] as { types: string[] }).types;
    expect(types.slice(0, 3)).toEqual(["session.created", "run.started", "message.user"]);
    // Consecutive deltas of one message are coalesced into one event.
    expect(types.filter((type) => type === "message.delta")).toHaveLength(1);
  });

  test("an environment on an offline fleet machine is waited for, not replaced", () => {
    expect(out["fleet_offline"]).toEqual({
      code: "ENVIRONMENT_UNREACHABLE", status: 503, state: "ready", noted: true,
      same: true, cleared: null, submitted: 1, removed: "destroyed", cancelled: ["t_1"],
    });
  });

  test("a successful git push is logged by the host with commits and the prompting user", () => {
    expect(out["push"]).toEqual({ count: 1, message: "Pushed main (OLD..NEW): NEW Fix login for carol.", agent: "konductor-host" });
  });

  test("a permission request round-trips through the native route", () => {
    expect(out["permission"]).toEqual({ pending: 1, answered: 200, by: "alice", decision: "allow", missing: 404 });
  });

  test("stop finalizes the run; resume passes the usage baseline and harness id", () => {
    expect(out["stop"]).toEqual({ session: "done", run: "stopped", ended: true });
    expect(out["resume"]).toEqual({ run_kind: "resume", baseline_in: 10, baseline_matches: true, harness: true, runs: ["launch", "resume"] });
  });

  test("fork keeps ancestry; mid-log forks are primed, end-of-log forks are native", () => {
    expect(out["fork"]).toMatchObject({
      forked_from: true,
      inherited: true,
      transcript_primed: true,
      transcript_fork_flag: false,
      native_flag: true,
      native_harness: true,
      own_environment: true,
    });
  });

  test("takeover hands off to tmux with the takeover argv; handback resumes structured", () => {
    expect(out["takeover"]).toMatchObject({
      run_kind: "takeover",
      slug: true,
      handoffs: ["claude_agent_sdk>tmux", "tmux>claude_agent_sdk"],
      handback_kind: "handback",
      handback_resume: true,
      transport: "claude_agent_sdk",
    });
    expect((out["takeover"] as { argv: string[] }).argv[0]).toBe("--resume");
    expect((out["takeover"] as { terminal_ws: string }).terminal_ws).toMatch(/^\/hostws\/runs\/.+\/attach$/);
  });

  test("reading the takeover starts nothing, and a second takeover returns the same window", () => {
    expect(out["attach"]).toMatchObject({
      ready: { state: "ready", attach: null, untouched: true },
      target: { kind: "local", environment: "local", containerized: false },
      command: "tmux attach-session -t '=konductor' \\; select-window -t @1",
      legacy_command: "tmux attach-session -t '=konductor' \\; select-window -t @1",
      same_run: true,
      windows_opened: 1,
    });
    const { target, hostname } = out["attach"] as { target: { hostname: string }; hostname: string };
    expect(target.hostname).toBe(hostname);
  });

  test("an SSH command needs a saved address, and the container's name when the host runs in one", () => {
    const attach = out["attach"] as Record<string, Record<string, unknown> | string>;
    expect(attach["no_ssh"]).toEqual({ state: "active", ssh_command: null, problem: "not_configured" });
    const ssh = attach["ssh"] as { kind: string; command: string };
    expect(ssh.kind).toBe("remote");
    expect(ssh.command).toMatch(/^ssh -t -p 2222 dev@agent-host '\S*tmux attach-session -t "=konductor" \\; select-window -t @1'$/);
    expect(attach["unnamed"]).toEqual({ command: null, problem: "container_unnamed" });
    expect(attach["named"] as string).toMatch(/^ssh -t agent-host 'docker exec -it konductor-1 \S*tmux attach-session /);
  });

  test("a closed terminal is reported instead of a dead command", () => {
    expect((out["attach"] as { stale: unknown }).stale).toEqual({ state: "unavailable", attach: null, post: 409, code: "TAKEOVER_TARGET_GONE" });
  });

  test("a sandbox refuses takeover with a reason and opens no terminal", () => {
    expect(out["sandbox"]).toEqual({
      state: "unavailable", reason: "This agent runs in an E2B sandbox, which has no terminal to attach to.",
      kind: "environment", post: 400, code: "TAKEOVER_UNSUPPORTED", opened: 0,
    });
  });

  test("a run that ends on its own is finalized", () => {
    expect(out["finalize"]).toEqual({ session: "done", active: null, exit: 0 });
  });

  test("profile limits reach the transport, are recorded with their enforcement, and the session cap holds", () => {
    expect(out["policy"]).toEqual({
      effort: "high",
      limits: { max_budget_usd: 2, max_turns: 7 },
      budget_enforcement: "native",
      turn_enforcement: "native",
      kickoff: true,
      refused: "CONCURRENCY_LIMIT_REACHED",
      bad_limit: "RUN_LIMITS_INVALID",
    });
  });

  test("remote environment kinds are refused without a public URL", () => {
    expect(out["remote"]).toBe("PUBLIC_URL_REQUIRED");
  });

  test("a launch can work in another project repository, and the brief says which", () => {
    expect(out["repos"]).toEqual({ session: "api", spec: "api", workdir_is_api: true, brief: true, missing: "REPOSITORY_NOT_FOUND" });
  });

  test("archive destroys the environment", () => {
    expect(out["archive"]).toEqual({ status: "archived", environment: "destroyed" });
  });

  test("deterministic consolidation expires, merges, never touches pinned, and writes a digest", () => {
    expect(out["consolidate"]).toEqual({
      archived: 1, merged: 1, session: null, version: 1, pinned_first: true, covers: 2, active: 2, pinned_kept: true,
    });
  });

  test("a structured run orphaned by a host restart leaves its session suspended", () => {
    expect(out["adopt"]).toEqual({ session: "suspended", run: "failed", error: true });
  });
});
