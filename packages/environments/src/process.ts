import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { PassThrough, Writable } from "node:stream";

/**
 * A process started inside an environment, with piped stdio.
 *
 * Structurally identical to `EnvProcess` in `@konductor/agents` (transport/types.ts);
 * kept local so this package does not depend on the transport layer.
 */
export interface EnvProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly exited: Promise<number | null>;
  kill(signal?: NodeJS.Signals): void;
}

/** Structurally identical to `ProcessLauncher` in `@konductor/agents`. */
export interface ProcessLauncher {
  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> }): EnvProcess;
  readonly workdir: string;
  /** True when processes run on the host machine itself (host paths are reachable). */
  readonly local?: boolean;
}

export type ExecResult = { code: number | null; stdout: string; stderr: string };
export type ExecOptions = { cwd?: string; env?: Record<string, string>; timeoutMs?: number };

/** Runs a host command to completion. Injected so providers can be tested without docker/git. */
export type CommandRunner = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;
/** Starts a host command with piped stdio. */
export type ProcessSpawner = (argv: string[], opts?: { cwd?: string; env?: Record<string, string> }) => EnvProcess;

function hostEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return { ...env, ...(extra ?? {}) };
}

/** Wraps a node child process as an `EnvProcess`. */
export function envProcessFromChild(child: ChildProcess): EnvProcess {
  const exited = new Promise<number | null>((resolve) => {
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once("exit", (code) => done(code));
    child.once("error", () => done(null));
  });
  return {
    pid: child.pid,
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    exited,
    kill: (signal) => {
      child.kill(signal ?? "SIGTERM");
    },
  };
}

/** Default host spawner: `child_process.spawn` with every stream piped. */
export const spawnHostProcess: ProcessSpawner = (argv, opts = {}) => {
  const [command, ...args] = argv;
  if (!command) throw new Error("Cannot spawn an empty argv.");
  const child = nodeSpawn(command, args, {
    cwd: opts.cwd,
    env: hostEnv(opts.env),
    stdio: ["pipe", "pipe", "pipe"],
  });
  return envProcessFromChild(child);
};

/** Reads a process to completion, enforcing an optional timeout. */
export async function collectProcess(proc: EnvProcess, timeoutMs?: number, input?: string): Promise<ExecResult> {
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  proc.stderr.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  if (input !== undefined) proc.stdin.write(input);
  proc.stdin.end();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
  }
  const code = await proc.exited;
  if (timer) clearTimeout(timer);
  // Let buffered stream data drain after exit.
  await new Promise((resolve) => setImmediate(resolve));
  if (timedOut) stderr += `\n[konductor] command timed out after ${timeoutMs}ms`;
  return { code: timedOut ? null : code, stdout, stderr };
}

/** Default host runner built on `spawnHostProcess`. */
export const runHostCommand: CommandRunner = async (argv, opts = {}) => {
  let proc: EnvProcess;
  try {
    proc = spawnHostProcess(argv, { ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.env ? { env: opts.env } : {}) });
  } catch (error) {
    return { code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
  return collectProcess(proc, opts.timeoutMs);
};

/** POSIX shell quoting for one argument. */
export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: string[]): string {
  return argv.map(shellQuote).join(" ");
}

/**
 * A shell command line that runs `argv` in `cwd` with `env`, recording its pid in
 * `pidfile` first so a later exec can signal it. Used where the provider gives no
 * handle to signal a running process (docker exec, Modal exec).
 */
export function pidfileCommand(argv: string[], opts: { pidfile?: string; cwd?: string; env?: Record<string, string> }): string {
  const parts: string[] = [];
  if (opts.pidfile) parts.push(`echo $$ > ${shellQuote(opts.pidfile)}`);
  if (opts.cwd) parts.push(`cd ${shellQuote(opts.cwd)}`);
  const envPrefix = Object.entries(opts.env ?? {})
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(" ");
  parts.push(`exec ${envPrefix ? `env ${envPrefix} ` : ""}${shellJoin(argv)}`);
  return parts.join(" && ");
}

export function pidfileKillCommand(pidfile: string, signal: NodeJS.Signals = "SIGTERM"): string {
  const sig = signal.replace(/^SIG/, "");
  return `[ -f ${shellQuote(pidfile)} ] && kill -${sig} "$(cat ${shellQuote(pidfile)})"`;
}

/**
 * The provider side of a bridged process: how to start the remote process once the
 * local stdio pipes exist, and how to drive it afterwards.
 */
export type BridgedRemote = {
  pid?: number;
  write(chunk: string): Promise<void>;
  closeStdin?(): Promise<void>;
  kill(signal: NodeJS.Signals): Promise<void>;
  /** Resolves with the exit code once the remote process ends. */
  exited: Promise<number | null>;
};

export type BridgeSinks = {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
};

/**
 * Builds an `EnvProcess` synchronously over a remote process API that starts
 * asynchronously. Stdin written before the remote side is ready is queued.
 */
export function createBridgedProcess(start: (sinks: BridgeSinks) => Promise<BridgedRemote>): EnvProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let remote: BridgedRemote | null = null;
  let pendingKill: NodeJS.Signals | null = null;
  let failed = false;
  let pid: number | undefined;

  const ready = start({
    // Late chunks after exit are dropped rather than written to an ended stream.
    stdout: (chunk) => {
      if (!stdout.writableEnded) stdout.write(chunk);
    },
    stderr: (chunk) => {
      if (!stderr.writableEnded) stderr.write(chunk);
    },
  }).then(
    (started) => {
      remote = started;
      pid = started.pid;
      if (pendingKill) void started.kill(pendingKill).catch(() => {});
      return started;
    },
    (error: unknown) => {
      failed = true;
      stderr.write(`[konductor] failed to start process: ${error instanceof Error ? error.message : String(error)}\n`);
      return null;
    },
  );

  const stdin = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      ready
        .then((started) => {
          if (!started) throw new Error("process did not start");
          return started.write(chunk.toString());
        })
        .then(() => callback(), (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))));
    },
    final(callback) {
      ready
        .then((started) => started?.closeStdin?.())
        .then(() => callback(), () => callback());
    },
  });

  const exited = ready.then(async (started) => {
    const code = started ? await started.exited.catch(() => null) : null;
    stdout.end();
    stderr.end();
    return code;
  });

  return {
    get pid() {
      return pid;
    },
    stdin,
    stdout,
    stderr,
    exited,
    kill(signal = "SIGTERM") {
      if (failed) return;
      if (remote) void remote.kill(signal).catch(() => {});
      else pendingKill = signal;
    },
  };
}

/** Pumps a web ReadableStream of strings/bytes into a sink until it ends. */
export async function pumpWebStream(stream: ReadableStream<string | Uint8Array>, sink: (chunk: string) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sink(typeof value === "string" ? value : decoder.decode(value, { stream: true }));
  }
}
