import { existsSync } from "node:fs";
import type { EnvironmentKind, EnvironmentState } from "@konductor/schema";
import { gitSyncBack } from "./git.js";
import {
  runHostCommand,
  shellJoin,
  spawnHostProcess,
  type CommandRunner,
  type EnvProcess,
  type ExecOptions,
  type ExecResult,
  type ProcessSpawner,
} from "./process.js";
import type { Availability, EnvironmentHandle, SyncBackOptions, SyncBackResult } from "./types.js";

export type HostDeps = { run?: CommandRunner; spawn?: ProcessSpawner };

/** tmux session name used for takeover windows of an environment. */
export function takeoverSessionName(id: string): string {
  return `konductor-env-${id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

/** Common behaviour of the kinds whose checkout is a directory on the host. */
export abstract class HostEnvironmentHandle implements EnvironmentHandle {
  abstract readonly kind: EnvironmentKind;
  readonly external_id: string | null = null;
  readonly local = true;
  protected readonly run: CommandRunner;
  protected readonly spawner: ProcessSpawner;

  constructor(
    readonly id: string,
    readonly workdir: string,
    protected readonly baseEnv: Record<string, string>,
    deps: HostDeps = {},
  ) {
    this.run = deps.run ?? runHostCommand;
    this.spawner = deps.spawn ?? spawnHostProcess;
  }

  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): EnvProcess {
    return this.spawner(argv, { cwd: opts.cwd ?? this.workdir, env: { ...this.baseEnv, ...(opts.env ?? {}) } });
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.run(argv, {
      ...opts,
      cwd: opts.cwd ?? this.workdir,
      env: { ...this.baseEnv, ...(opts.env ?? {}) },
    });
  }

  syncBack(opts: SyncBackOptions): Promise<SyncBackResult> {
    return gitSyncBack((argv, execOpts) => this.exec(argv, execOpts), this.workdir, opts);
  }

  async suspend(): Promise<void> {}
  async resume(): Promise<void> {}
  abstract destroy(opts?: { force?: boolean }): Promise<void>;

  async status(): Promise<EnvironmentState> {
    return existsSync(this.workdir) ? "ready" : "failed";
  }

  takeoverCommand(innerArgv: string[]): string[] | null {
    const args = ["tmux", "new-session", "-A", "-s", takeoverSessionName(this.id), "-c", this.workdir];
    return innerArgv.length > 0 ? [...args, shellJoin(innerArgv)] : args;
  }

  /** The agent runs in the host's own tmux, which the host checks for itself. */
  async attachSupport(): Promise<Availability> {
    return { ok: true };
  }
}
