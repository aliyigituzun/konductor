import { describe, expect, test } from "bun:test";
import { createDaytonaProvider, type DaytonaModule, type DaytonaSandbox } from "./daytona.js";
import { createE2BProvider, E2B_WORKDIR, type E2BModule, type E2BSandbox } from "./e2b.js";
import { createManagedProvider, type FetchLike } from "./managed.js";
import { createModalProvider, parseModalToken, type ModalModule, type ModalSandbox } from "./modal.js";
import { collectProcess, createBridgedProcess, pidfileCommand, shellQuote } from "./process.js";
import { createEnvironmentRegistry } from "./registry.js";
import { EnvironmentError } from "./types.js";
import { context, settings } from "./test-helpers.js";

const secrets = async (ref: string) => ({ "e2b-key": "k-e2b", "dt-key": "k-dt", "modal-token": "id:sec", git: "ghp_SECRET123", "anthropic": "sk" })[ref] ?? null;
const missingSdk = async (name: string) => {
  throw new Error(`Cannot find package '${name}'`);
};

function remoteContext(kind: string, extra: Record<string, unknown>) {
  return context({
    repo_remote_url: "https://github.com/acme/app.git",
    settings: settings({ git_token_secret_ref: "git", ...extra }),
    secrets,
    spec: { kind, env: { A: "1" }, branch: "feature/x", base_ref: "main" },
  });
}

describe("process helpers", () => {
  test("shellQuote and pidfileCommand", () => {
    expect(shellQuote("a b'c")).toBe(`'a b'\\''c'`);
    expect(shellQuote("plain-1.0")).toBe("plain-1.0");
    expect(pidfileCommand(["claude", "-p", "hi there"], { pidfile: "/tmp/p", cwd: "/w", env: { K: "v v" } })).toBe(
      "echo $$ > /tmp/p && cd /w && exec env K='v v' claude -p 'hi there'",
    );
  });

  test("bridged process queues stdin until the remote starts and propagates exit", async () => {
    const written: string[] = [];
    let finish: (code: number) => void = () => {};
    const proc = createBridgedProcess(async (sinks) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      sinks.stdout("out");
      return {
        pid: 7,
        write: async (chunk) => {
          written.push(chunk);
          sinks.stdout(`<${chunk}>`);
        },
        closeStdin: async () => finish(3),
        kill: async () => finish(137),
        exited: new Promise<number>((resolve) => (finish = resolve)),
      };
    });
    const result = await collectProcess(proc, 2_000, "early");
    expect(written).toEqual(["early"]);
    expect(result.stdout).toBe("out<early>");
    expect(result.code).toBe(3);
    expect(proc.pid).toBe(7);
  });

  test("bridged process reports a start failure on stderr", async () => {
    const proc = createBridgedProcess(async () => {
      throw new Error("boom");
    });
    const result = await collectProcess(proc, 2_000);
    expect(result.code).toBeNull();
    expect(result.stderr).toContain("boom");
  });
});

describe("e2b provider", () => {
  function fakeE2B() {
    const runs: Array<{ cmd: string; opts: Record<string, unknown> | undefined }> = [];
    const state = { paused: false, killed: false, created: null as unknown };
    const stdinSent: string[] = [];
    const sandbox: E2BSandbox = {
      sandboxId: "sbx-1",
      commands: {
        async run(cmd, opts) {
          runs.push({ cmd, opts: opts as Record<string, unknown> });
          if (opts?.background) {
            let done: (r: { exitCode: number; stdout: string; stderr: string }) => void = () => {};
            const waited = new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => (done = resolve));
            return {
              pid: 99,
              wait: () => waited,
              kill: async () => {
                done({ exitCode: 137, stdout: "", stderr: "" });
                return true;
              },
              sendStdin: async (data: string) => {
                stdinSent.push(data);
              },
              closeStdin: async () => {
                opts.onStdout?.("started\n");
                done({ exitCode: 0, stdout: "", stderr: "" });
              },
            };
          }
          if (cmd.startsWith("false")) throw Object.assign(new Error("exit 1"), { exitCode: 1, stdout: "", stderr: "nope" });
          return { exitCode: 0, stdout: `ran:${cmd}`, stderr: "" };
        },
      },
      async setTimeout() {},
      async pause() {
        state.paused = true;
        return true;
      },
      async kill() {
        state.killed = true;
        return true;
      },
    };
    const sdk: E2BModule = {
      Sandbox: {
        async create(templateOrOpts, opts) {
          state.created = { templateOrOpts, opts };
          return sandbox;
        },
        async connect() {
          state.paused = false;
          return sandbox;
        },
        async getInfo() {
          if (state.killed) throw Object.assign(new Error("Sandbox not found"), { name: "NotFoundError" });
          return { state: state.paused ? "paused" : "running" };
        },
        async kill() {
          state.killed = true;
          return true;
        },
      },
    };
    return { sdk, runs, state, stdinSent };
  }

  const e2bSettings = { e2b: { enabled: true, api_key_secret_ref: "e2b-key", template: "tmpl" } };

  test("available() explains missing pieces", async () => {
    const provider = createE2BProvider({ loadSdk: missingSdk });
    expect((await provider.available(settings(), secrets)).reason).toContain("turned off");
    expect((await provider.available(settings({ e2b: { enabled: true } }), secrets)).reason).toContain("No API key");
    expect((await provider.available(settings(e2bSettings), secrets)).reason).toContain('"e2b" package is not installed');
    const ok = createE2BProvider({ loadSdk: async () => fakeE2B().sdk });
    expect(await ok.available(settings(e2bSettings), secrets)).toEqual({ ok: true });
  });

  test("provision with a missing SDK fails with a clear error", async () => {
    await expect(createE2BProvider({ loadSdk: missingSdk }).provision(remoteContext("e2b", e2bSettings))).rejects.toThrow(/optional "e2b" package/);
  });

  test("provision clones with the token in env only, then spawn/exec/pause/destroy", async () => {
    const fake = fakeE2B();
    const handle = await createE2BProvider({ loadSdk: async () => fake.sdk }).provision(remoteContext("e2b", e2bSettings));
    expect(handle.external_id).toBe("sbx-1");
    expect(handle.workdir).toBe(E2B_WORKDIR);
    expect((fake.state.created as { templateOrOpts: unknown }).templateOrOpts).toBe("tmpl");

    const clone = fake.runs[0]!;
    expect(clone.cmd).toContain(" clone ");
    expect(clone.cmd).toContain("https://github.com/acme/app.git");
    expect(clone.cmd).not.toContain("ghp_SECRET123");
    expect((clone.opts?.envs as Record<string, string>).KONDUCTOR_GIT_TOKEN).toBe("ghp_SECRET123");

    const proc = handle.spawn(["claude", "--json"], { env: { B: "2" } });
    proc.stdin.write("hello");
    const started = fake.runs.length;
    const result = await collectProcess(proc, 2_000);
    const spawnRun = fake.runs.find((run) => run.opts?.background)!;
    expect(spawnRun.cmd).toBe("exec claude --json");
    expect(spawnRun.opts?.cwd).toBe(E2B_WORKDIR);
    expect(spawnRun.opts?.envs).toEqual({ A: "1", B: "2" });
    expect(fake.stdinSent).toEqual(["hello"]);
    expect(result.stdout).toBe("started\n");
    expect(result.code).toBe(0);
    expect(started).toBeGreaterThan(0);

    expect(await handle.exec(["false"])).toEqual({ code: 1, stdout: "", stderr: "nope" });
    expect(handle.takeoverCommand([])).toBeNull();
    await handle.suspend();
    expect(await handle.status()).toBe("suspended");
    await handle.resume();
    expect(await handle.status()).toBe("ready");
    await handle.destroy();
    expect(await handle.status()).toBe("destroyed");
  });

  test("reattach does not resume until used", async () => {
    const fake = fakeE2B();
    fake.state.paused = true;
    const handle = await createE2BProvider({ loadSdk: async () => fake.sdk }).reattach({
      ...remoteContext("e2b", e2bSettings),
      external_id: "sbx-1",
      workdir: "/custom",
    });
    expect(await handle.status()).toBe("suspended");
    expect(handle.workdir).toBe("/custom");
  });

  test("a failed clone destroys the sandbox", async () => {
    const fake = fakeE2B();
    const original = fake.sdk.Sandbox.create;
    fake.sdk.Sandbox.create = async (...args) => {
      const box = await original(...args);
      box.commands.run = async () => ({ exitCode: 128, stdout: "", stderr: "auth failed" });
      return box;
    };
    await expect(createE2BProvider({ loadSdk: async () => fake.sdk }).provision(remoteContext("e2b", e2bSettings))).rejects.toThrow(/auth failed/);
    expect(fake.state.killed).toBe(true);
  });

  test("remote kinds need a remote URL", async () => {
    const fake = fakeE2B();
    const ctx = { ...remoteContext("e2b", e2bSettings), repo_remote_url: null };
    await expect(createE2BProvider({ loadSdk: async () => fake.sdk }).provision(ctx)).rejects.toBeInstanceOf(EnvironmentError);
  });
});

describe("daytona provider", () => {
  function fakeDaytona() {
    const log: string[] = [];
    let config: unknown = null;
    let createParams: Record<string, unknown> | null = null;
    const exitCodes = new Map<string, number>();
    const sandbox: DaytonaSandbox = {
      id: "dt-1",
      state: "started",
      process: {
        async executeCommand(command, cwd, env) {
          log.push(`exec:${command}|${cwd ?? ""}|${JSON.stringify(env ?? {})}`);
          return { exitCode: 0, result: "ok" };
        },
        async createSession(id) {
          log.push(`session:${id}`);
        },
        async executeSessionCommand(id, req) {
          log.push(`cmd:${req.command}|${req.runAsync}`);
          return { cmdId: `${id}-c` };
        },
        async getSessionCommandLogs(_id, _cmd, onStdout) {
          onStdout("streamed\n");
        },
        async sendSessionCommandInput(_id, cmd, data) {
          log.push(`input:${data}`);
          exitCodes.set(cmd, 5);
        },
        async getSessionCommand(_id, cmd) {
          return { exitCode: exitCodes.get(cmd) };
        },
        async deleteSession(id) {
          log.push(`delete:${id}`);
        },
      },
      getUserHomeDir: async () => "/home/daytona",
      async start() {
        sandbox.state = "started";
      },
      async stop() {
        sandbox.state = "stopped";
      },
      async delete() {
        sandbox.state = "destroyed";
      },
      async refreshData() {},
    };
    const sdk: DaytonaModule = {
      Daytona: class {
        constructor(c: unknown) {
          config = c;
        }
        async create(params: Record<string, unknown>) {
          createParams = params;
          return sandbox;
        }
        async get() {
          return sandbox;
        }
      },
    };
    return { sdk, log, sandbox, config: () => config, createParams: () => createParams };
  }

  const dtSettings = { daytona: { enabled: true, api_key_secret_ref: "dt-key", api_url: "https://dt.example/api", image: "node:22" } };

  test("provision, spawn over a session, exec, stop/start, delete", async () => {
    const fake = fakeDaytona();
    const handle = await createDaytonaProvider({ loadSdk: async () => fake.sdk, pollMs: 5 }).provision(remoteContext("daytona", dtSettings));
    expect(fake.config()).toEqual({ apiKey: "k-dt", apiUrl: "https://dt.example/api" });
    expect(fake.createParams()).toMatchObject({ image: "node:22", envVars: { A: "1" }, autoStopInterval: 30 });
    expect(handle.workdir).toBe("/home/daytona/workspace");
    expect(handle.external_id).toBe("dt-1");
    expect(fake.log.some((line) => line.startsWith("exec:sh -c") && line.includes(" clone "))).toBe(true);

    const result = await collectProcess(handle.spawn(["codex", "app-server"], {}), 2_000, "line\n");
    expect(result.stdout).toBe("streamed\n");
    expect(result.code).toBe(5);
    expect(fake.log.find((line) => line.startsWith("cmd:"))).toContain("cd /home/daytona/workspace && exec env A=1 codex app-server|true");
    expect(fake.log).toContain("input:line\n");

    expect((await handle.exec(["ls"])).stdout).toBe("ok");
    await handle.suspend();
    expect(await handle.status()).toBe("suspended");
    await handle.resume();
    expect(await handle.status()).toBe("ready");
    await handle.destroy();
    expect(await handle.status()).toBe("destroyed");
  });
});

describe("modal provider", () => {
  function textStream(chunks: string[]): ReadableStream<string> {
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }

  function fakeModal() {
    const execs: Array<{ command: string[]; params: unknown }> = [];
    const stdinChunks: string[] = [];
    let terminated = false;
    let clientParams: unknown = null;
    let createParams: Record<string, unknown> | null = null;
    const sandbox: ModalSandbox = {
      sandboxId: "sb-modal",
      async exec(command, params) {
        execs.push({ command, params });
        let closed: (code: number) => void = () => {};
        const exit = new Promise<number>((resolve) => (closed = resolve));
        const isSpawn = command[2]?.includes("echo $$");
        if (!isSpawn) closed(0);
        return {
          stdin: new WritableStream<string>({
            write(chunk) {
              stdinChunks.push(chunk);
            },
            close() {
              closed(0);
            },
          }),
          stdout: textStream([isSpawn ? "spawned" : `ran:${command.join(" ")}`]),
          stderr: textStream([]),
          wait: () => exit,
        };
      },
      async terminate() {
        terminated = true;
      },
      async poll() {
        return terminated ? 0 : null;
      },
    };
    const sdk: ModalModule = {
      ModalClient: class {
        constructor(params: unknown) {
          clientParams = params;
        }
        apps = { fromName: async (name: string) => ({ name }) };
        images = { fromRegistry: (tag: string) => ({ tag }) };
        sandboxes = {
          create: async (_app: unknown, _image: unknown, params?: Record<string, unknown>) => {
            createParams = params ?? null;
            return sandbox;
          },
          fromId: async () => sandbox,
        };
      },
    };
    return { sdk, execs, stdinChunks, clientParams: () => clientParams, createParams: () => createParams };
  }

  const modalSettings = { modal: { enabled: true, token_secret_ref: "modal-token" } };

  test("parseModalToken accepts id:secret and JSON", () => {
    expect(parseModalToken("ak-1:as-2")).toEqual({ tokenId: "ak-1", tokenSecret: "as-2" });
    expect(parseModalToken('{"token_id":"a","token_secret":"b"}')).toEqual({ tokenId: "a", tokenSecret: "b" });
    expect(() => parseModalToken("nope")).toThrow(EnvironmentError);
  });

  test("provision, spawn with pidfile, kill via exec, terminate", async () => {
    const fake = fakeModal();
    const handle = await createModalProvider({ loadSdk: async () => fake.sdk }).provision(remoteContext("modal", modalSettings));
    expect(fake.clientParams()).toEqual({ tokenId: "id", tokenSecret: "sec" });
    expect(fake.createParams()).toMatchObject({ env: { A: "1" }, tags: { konductor_environment: "env1", konductor_project: "proj" } });
    expect(handle.external_id).toBe("sb-modal");
    expect(fake.execs[0]!.command.join(" ")).toContain(" clone ");

    const proc = handle.spawn(["claude"], {});
    proc.stdin.write("msg");
    proc.kill("SIGINT");
    const result = await collectProcess(proc, 2_000);
    expect(result.stdout).toBe("spawned");
    expect(fake.stdinChunks).toEqual(["msg"]);
    const killExec = fake.execs.find((e) => e.command[2]?.startsWith("[ -f"));
    expect(killExec?.command[2]).toContain("kill -INT");

    expect((await handle.exec(["echo", "x"])).stdout).toBe("ran:echo x");
    expect(await handle.status()).toBe("ready");
    await expect(handle.suspend()).rejects.toThrow(/cannot pause/);
    await handle.destroy();
    expect(await handle.status()).toBe("destroyed");
  });
});

describe("managed provider", () => {
  function fakeFetch() {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    let deleted = false;
    const fetcher: FetchLike = async (url, init) => {
      calls.push({ url, ...init });
      const reply = (status: number, body: unknown) => ({
        ok: status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      if (init.method === "POST" && url.endsWith("/v1/environments")) return reply(200, { id: "env_abc" });
      if (init.method === "DELETE") {
        deleted = true;
        return reply(200, {});
      }
      if (init.method === "GET" && url.includes("env_abc")) return deleted ? reply(404, {}) : reply(200, { id: "env_abc", archived_at: null });
      if (init.method === "GET") return init.headers["x-api-key"] === "sk" ? reply(200, { data: [] }) : reply(401, {});
      return reply(500, {});
    };
    return { fetcher, calls };
  }

  const managedSettings = { managed: { enabled: true, api_key_secret_ref: "anthropic" } };

  test("records and tears down a hosted environment; spawn is refused", async () => {
    const fake = fakeFetch();
    const provider = createManagedProvider({ fetch: fake.fetcher });
    expect(provider.capabilities.requires_public_mcp).toBe(true);
    expect(await provider.available(settings(managedSettings), secrets)).toEqual({ ok: true });
    expect((await provider.available(settings(), secrets)).ok).toBe(false);

    const handle = await provider.provision(context({ settings: settings(managedSettings), secrets, spec: { kind: "managed" } }));
    expect(handle.external_id).toBe("env_abc");
    const create = fake.calls.find((call) => call.method === "POST")!;
    expect(create.headers["anthropic-beta"]).toBe("managed-agents-2026-04-01");
    expect(JSON.parse(create.body!).config.type).toBe("cloud");

    expect(() => handle.spawn(["claude"], {})).toThrow(EnvironmentError);
    await expect(handle.exec(["ls"])).rejects.toBeInstanceOf(EnvironmentError);
    expect(handle.takeoverCommand(["x"])).toBeNull();
    expect(await handle.status()).toBe("ready");
    await handle.destroy();
    expect(await handle.status()).toBe("destroyed");
  });
});

describe("registry", () => {
  test("has a provider for every kind", () => {
    const registry = createEnvironmentRegistry();
    expect(registry.list().map((p) => p.kind).sort()).toEqual(["daytona", "docker", "e2b", "fleet", "local", "managed", "modal", "worktree"]);
    expect(registry.get("docker").capabilities.takeover).toBe(true);
    expect(registry.get("e2b").capabilities.remote).toBe(true);
  });
});
