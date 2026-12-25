import { afterAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectProcess } from "./process.js";
import { EnvironmentUnreachableError } from "./types.js";
import {
  createFleetProvider,
  fleetProcess,
  placementReasons,
  type FleetTask,
  type ProcessCall,
  type ProcessInputMessage,
  type ProcessOutputMessage,
  type RulerApi,
} from "./fleet.js";
import { context, settings, tempRepo } from "./test-helpers.js";

/** A Ruler.Process call that runs `cat`-like logic: echoes stdin, exits on close. */
function echoCall(): ProcessCall & { inputs: ProcessInputMessage[] } {
  const listeners: Array<(m: ProcessOutputMessage) => void> = [];
  const ends: Array<(e: Error | null) => void> = [];
  const emit = (m: ProcessOutputMessage) => queueMicrotask(() => listeners.forEach((l) => l(m)));
  const inputs: ProcessInputMessage[] = [];
  return {
    inputs,
    write(message) {
      inputs.push(message);
      if ("start" in message) emit({ output: "started", started: { process_id: "p_1", pid: 42 } });
      if ("stdin" in message) emit({ output: "stdout", stdout: message.stdin });
      if ("close_stdin" in message) emit({ output: "exited", exited: { code: 0, error: "" } });
      if ("signal" in message) emit({ output: "exited", exited: { code: null, error: "" } });
    },
    onMessage: (l) => listeners.push(l),
    onEnd: (l) => ends.push(l),
    cancel: () => ends.forEach((l) => l(null)),
  };
}

function fakeRuler(states: FleetTask[]): RulerApi & { submitted: unknown[]; cancelled: string[] } {
  let i = 0;
  const submitted: unknown[] = [];
  const cancelled: string[] = [];
  return {
    submitted,
    cancelled,
    async submitWorkspace(request) {
      submitted.push(request);
      return states[0]!;
    },
    async getTask() {
      i = Math.min(i + 1, states.length - 1);
      return states[i]!;
    },
    async cancelTask(id) {
      cancelled.push(id);
    },
    async status() {
      return { nodes_online: 1, nodes_total: 1 };
    },
    process: echoCall,
    close() {},
  };
}

const task = (state: string, extra: Partial<FleetTask> = {}): FleetTask => ({ id: "t_1", state, node_id: "", workdir: "", ...extra });

describe("fleet process bridge", () => {
  test("stdin goes up, output and the exit come back", async () => {
    const call = echoCall();
    const proc = fleetProcess(call, { task_id: "t_1", argv: ["cat"], cwd: "", env: {} });
    const result = await collectProcess(proc, undefined, "hello");
    expect(result).toEqual({ code: 0, stdout: "hello", stderr: "" });
    expect(proc.pid).toBe(42);
    expect(call.inputs[0]).toEqual({ start: { task_id: "t_1", argv: ["cat"], cwd: "", env: {} } });
    expect(call.inputs.at(-1)).toEqual({ close_stdin: true });
  });

  test("kill sends the signal by name and a killed process has no code", async () => {
    const call = echoCall();
    const proc = fleetProcess(call, { task_id: "t_1", argv: ["sleep", "9"], cwd: "", env: {} });
    proc.kill("SIGINT");
    expect(await proc.exited).toBeNull();
    expect(call.inputs.at(-1)).toEqual({ signal: "INT" });
  });

  test("a stream that fails ends the process with the reason on stderr", async () => {
    let fail!: (e: Error | null) => void;
    const call: ProcessCall = { write() {}, onMessage() {}, onEnd: (l) => (fail = l), cancel() {} };
    const proc = fleetProcess(call, { task_id: "t_1", argv: ["x"], cwd: "", env: {} });
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    fail(new Error("The fleet's ruler is not reachable"));
    expect(await proc.exited).toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(stderr).toContain("not reachable");
  });
});

describe("fleet provider", () => {
  test("waits for a machine to check the branch out, then runs there", async () => {
    const ruler = fakeRuler([
      task("TASK_STATE_QUEUED"),
      task("TASK_STATE_PLACED", { node_id: "n_a" }),
      task("TASK_STATE_RUNNING", { node_id: "n_a", workdir: "/w/tasks/t_1" }),
    ]);
    const provider = createFleetProvider({ connect: async () => ruler, pollMs: 1 });
    const logs: string[] = [];
    const ctx = context({
      session_id: "ses_1",
      repo_remote_url: "https://github.com/a/b.git",
      settings: settings({ fleet: { enabled: true, ruler_url: "https://r:7443", certs_dir: "/c", needs: ["claude-code"], expected_minutes: 45, allow_shared: false } }),
      onLog: (line) => logs.push(line),
    });
    const handle = await provider.provision(ctx);
    expect(handle.external_id).toBe("t_1");
    expect(handle.workdir).toBe("/w/tasks/t_1");
    expect(ruler.submitted[0]).toMatchObject({ client_session_id: "ses_1", repo: "https://github.com/a/b.git", needs: ["claude-code"], expected_minutes: 45, resumable: false });
    expect(logs.some((l) => l.includes("Placed on n_a"))).toBe(true);
    expect((await handle.exec(["echo"])).code).toBe(0);
    await handle.destroy();
    expect(ruler.cancelled).toEqual(["t_1"]);
  });

  test("gives up with the ruler's reasons when no machine takes it", async () => {
    const waiting = task("TASK_STATE_QUEUED", { placement: { candidates: [{ node_id: "n_a", excluded: "missing gpu" }] } });
    const ruler = fakeRuler([waiting]);
    const provider = createFleetProvider({ connect: async () => ruler, pollMs: 1, placementTimeoutMs: 5 });
    const ctx = context({ repo_remote_url: "https://x/y.git", settings: settings({ fleet: { enabled: true, ruler_url: "https://r:7443" } }) });
    await expect(provider.provision(ctx)).rejects.toThrow("n_a: missing gpu");
    expect(ruler.cancelled).toEqual(["t_1"]);
    expect(placementReasons(task("TASK_STATE_QUEUED"))).toBe("no machine is attached");
  });

  test("an environment on an offline machine is kept, and can still be removed", async () => {
    const at = { node_id: "n_a", workdir: "/w/tasks/t_1" };
    const ruler = fakeRuler([task("TASK_STATE_RUNNING", at), task("TASK_STATE_UNREACHABLE", at), task("TASK_STATE_UNREACHABLE", at), task("TASK_STATE_RUNNING", at)]);
    const provider = createFleetProvider({ connect: async () => ruler });
    const ctx = { ...context({ settings: settings({ fleet: { enabled: true, ruler_url: "https://r:7443" } }) }), external_id: "t_1", workdir: at.workdir };
    const error = await provider.reattach(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(EnvironmentUnreachableError);
    expect(error.message).toContain("n_a is offline");
    expect(await error.handle.status()).toBe("suspended");
    expect((await provider.reattach(ctx)).external_id).toBe("t_1");
    await error.handle.destroy();
    expect(ruler.cancelled).toEqual(["t_1"]);
  });

  test("is unavailable until turned on and pointed at a ruler", async () => {
    const provider = createFleetProvider({ connect: async () => fakeRuler([task("TASK_STATE_QUEUED")]) });
    const secrets = async () => null;
    expect((await provider.available(settings(), secrets)).ok).toBe(false);
    expect((await provider.available(settings({ fleet: { enabled: true } }), secrets)).reason).toContain("ruler URL");
    expect((await provider.available(settings({ fleet: { enabled: true, ruler_url: "https://r:7443" } }), secrets)).ok).toBe(true);
  });
});

/*
 * Against a real ruler and node over mutual TLS. Set ORCH_BIN to the orchestrator's
 * target/debug folder to run it.
 */
const bin = process.env.ORCH_BIN;
const real = bin && existsSync(join(bin, "orch-ruler")) ? describe : describe.skip;
real("fleet provider against a real ruler and node", () => {
  const children: ChildProcess[] = [];
  const home = mkdtempSync(join(tmpdir(), "konductor-fleet-"));
  afterAll(() => {
    for (const child of children) child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  });

  test("provisions on the node, runs a process with stdin, and cleans up", async () => {
    const port = 17_600 + Math.floor(Math.random() * 300);
    const run = (args: string[], env: Record<string, string> = {}) => spawnSync(join(bin!, args[0]!), args.slice(1), { env: { ...process.env, ...env }, encoding: "utf8" });
    children.push(spawn(join(bin!, "orch-ruler"), ["--home", join(home, "ruler"), "serve", "--listen", `127.0.0.1:${port}`], { stdio: "ignore" }));
    await new Promise((r) => setTimeout(r, 800));
    expect(run(["orch-ruler", "--home", join(home, "ruler"), "operator", "konductor", "--out", join(home, "certs")]).status).toBe(0);
    const cli = { ORCH_CLI_CONFIG: join(home, "cli.json") };
    expect(run(["orch", "login", "--ruler", `https://localhost:${port}`, "--certs", join(home, "certs")], cli).status).toBe(0);
    const bundle = JSON.parse(run(["orch", "--json", "token", "create"], cli).stdout).bundle as string;
    expect(run(["orch-node", "--home", join(home, "node"), "join", bundle, "--name", "box"]).status).toBe(0);
    children.push(spawn(join(bin!, "orch-node"), ["--home", join(home, "node"), "run"], { stdio: "ignore" }));

    const repo = tempRepo();
    try {
      const fleet = { enabled: true, ruler_url: `https://localhost:${port}`, certs_dir: join(home, "certs") };
      const provider = createFleetProvider({ pollMs: 200, placementTimeoutMs: 30_000 });
      let available = await provider.available(settings({ fleet }), async () => null);
      for (let i = 0; i < 20 && !available.ok; i++) {
        await new Promise((r) => setTimeout(r, 250));
        available = await provider.available(settings({ fleet }), async () => null);
      }
      expect(available).toEqual({ ok: true });
      const handle = await provider.provision(context({ session_id: "ses_real", repo_remote_url: repo.remote, settings: settings({ fleet }) }));
      expect(existsSync(join(handle.workdir, "README.md"))).toBe(true);

      const echoed = await collectProcess(handle.spawn(["cat"], {}), 10_000, "over the fleet");
      expect(echoed).toEqual({ code: 0, stdout: "over the fleet", stderr: "" });
      const branch = await handle.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"]);
      expect(branch.stdout.trim()).toMatch(/^konductor\//);
      const outside = await handle.exec(["pwd"], { cwd: "../.." });
      expect(outside.stderr).toContain("CWD_OUTSIDE_WORKSPACE");

      await handle.destroy();
      for (let i = 0; i < 40 && (await handle.status()) !== "destroyed"; i++) await new Promise((r) => setTimeout(r, 100));
      expect(await handle.status()).toBe("destroyed");
      for (let i = 0; i < 40 && existsSync(handle.workdir); i++) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(handle.workdir)).toBe(false);
    } finally {
      repo.cleanup();
    }
  }, 60_000);
});
