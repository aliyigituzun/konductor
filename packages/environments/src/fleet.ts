import type { EnvironmentCapabilities, EnvironmentProviderSettings, EnvironmentState } from "@konductor/schema";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { gitSyncBack } from "./git.js";
import { collectProcess, type EnvProcess, type ExecOptions, type ExecResult } from "./process.js";
import { remoteBranch } from "./sandbox.js";
import {
  EnvironmentError,
  EnvironmentUnreachableError,
  type Availability,
  type EnvironmentHandle,
  type EnvironmentProvider,
  type ProvisionContext,
  type ReattachContext,
  type SecretReader,
  type SyncBackOptions,
  type SyncBackResult,
} from "./types.js";

/*
 * An orchestrator fleet as an environment. Konductor submits a `workspace` task to
 * the fleet's ruler; the ruler places it on a machine, which checks the project's
 * branch out into a worktree and holds it. Konductor's own transports then run
 * their harness there through Ruler.Process, with stdio streamed through the
 * ruler, so permissions, follow-ups and resume work as on any other kind.
 * The wire contract is the orchestrator's spec, copied into fleet-spec/.
 */

export const FLEET_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: false,
  requires_public_mcp: true,
  remote: true,
};

export const FLEET_SPEC_DIR = join(import.meta.dir, "../fleet-spec");
const WORKSPACE = "workspace";

/** The proto3 JSON shape proto-loader gives (enums as names, keepCase). */
export type FleetTask = {
  id: string;
  state: string;
  node_id: string;
  workdir: string;
  placement?: { candidates?: Array<{ node_id: string; excluded: string }> } | null;
};

export type ProcessOutputMessage =
  | { output: "started"; started: { process_id: string; pid: number } }
  | { output: "stdout"; stdout: Buffer }
  | { output: "stderr"; stderr: Buffer }
  | { output: "exited"; exited: { code?: number | null; error: string } };

export type ProcessInputMessage =
  | { start: { task_id: string; argv: string[]; cwd: string; env: Record<string, string> } }
  | { stdin: Buffer }
  | { close_stdin: true }
  | { signal: string };

/** A bidirectional Ruler.Process call, reduced to what the bridge uses. */
export interface ProcessCall {
  write(message: ProcessInputMessage): void;
  onMessage(listener: (message: ProcessOutputMessage) => void): void;
  /** The stream ended or failed; `error` is set when it failed. */
  onEnd(listener: (error: Error | null) => void): void;
  cancel(): void;
}

/** The ruler calls a fleet environment makes. Injected in tests. */
export interface RulerApi {
  submitWorkspace(request: {
    client_session_id: string;
    repo: string;
    branch: string;
    needs: string[];
    expected_minutes: number;
    resumable: boolean;
  }): Promise<FleetTask>;
  getTask(taskId: string): Promise<FleetTask | null>;
  cancelTask(taskId: string, reason: string): Promise<void>;
  status(): Promise<{ nodes_online: number; nodes_total: number }>;
  process(): ProcessCall;
  close(): void;
}

// ---------------------------------------------------------------------------
// The gRPC client
// ---------------------------------------------------------------------------

type GrpcModule = typeof import("@grpc/grpc-js");

function target(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

/** What a gRPC refusal says, in operator words. The ruler puts a stable code first. */
export function rulerError(error: unknown): EnvironmentError {
  const detail = error && typeof error === "object" && "details" in error ? String((error as { details: unknown }).details) : error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" && "code" in error ? Number((error as { code: unknown }).code) : -1;
  const text = code === 14
    ? `The fleet's ruler is not reachable: ${detail}`
    : code === 16 || code === 7
      ? `The fleet's ruler refused Konductor's certificate (${detail}). Issue one with: orch-ruler operator konductor --out <folder>`
      : `The fleet's ruler refused: ${detail}`;
  return new EnvironmentError(text, "fleet");
}

export async function createGrpcRulerApi(settings: EnvironmentProviderSettings["fleet"]): Promise<RulerApi> {
  if (!settings.ruler_url) throw new EnvironmentError("No ruler URL is set for the fleet.", "fleet");
  const grpc: GrpcModule = await import("@grpc/grpc-js");
  const loader = await import("@grpc/proto-loader");
  const definition = loader.loadSync("orch/fleet/v1/ruler.proto", {
    includeDirs: [FLEET_SPEC_DIR],
    keepCase: true,
    enums: String,
    longs: Number,
    defaults: true,
    oneofs: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Ruler = (grpc.loadPackageDefinition(definition) as any).orch.fleet.v1.Ruler;
  let credentials;
  if (settings.ruler_url.startsWith("http://")) {
    credentials = grpc.credentials.createInsecure();
  } else {
    const dir = settings.certs_dir;
    if (!dir) throw new EnvironmentError("No certificate folder is set for the fleet.", "fleet");
    const read = (name: string) => {
      const path = join(dir, name);
      if (!existsSync(path)) throw new EnvironmentError(`${path} is missing. Issue Konductor's certificate on the ruler: orch-ruler operator konductor --out ${dir}`, "fleet");
      return readFileSync(path);
    };
    credentials = grpc.credentials.createSsl(read("ca.crt"), read("operator.key"), read("operator.crt"));
  }
  const client = new Ruler(target(settings.ruler_url), credentials);
  const unary = <T>(method: string, request: object, ms = 15_000): Promise<T> =>
    new Promise((resolve, reject) =>
      client[method](request, { deadline: Date.now() + ms }, (error: unknown, reply: T) => (error ? reject(rulerError(error)) : resolve(reply))));

  return {
    submitWorkspace(request) {
      return unary<FleetTask>("SubmitTask", {
        task: {
          harness: WORKSPACE,
          client_session_id: request.client_session_id,
          requirements: {
            repo: request.repo,
            branch: request.branch,
            needs: request.needs,
            isolation: "ISOLATION_WORKTREE",
            expected_minutes: request.expected_minutes,
            resumable: request.resumable,
          },
        },
      });
    },
    async getTask(taskId) {
      try {
        return await unary<FleetTask>("GetTask", { task_id: taskId });
      } catch (error) {
        if (error instanceof EnvironmentError && /TASK_NOT_FOUND/.test(error.message)) return null;
        throw error;
      }
    },
    async cancelTask(taskId, reason) {
      await unary("CancelTask", { task_id: taskId, reason });
    },
    status() {
      return unary("FleetStatus", {}, 5_000);
    },
    process() {
      const call = client.Process();
      return {
        write: (message) => call.write(message),
        onMessage: (listener) => call.on("data", listener),
        onEnd: (listener) => {
          let done = false;
          const once = (error: Error | null) => {
            if (done) return;
            done = true;
            listener(error);
          };
          call.on("end", () => once(null));
          call.on("error", (error: unknown) => once(rulerError(error)));
        },
        cancel: () => call.cancel(),
      };
    },
    close: () => client.close(),
  };
}

// ---------------------------------------------------------------------------
// A process on a fleet machine
// ---------------------------------------------------------------------------

const SIGNALS: Partial<Record<NodeJS.Signals, string>> = { SIGINT: "INT", SIGKILL: "KILL", SIGTERM: "TERM" };

/** Bridges one Ruler.Process call to the `EnvProcess` shape transports use. */
export function fleetProcess(call: ProcessCall, start: { task_id: string; argv: string[]; cwd: string; env: Record<string, string> }): EnvProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let pid: number | undefined;
  let finished = false;
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => (resolveExit = resolve));
  const finish = (code: number | null, error?: string) => {
    if (finished) return;
    finished = true;
    if (error) stderr.write(`[konductor] ${error}\n`);
    stdout.end();
    stderr.end();
    resolveExit(code);
    call.cancel();
  };

  call.onMessage((message) => {
    switch (message.output) {
      case "started":
        pid = message.started.pid;
        break;
      case "stdout":
        stdout.write(message.stdout);
        break;
      case "stderr":
        stderr.write(message.stderr);
        break;
      case "exited":
        finish(typeof message.exited.code === "number" ? message.exited.code : null, message.exited.error || undefined);
        break;
    }
  });
  call.onEnd((error) => finish(null, error ? error.message : undefined));
  call.write({ start });

  const stdin = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      if (!finished) call.write({ stdin: Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk) });
      callback();
    },
    final(callback) {
      if (!finished) call.write({ close_stdin: true });
      callback();
    },
  });
  // A write after exit is not the caller's error to handle.
  stdin.on("error", () => {});

  return {
    get pid() {
      return pid;
    },
    stdin,
    stdout,
    stderr,
    exited,
    kill(signal) {
      if (finished) return;
      call.write({ signal: SIGNALS[signal ?? "SIGTERM"] ?? "TERM" });
    },
  };
}

// ---------------------------------------------------------------------------
// Handle and provider
// ---------------------------------------------------------------------------

function stateOf(task: FleetTask | null): EnvironmentState {
  switch (task?.state) {
    case undefined:
      return "destroyed";
    case "TASK_STATE_RUNNING":
      return "ready";
    case "TASK_STATE_QUEUED":
    case "TASK_STATE_PLACED":
    case "TASK_STATE_MOVING":
      return "provisioning";
    // Its machine is offline; the environment is there again once it is back.
    case "TASK_STATE_UNREACHABLE":
    case "TASK_STATE_PAUSED":
      return "suspended";
    case "TASK_STATE_FAILED":
      return "failed";
    default:
      return "destroyed";
  }
}

export class FleetEnvironmentHandle implements EnvironmentHandle {
  readonly kind = "fleet" as const;
  readonly local = false;

  constructor(
    readonly id: string,
    private readonly task: FleetTask,
    private readonly ruler: RulerApi,
    private readonly baseEnv: Record<string, string>,
    private readonly gitToken: () => Promise<string | null>,
  ) {}

  get external_id(): string {
    return this.task.id;
  }

  get workdir(): string {
    return this.task.workdir;
  }

  /** The machine the ruler placed this environment on. */
  get node_id(): string {
    return this.task.node_id;
  }

  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): EnvProcess {
    if (argv.length === 0) throw new EnvironmentError("Cannot spawn an empty argv.", "fleet");
    return fleetProcess(this.ruler.process(), { task_id: this.task.id, argv, cwd: opts.cwd ?? "", env: { ...this.baseEnv, ...(opts.env ?? {}) } });
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return collectProcess(this.spawn(argv, { ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.env ? { env: opts.env } : {}) }), opts.timeoutMs);
  }

  async syncBack(opts: SyncBackOptions): Promise<SyncBackResult> {
    const token = opts.token ?? (await this.gitToken());
    return gitSyncBack((argv, execOpts) => this.exec(argv, execOpts), this.workdir, opts, { token });
  }

  /** The machine holds the worktree whether or not a harness runs; nothing to pause. */
  async suspend(): Promise<void> {}
  async resume(): Promise<void> {}

  async destroy(): Promise<void> {
    await this.ruler.cancelTask(this.task.id, "Konductor removed the environment");
  }

  async status(): Promise<EnvironmentState> {
    return stateOf(await this.ruler.getTask(this.task.id));
  }

  takeoverCommand(): null {
    return null;
  }

  async attachSupport(): Promise<Availability> {
    return { ok: false, reason: "This agent runs on a fleet machine, which has no terminal Konductor can attach to." };
  }
}

export type FleetDeps = {
  /** Build the ruler client; defaults to gRPC. */
  connect?: (settings: EnvironmentProviderSettings["fleet"]) => Promise<RulerApi>;
  /** How long to wait for a machine to take the environment. */
  placementTimeoutMs?: number;
  pollMs?: number;
};

/** Why no machine took a task, from the ruler's placement record. */
export function placementReasons(task: FleetTask): string {
  const reasons = (task.placement?.candidates ?? []).filter((c) => c.excluded).map((c) => `${c.node_id}: ${c.excluded}`);
  return reasons.length ? reasons.join("; ") : "no machine is attached";
}

export function createFleetProvider(deps: FleetDeps = {}): EnvironmentProvider {
  const connect = deps.connect ?? createGrpcRulerApi;
  const timeoutMs = deps.placementTimeoutMs ?? 10 * 60_000;
  const pollMs = deps.pollMs ?? 500;
  const gitToken = (settings: EnvironmentProviderSettings, secrets: SecretReader) => async () =>
    settings.git_token_secret_ref ? secrets(settings.git_token_secret_ref) : null;

  return {
    kind: "fleet",
    capabilities: FLEET_CAPABILITIES,

    async available(settings) {
      if (!settings.fleet.enabled) return { ok: false, reason: "Fleet environments are turned off in settings." };
      if (!settings.fleet.ruler_url) return { ok: false, reason: "No ruler URL is set for the fleet." };
      let ruler: RulerApi | null = null;
      try {
        ruler = await connect(settings.fleet);
        const status = await ruler.status();
        if (status.nodes_online === 0) return { ok: false, reason: `None of the fleet's ${status.nodes_total} machines is online.` };
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      } finally {
        ruler?.close();
      }
    },

    async provision(ctx: ProvisionContext) {
      if (!ctx.repo_remote_url) throw new EnvironmentError("The project has no remote URL, so a fleet machine cannot clone it.", "fleet");
      const ruler = await connect(ctx.settings.fleet);
      let task = await ruler.submitWorkspace({
        client_session_id: ctx.session_id ?? ctx.id,
        repo: ctx.repo_remote_url,
        branch: remoteBranch(ctx),
        needs: ctx.settings.fleet.needs,
        expected_minutes: ctx.settings.fleet.expected_minutes,
        resumable: ctx.settings.fleet.allow_shared,
      });
      ctx.onLog?.(`Fleet task ${task.id} submitted`);
      const deadline = Date.now() + timeoutMs;
      let placedOn = "";
      while (task.state !== "TASK_STATE_RUNNING" || !task.workdir) {
        if (task.node_id && task.node_id !== placedOn) {
          placedOn = task.node_id;
          ctx.onLog?.(`Placed on ${placedOn}; checking the branch out`);
        }
        if (task.state === "TASK_STATE_FAILED" || task.state === "TASK_STATE_CANCELLED") {
          throw new EnvironmentError(`The fleet machine could not prepare the environment (task ${task.id} ${task.state.replace("TASK_STATE_", "").toLowerCase()}).`, "fleet");
        }
        if (Date.now() > deadline) {
          await ruler.cancelTask(task.id, "no machine took it in time").catch(() => {});
          throw new EnvironmentError(`No fleet machine took the environment: ${placementReasons(task)}.`, "fleet");
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        const next = await ruler.getTask(task.id);
        if (!next) throw new EnvironmentError(`The ruler lost task ${task.id}.`, "fleet");
        task = next;
      }
      ctx.onLog?.(`Ready on ${task.node_id} in ${task.workdir}`);
      return new FleetEnvironmentHandle(ctx.id, task, ruler, ctx.spec.env, gitToken(ctx.settings, ctx.secrets));
    },

    async reattach(ctx: ReattachContext) {
      if (!ctx.external_id) throw new EnvironmentError("The fleet environment has no task to reattach to.", "fleet");
      const ruler = await connect(ctx.settings.fleet);
      const task = await ruler.getTask(ctx.external_id);
      if (task?.state === "TASK_STATE_UNREACHABLE") {
        const handle = new FleetEnvironmentHandle(ctx.id, task, ruler, ctx.spec.env, gitToken(ctx.settings, ctx.secrets));
        throw new EnvironmentUnreachableError(`The fleet machine ${task.node_id} is offline. Its environment is kept and can be used again once the machine is back.`, "fleet", handle);
      }
      if (!task || stateOf(task) !== "ready") {
        ruler.close();
        throw new EnvironmentError(`Fleet task ${ctx.external_id} is no longer running.`, "fleet");
      }
      return new FleetEnvironmentHandle(ctx.id, task, ruler, ctx.spec.env, gitToken(ctx.settings, ctx.secrets));
    },
  };
}
