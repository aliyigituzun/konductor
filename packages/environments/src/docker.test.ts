import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { assertSafeMount, containerName, createDockerProvider, dockerRunArgs, DOCKER_WORKDIR } from "./docker.js";
import { collectProcess, runHostCommand, type CommandRunner, type EnvProcess, type ExecResult, type ProcessSpawner } from "./process.js";
import { context, settings, tempRepo } from "./test-helpers.js";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

/** Fake docker CLI: real git still runs on the host (worktree), docker commands are scripted. */
function fakeDocker() {
  const calls: string[][] = [];
  let state = "running";
  const run: CommandRunner = async (argv, opts) => {
    if (argv[0] !== "docker") return runHostCommand(argv, opts);
    calls.push(argv);
    const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
    switch (argv[1]) {
      case "version":
        return ok("27.0.0\n");
      case "run":
        state = "running";
        return ok("abc123\n");
      case "inspect":
        if (state === "gone") return { code: 1, stdout: "", stderr: "Error: No such object" };
        return ok(argv[3]!.startsWith("{{.Id}}") ? "abc123|\n" : `${state}\n`);
      case "pause":
        state = "paused";
        return ok();
      case "unpause":
      case "start":
        state = "running";
        return ok();
      case "rm":
        state = "gone";
        return ok();
      case "exec":
        return ok("exec-out\n");
      default:
        return ok();
    }
  };
  const spawned: string[][] = [];
  const spawn: ProcessSpawner = (argv) => {
    spawned.push(argv);
    const stdout = new PassThrough();
    const stdin = new PassThrough();
    let resolveExit: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((resolve) => (resolveExit = resolve));
    stdin.on("data", (chunk) => stdout.write(`echo:${chunk}`));
    stdin.on("end", () => {
      stdout.end();
      resolveExit(0);
    });
    const proc: EnvProcess = { pid: 42, stdin, stdout, stderr: new PassThrough(), exited, kill: () => resolveExit(null) };
    return proc;
  };
  return { run, spawn, calls, spawned, setState: (s: string) => (state = s) };
}

describe("docker provider", () => {
  test("available() respects settings and the docker CLI", async () => {
    const fake = fakeDocker();
    const provider = createDockerProvider({ run: fake.run, spawn: fake.spawn });
    expect((await provider.available(settings(), async () => null)).ok).toBe(false);
    expect(await provider.available(settings({ docker: { enabled: true } }), async () => null)).toEqual({ ok: true });
    const broken = createDockerProvider({ run: async () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }) });
    const result = await broken.available(settings({ docker: { enabled: true } }), async () => null);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("Cannot connect");
  });

  test("dockerRunArgs bind-mounts the worktree and the repo git dir", () => {
    const args = dockerRunArgs({ id: "e/1", image: "img", hostPath: "/w", gitDir: "/r/.git", network: "net", env: { A: "1" }, user: "1000:1000" });
    expect(args).toContain(`/w:${DOCKER_WORKDIR}`);
    expect(args).toContain("/r/.git:/r/.git");
    expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual(["--network", "net"]);
    expect(args).toContain("A=1");
    expect(args.slice(-4)).toEqual(["--entrypoint", "sleep", "img", "infinity"]);
    expect(containerName("e/1")).toBe("konductor-env-e-1");
  });

  test("never mounts the host home, KONDUCTOR_HOME, or the root", () => {
    const forbidden = ["/home/ann", "/home/ann/.konductor"];
    expect(() => assertSafeMount("/home/ann", forbidden)).toThrow();
    expect(() => assertSafeMount("/home/ann/.konductor", forbidden)).toThrow();
    expect(() => assertSafeMount("/home", forbidden)).toThrow();
    expect(() => assertSafeMount("/", forbidden)).toThrow();
    expect(() => assertSafeMount("/home/ann/.konductor/worktrees/p1/s1", forbidden)).not.toThrow();
    expect(() => assertSafeMount("/home/ann/code/repo", forbidden)).not.toThrow();
    const home = process.env["HOME"]!;
    expect(() => dockerRunArgs({ id: "e", image: "img", hostPath: home, network: null, env: {} })).toThrow();
  });

  test("provision, spawn, exec, suspend/resume, status, takeover, destroy", async () => {
    const made = tempRepo();
    cleanups.push(made.cleanup);
    const fake = fakeDocker();
    const provider = createDockerProvider({ run: fake.run, spawn: fake.spawn });
    const handle = await provider.provision(
      context({ repo_path: made.repo, settings: settings({ docker: { enabled: true, image: "my/img" } }), spec: { kind: "docker", env: { K: "v" } } }),
    );
    expect(handle.external_id).toBe("abc123");
    expect(handle.workdir).toBe(DOCKER_WORKDIR);
    const runCall = fake.calls.find((call) => call[1] === "run")!;
    expect(runCall).toContain("my/img");
    expect(runCall).toContain("K=v");

    const proc = handle.spawn(["claude", "--print"], { env: { X: "1" } });
    const spawnArgv = fake.spawned[0]!;
    expect(spawnArgv.slice(0, 5)).toEqual(["docker", "exec", "-i", "-w", DOCKER_WORKDIR]);
    expect(spawnArgv).toContain("X=1");
    expect(spawnArgv.at(-1)).toContain("exec claude --print");
    const out = await collectProcess(proc, 2_000, "ping");
    expect(out.stdout).toBe("echo:ping");

    expect((await handle.exec(["ls"])).stdout).toBe("exec-out\n");
    expect(await handle.status()).toBe("ready");
    await handle.suspend();
    expect(await handle.status()).toBe("suspended");
    await handle.resume();
    expect(await handle.status()).toBe("ready");
    expect(await handle.attachSupport()).toEqual({ ok: true });
    fake.setState("paused");
    expect((await handle.attachSupport()).ok).toBe(false);
    fake.setState("running");
    expect(handle.takeoverCommand(["bash"])?.slice(0, 4)).toEqual(["docker", "exec", "-it", "-w"]);

    const workdir = (await createDockerProvider({ run: fake.run, spawn: fake.spawn }).reattach({
      ...context({ repo_path: made.repo, spec: { kind: "docker" } }),
      external_id: "abc123",
      workdir: DOCKER_WORKDIR,
    })).external_id;
    expect(workdir).toBe("abc123");

    await handle.destroy();
    expect(fake.calls.some((call) => call[1] === "rm" && call.includes("abc123"))).toBe(true);
    expect(await handle.status()).toBe("destroyed");
  });

  test.skipIf(process.env.KONDUCTOR_TEST_DOCKER !== "1")("real docker: run a command in a container", async () => {
    const made = tempRepo();
    cleanups.push(made.cleanup);
    const provider = createDockerProvider();
    const handle = await provider.provision(
      context({ id: `t${Date.now()}`, repo_path: made.repo, settings: settings({ docker: { enabled: true, image: process.env.KONDUCTOR_TEST_DOCKER_IMAGE ?? "alpine/git" } }), spec: { kind: "docker" } }),
    );
    try {
      const result = await collectProcess(handle.spawn(["cat", "README.md"], {}), 30_000);
      expect(result.stdout).toBe("hello\n");
    } finally {
      await handle.destroy({ force: true });
    }
    expect(existsSync(handle.workdir)).toBe(false);
  }, 120_000);
});
