import type { ExecOptions, ExecResult } from "./process.js";
import type { SyncBackResult } from "./types.js";

export type Exec = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** Identity used for commits made by `syncBack` when the checkout has none configured. */
export const FALLBACK_GIT_IDENTITY = ["-c", "user.name=Konductor", "-c", "user.email=konductor@localhost"];

/**
 * A git credential helper that answers with a token read from `KONDUCTOR_GIT_TOKEN`.
 * The token is passed only in the env of the one command that needs it, so it never
 * lands in `.git/config` or the remote URL where an agent could read it.
 */
export const TOKEN_CREDENTIAL_ARGS = [
  "-c",
  "credential.helper=",
  "-c",
  `credential.helper=!f() { echo username=x-access-token; echo "password=$KONDUCTOR_GIT_TOKEN"; }; f`,
];

export type GitAuth = { token: string | null };

function authArgs(auth?: GitAuth): { args: string[]; env: Record<string, string> } {
  if (!auth?.token) return { args: [], env: {} };
  return { args: TOKEN_CREDENTIAL_ARGS, env: { KONDUCTOR_GIT_TOKEN: auth.token } };
}

function trimmed(result: ExecResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join("\n");
}

export async function isDirty(exec: Exec, workdir: string): Promise<boolean> {
  const result = await exec(["git", "status", "--porcelain"], { cwd: workdir });
  if (result.code !== 0) throw new Error(`git status failed: ${trimmed(result)}`);
  return result.stdout.trim().length > 0;
}

/**
 * Get work out of an environment: optionally commit pending changes, then push the
 * branch to `origin`. Never force-pushes.
 */
export async function gitSyncBack(
  exec: Exec,
  workdir: string,
  opts: { branch: string; message?: string; token?: string | null },
  auth?: GitAuth,
): Promise<SyncBackResult> {
  if (opts.message !== undefined && (await isDirty(exec, workdir))) {
    const add = await exec(["git", "add", "-A"], { cwd: workdir });
    if (add.code !== 0) return { pushed: false, detail: `git add failed: ${trimmed(add)}` };
    const identity = await exec(["git", "config", "user.email"], { cwd: workdir });
    const commit = await exec(
      ["git", ...(identity.code === 0 ? [] : FALLBACK_GIT_IDENTITY), "commit", "-m", opts.message],
      { cwd: workdir },
    );
    if (commit.code !== 0) return { pushed: false, detail: `git commit failed: ${trimmed(commit)}` };
  }

  const remote = await exec(["git", "remote", "get-url", "origin"], { cwd: workdir });
  if (remote.code !== 0) return { pushed: false, detail: "The checkout has no origin remote to push to." };

  const { args, env } = authArgs(opts.token ? { token: opts.token } : auth);
  const push = await exec(["git", ...args, "push", "origin", `${opts.branch}:refs/heads/${opts.branch}`], {
    cwd: workdir,
    env: { GIT_TERMINAL_PROMPT: "0", ...env },
    timeoutMs: 120_000,
  });
  if (push.code !== 0) return { pushed: false, detail: `git push failed: ${trimmed(push)}` };
  return { pushed: true, detail: `Pushed ${opts.branch} to origin.` };
}

/**
 * Shell script that clones `url` into `workdir` and checks out `branch`, creating it
 * from `baseRef` (or the default branch) when the remote does not have it. Runs
 * inside a sandbox with `KONDUCTOR_GIT_TOKEN` in its env when a token is set.
 */
export function cloneScript(opts: {
  url: string;
  workdir: string;
  branch: string;
  baseRef: string | null;
  useToken: boolean;
}): string {
  const q = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const git = opts.useToken
    ? `git -c credential.helper= -c ${q(TOKEN_CREDENTIAL_ARGS[3]!)}`
    : "git";
  const base = opts.baseRef ? q(opts.baseRef) : "";
  return [
    "set -e",
    `if [ ! -d ${q(opts.workdir)}/.git ]; then ${git} clone ${q(opts.url)} ${q(opts.workdir)}; fi`,
    `cd ${q(opts.workdir)}`,
    `if ${git} ls-remote --exit-code --heads origin ${q(opts.branch)} >/dev/null 2>&1; then`,
    `  ${git} fetch origin ${q(opts.branch)}`,
    `  git checkout -B ${q(opts.branch)} FETCH_HEAD`,
    `else`,
    opts.baseRef
      ? `  if git rev-parse --verify --quiet ${q(`origin/${opts.baseRef}`)} >/dev/null; then git checkout -B ${q(opts.branch)} ${q(`origin/${opts.baseRef}`)}; else git checkout -B ${q(opts.branch)} ${base}; fi`
      : `  git checkout -B ${q(opts.branch)}`,
    `fi`,
  ].join("\n");
}
