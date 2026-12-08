import { spawn } from "node:child_process";
import type { EnvProcess, ProcessLauncher, ProcessSpawnOptions } from "./types.js";

/**
 * ProcessLauncher for the host machine. Used for `local`/`worktree` environments
 * and as the default when the host has no environment provider wired in.
 */
export function localProcessLauncher(workdir: string): ProcessLauncher {
  return {
    workdir,
    local: true,
    spawn(argv: string[], opts: ProcessSpawnOptions): EnvProcess {
      const [command, ...args] = argv;
      if (!command) throw new Error("Cannot spawn an empty argv.");
      const child = spawn(command, args, {
        cwd: opts.cwd ?? workdir,
        env: opts.env ?? (process.env as Record<string, string>),
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exited = new Promise<number | null>((resolve) => {
        let settled = false;
        const settle = (code: number | null) => {
          if (settled) return;
          settled = true;
          resolve(code);
        };
        child.once("exit", (code) => settle(code));
        // ENOENT and friends: no exit event follows, so the process counts as failed.
        child.once("error", () => settle(127));
      });
      // Swallow EPIPE on stdin when the child dies first; `exited` reports the failure.
      child.stdin.on("error", () => {});
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        exited,
        kill(signal?: NodeJS.Signals) {
          if (child.exitCode === null && child.signalCode === null) child.kill(signal ?? "SIGTERM");
        },
      };
    },
  };
}

/**
 * Whether `argv` runs to a zero exit inside the launcher's environment within the
 * timeout. Used by `available()` probes (`<binary> --version`).
 */
export async function probeCommand(
  launcher: ProcessLauncher,
  argv: string[],
  timeoutMs = 10_000,
  env?: Record<string, string>,
): Promise<boolean> {
  let proc: EnvProcess;
  try {
    proc = launcher.spawn(argv, env ? { env } : {});
  } catch {
    return false;
  }
  proc.stdout.resume();
  proc.stderr.resume();
  try {
    proc.stdin.end();
  } catch {
    // ignore
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const code = await Promise.race([proc.exited, timeout]);
  if (timer) clearTimeout(timer);
  if (code === null) proc.kill("SIGKILL");
  return code === 0;
}
