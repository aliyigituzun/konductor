import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, resolve as resolvePath, sep } from "node:path";
import { worktreeBranch, worktreePath } from "@konductor/agents";
import type { EnvironmentCapabilities, EnvironmentState } from "@konductor/schema";
import { gitSyncBack } from "./git.js";
import { takeoverSessionName, type HostDeps } from "./host.js";
import {
  pidfileCommand,
  pidfileKillCommand,
  runHostCommand,
  shellJoin,
  spawnHostProcess,
  type CommandRunner,
  type EnvProcess,
  type ExecOptions,
  type ExecResult,
  type ProcessSpawner,
} from "./process.js";
import {
  EnvironmentError,
  type Availability,
  type EnvironmentHandle,
  type EnvironmentProvider,
  type ProvisionContext,
  type ReattachContext,
  type SyncBackOptions,
  type SyncBackResult,
} from "./types.js";
import { ensureEnvironmentWorktree, environmentSlug, removeEnvironmentWorktree, sameDir, type HostCheckout } from "./worktree.js";

export const DOCKER_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: true,
  requires_public_mcp: false,
  remote: false,
};

/** Where the host worktree is bind-mounted inside the container. */
export const DOCKER_WORKDIR = "/workspace";
export const DEFAULT_DOCKER_IMAGE = "ghcr.io/konductor/agent-runtime:latest";

export function containerName(id: string): string {
  return `konductor-env-${id.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
}

/**
 * A container sees its own checkout and nothing that holds other people's work or
 * Konductor's credentials: never the host user's home, `<KONDUCTOR_HOME>`, the
 * filesystem root, or a directory containing any of them.
 */
export function assertSafeMount(path: string, forbidden: readonly string[] = forbiddenMountRoots()): void {
  const target = resolvePath(path);
  if (target === sep) throw new Error("Refusing to mount the filesystem root into a container.");
  for (const root of forbidden) {
    const normalized = resolvePath(root);
    if (normalized === target || normalized.startsWith(target.endsWith(sep) ? target : `${target}${sep}`)) {
      throw new Error(`Refusing to mount ${target} into a container: it contains ${normalized}.`);
    }
  }
}

function forbiddenMountRoots(): string[] {
  return [homedir(), process.env["KONDUCTOR_HOME"] ?? join(homedir(), ".konductor")];
}

/** `docker run` argv for an environment container. Exported for tests. */
export function dockerRunArgs(opts: {
  id: string;
  image: string;
  hostPath: string;
  /**
   * The main repository's `.git` directory. A worktree's `.git` file points at it by
   * absolute host path, so it is mounted at the same path for git to work inside.
   */
  gitDir?: string | null;
  network: string | null;
  env: Record<string, string>;
  user?: string | null;
}): string[] {
  assertSafeMount(opts.hostPath);
  if (opts.gitDir) assertSafeMount(opts.gitDir);
  const args = [
    "docker",
    "run",
    "-d",
    "--init",
    "--name",
    containerName(opts.id),
    "--label",
    `konductor.environment=${opts.id}`,
    "-v",
    `${opts.hostPath}:${DOCKER_WORKDIR}`,
    "-w",
    DOCKER_WORKDIR,
  ];
  if (opts.gitDir) args.push("-v", `${opts.gitDir}:${opts.gitDir}`);
  if (opts.network) args.push("--network", opts.network);
  if (opts.user) args.push("--user", opts.user);
  for (const [key, value] of Object.entries(opts.env)) args.push("-e", `${key}=${value}`);
  // Keep the container alive regardless of the image's own entrypoint; harnesses
  // are started with `docker exec`.
  args.push("--entrypoint", "sleep", opts.image, "infinity");
  return args;
}

function mapDockerState(status: string): EnvironmentState {
  switch (status.trim()) {
    case "running":
      return "ready";
    case "paused":
    case "exited":
    case "created":
      return "suspended";
    case "restarting":
      return "provisioning";
    case "removing":
      return "destroyed";
    default:
      return "failed";
  }
}

function detail(result: ExecResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join("\n");
}

export class DockerEnvironmentHandle implements EnvironmentHandle {
  readonly kind = "docker" as const;
  readonly workdir = DOCKER_WORKDIR;
  private seq = 0;

  constructor(
    readonly id: string,
    readonly external_id: string,
    private readonly repoPath: string,
    private readonly checkout: HostCheckout,
    private readonly run: CommandRunner,
    private readonly spawner: ProcessSpawner,
    private readonly hostDeps: HostDeps,
  ) {}

  private envArgs(env?: Record<string, string>): string[] {
    return Object.entries(env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  }

  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): EnvProcess {
    // `docker exec` does not forward signals to the process, so it records its pid in
    // the container and kill() signals it there with a second exec.
    const pidfile = `/tmp/konductor-proc-${process.pid}-${++this.seq}.pid`;
    const command = pidfileCommand(argv, { pidfile });
    const proc = this.spawner(
      ["docker", "exec", "-i", "-w", opts.cwd ?? this.workdir, ...this.envArgs(opts.env), this.external_id, "sh", "-c", command],
      {},
    );
    const run = this.run;
    const container = this.external_id;
    return {
      get pid() {
        return proc.pid;
      },
      stdin: proc.stdin,
      stdout: proc.stdout,
      stderr: proc.stderr,
      exited: proc.exited,
      kill(signal = "SIGTERM") {
        void run(["docker", "exec", container, "sh", "-c", pidfileKillCommand(pidfile, signal)]).finally(() => {
          if (signal === "SIGKILL") proc.kill(signal);
        });
      },
    };
  }

  async exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.run(
      ["docker", "exec", "-w", opts.cwd ?? this.workdir, ...this.envArgs(opts.env), this.external_id, ...argv],
      opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {},
    );
  }

  /** Pushes from the host checkout (bind-mounted), with the host's git credentials. */
  syncBack(opts: SyncBackOptions): Promise<SyncBackResult> {
    return gitSyncBack(
      (argv, execOpts = {}) => this.run(argv, { ...execOpts, cwd: execOpts.cwd ?? this.checkout.path }),
      this.checkout.path,
      opts,
    );
  }

  private async inspect(): Promise<string | null> {
    const result = await this.run(["docker", "inspect", "-f", "{{.State.Status}}", this.external_id]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async suspend(): Promise<void> {
    if ((await this.inspect()) !== "running") return;
    const result = await this.run(["docker", "pause", this.external_id]);
    if (result.code !== 0) throw new EnvironmentError(`docker pause failed: ${detail(result)}`, "docker");
  }

  async resume(): Promise<void> {
    const state = await this.inspect();
    if (state === null) throw new EnvironmentError(`Container ${this.external_id} no longer exists.`, "docker");
    if (state === "running") return;
    const result = await this.run(["docker", state === "paused" ? "unpause" : "start", this.external_id]);
    if (result.code !== 0) throw new EnvironmentError(`docker ${state === "paused" ? "unpause" : "start"} failed: ${detail(result)}`, "docker");
  }

  async destroy(opts: { force?: boolean } = {}): Promise<void> {
    const result = await this.run(["docker", "rm", "-f", this.external_id]);
    if (result.code !== 0 && !/No such container/i.test(result.stderr)) {
      throw new EnvironmentError(`docker rm failed: ${detail(result)}`, "docker");
    }
    await removeEnvironmentWorktree(this.repoPath, this.checkout, opts, this.hostDeps);
  }

  async status(): Promise<EnvironmentState> {
    const state = await this.inspect();
    return state === null ? "destroyed" : mapDockerState(state);
  }

  takeoverCommand(innerArgv: string[]): string[] {
    const args = ["docker", "exec", "-it", "-w", this.workdir, this.external_id, "tmux", "new-session", "-A", "-s", takeoverSessionName(this.id)];
    return innerArgv.length > 0 ? [...args, shellJoin(innerArgv)] : args;
  }

  /** The window in the host's tmux opens a second tmux inside the container, so the image needs one. */
  async attachSupport(): Promise<Availability> {
    const state = await this.inspect();
    if (state !== "running") return { ok: false, reason: "The agent's container is not running." };
    const tmux = await this.exec(["tmux", "-V"], { timeoutMs: 10_000 });
    return tmux.code === 0 ? { ok: true } : { ok: false, reason: "tmux is not installed in the agent's container image." };
  }
}

export type DockerDeps = HostDeps;

export function createDockerProvider(deps: DockerDeps = {}): EnvironmentProvider {
  const run = deps.run ?? runHostCommand;
  const spawner = deps.spawn ?? spawnHostProcess;

  // On Linux, bind-mounted files written as root would be unowned by the operator.
  const hostUser = (): string | null =>
    process.platform === "linux" && typeof process.getuid === "function" && typeof process.getgid === "function"
      ? `${process.getuid()}:${process.getgid()}`
      : null;

  return {
    kind: "docker",
    capabilities: DOCKER_CAPABILITIES,

    async available(settings) {
      if (!settings.docker.enabled) return { ok: false, reason: "Docker environments are turned off in settings." };
      const result = await run(["docker", "version", "--format", "{{.Server.Version}}"], { timeoutMs: 15_000 });
      if (result.code === 0) return { ok: true };
      return {
        ok: false,
        reason: result.code === null && /ENOENT|not found/i.test(result.stderr)
          ? "The docker CLI is not installed on the host."
          : `Docker is not reachable: ${detail(result) || "docker version failed"}`,
      };
    },

    async provision(ctx: ProvisionContext) {
      const checkout = await ensureEnvironmentWorktree(ctx, deps);
      const image = ctx.spec.image ?? ctx.settings.docker.image ?? DEFAULT_DOCKER_IMAGE;
      // A leftover container with the same name (e.g. a failed earlier provision) blocks `docker run`.
      await run(["docker", "rm", "-f", containerName(ctx.id)]);
      ctx.onLog?.(`Starting container from ${image}`);
      const result = await run(
        dockerRunArgs({
          id: ctx.id,
          image,
          hostPath: checkout.path,
          gitDir: join(realpathSync(resolve(ctx.repo_path)), ".git"),
          network: ctx.settings.docker.network,
          env: ctx.spec.env,
          user: hostUser(),
        }),
        { timeoutMs: 10 * 60_000 },
      );
      const containerId = result.stdout.trim().split("\n").pop()?.trim();
      if (result.code !== 0 || !containerId) {
        throw new EnvironmentError(`docker run failed: ${detail(result)}`, "docker");
      }
      return new DockerEnvironmentHandle(ctx.id, containerId, ctx.repo_path, checkout, run, spawner, deps);
    },

    async reattach(ctx: ReattachContext) {
      const slug = environmentSlug(ctx.id);
      const expected = worktreePath(resolve(ctx.repo_path), slug);
      const ref = ctx.external_id ?? containerName(ctx.id);
      const found = await run([
        "docker",
        "inspect",
        "-f",
        `{{.Id}}|{{range .Mounts}}{{if eq .Destination "${DOCKER_WORKDIR}"}}{{.Source}}{{end}}{{end}}`,
        ref,
      ]);
      if (found.code !== 0) {
        throw new EnvironmentError(`Container ${ref} no longer exists; provision the environment again.`, "docker");
      }
      const [containerId, mountSource] = found.stdout.trim().split("|");
      const hostPath = mountSource || expected;
      const checkout: HostCheckout = {
        path: hostPath,
        branch: ctx.spec.branch ?? worktreeBranch(slug),
        // Only the worktree this provider created is ever removed by destroy().
        owned: sameDir(hostPath, expected),
      };
      return new DockerEnvironmentHandle(ctx.id, containerId || ref, ctx.repo_path, checkout, run, spawner, deps);
    },
  };
}
