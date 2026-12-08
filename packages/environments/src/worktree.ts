import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  ensureWorktree,
  isGitRepo,
  listWorktrees,
  removeWorktree,
  slugify,
  worktreeBranch,
  worktreePath,
} from "@konductor/agents";
import type { EnvironmentCapabilities } from "@konductor/schema";
import { isDirty } from "./git.js";
import { HostEnvironmentHandle, type HostDeps } from "./host.js";
import { runHostCommand } from "./process.js";
import { EnvironmentError, type EnvironmentProvider, type ProvisionContext, type ReattachContext } from "./types.js";

export const WORKTREE_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: true,
  requires_public_mcp: false,
  remote: false,
};

/** Slug an environment's worktree directory and default branch are named after. */
export function environmentSlug(id: string): string {
  return `env-${slugify(id) || "default"}`;
}

export function sameDir(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(a) === real(b);
}

export type HostCheckout = {
  path: string;
  branch: string;
  /** False when the branch was already checked out elsewhere and that checkout is reused. */
  owned: boolean;
};

/**
 * A git worktree for an environment, built on the `@konductor/agents` worktree helpers.
 * With no branch/base requested it is exactly `ensureWorktree`; otherwise the requested
 * branch is checked out (created from `base_ref` when missing) at the same sibling path.
 */
export async function ensureEnvironmentWorktree(ctx: ProvisionContext, deps: HostDeps = {}): Promise<HostCheckout> {
  const run = deps.run ?? runHostCommand;
  const repo = resolve(ctx.repo_path);
  if (!(await isGitRepo(repo))) {
    throw new EnvironmentError(`${repo} is not a git repository, so it cannot get a worktree environment.`, "worktree");
  }
  const slug = environmentSlug(ctx.id);
  const path = worktreePath(repo, slug);

  if (!ctx.spec.branch && !ctx.spec.base_ref) {
    const tree = await ensureWorktree(repo, slug);
    return { path: tree.path, branch: tree.branch, owned: true };
  }

  const branch = ctx.spec.branch ?? worktreeBranch(slug);
  const elsewhere = (await listWorktrees(repo)).find((tree) => tree.branch === branch);
  if (elsewhere) return { path: elsewhere.path, branch, owned: sameDir(elsewhere.path, path) };
  if (existsSync(path)) return { path, branch, owned: true };

  const exists = (await run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  const args = exists
    ? ["worktree", "add", path, branch]
    : ["worktree", "add", "-b", branch, path, ...(ctx.spec.base_ref ? [ctx.spec.base_ref] : [])];
  const result = await run(["git", "-C", repo, ...args]);
  if (result.code !== 0) {
    throw new EnvironmentError(`git worktree add failed: ${result.stderr.trim()}`, "worktree");
  }
  ctx.onLog?.(`Created worktree ${path} on ${branch}`);
  return { path, branch, owned: true };
}

/** Remove an owned worktree; a dirty one is kept unless `force`. */
export async function removeEnvironmentWorktree(
  repoPath: string,
  checkout: HostCheckout,
  opts: { force?: boolean },
  deps: HostDeps = {},
): Promise<void> {
  const run = deps.run ?? runHostCommand;
  if (!checkout.owned || !existsSync(checkout.path)) return;
  if (opts.force) {
    const result = await run(["git", "-C", resolve(repoPath), "worktree", "remove", "--force", checkout.path]);
    if (result.code !== 0) throw new EnvironmentError(`git worktree remove failed: ${result.stderr.trim()}`, "worktree");
    return;
  }
  if (await isDirty(run, checkout.path)) {
    throw new EnvironmentError(
      `The worktree at ${checkout.path} has uncommitted changes; it was kept. Push or discard them, or destroy with force.`,
      "worktree",
    );
  }
  await removeWorktree(resolve(repoPath), checkout.path);
}

export class WorktreeEnvironmentHandle extends HostEnvironmentHandle {
  readonly kind = "worktree" as const;

  constructor(
    id: string,
    private readonly repoPath: string,
    readonly checkout: HostCheckout,
    env: Record<string, string>,
    private readonly deps: HostDeps = {},
  ) {
    super(id, checkout.path, env, deps);
  }

  /** The branch's checkout is left for the operator; the branch itself is never deleted. */
  destroy(opts: { force?: boolean } = {}): Promise<void> {
    return removeEnvironmentWorktree(this.repoPath, this.checkout, opts, this.deps);
  }
}

export function createWorktreeProvider(deps: HostDeps = {}): EnvironmentProvider {
  const provision = async (ctx: ProvisionContext) => {
    const checkout = await ensureEnvironmentWorktree(ctx, deps);
    return new WorktreeEnvironmentHandle(ctx.id, ctx.repo_path, checkout, ctx.spec.env, deps);
  };
  return {
    kind: "worktree",
    capabilities: WORKTREE_CAPABILITIES,
    async available() {
      const git = await (deps.run ?? runHostCommand)(["git", "--version"]);
      return git.code === 0 ? { ok: true } : { ok: false, reason: "git is not installed on the host." };
    },
    provision,
    async reattach(ctx: ReattachContext) {
      // Re-running provision is idempotent: it finds the existing checkout, or
      // recreates it if it was removed while the host was down.
      if (ctx.workdir && existsSync(ctx.workdir)) {
        const expected = worktreePath(resolve(ctx.repo_path), environmentSlug(ctx.id));
        const branch = ctx.spec.branch ?? worktreeBranch(environmentSlug(ctx.id));
        const checkout = { path: ctx.workdir, branch, owned: sameDir(ctx.workdir, expected) };
        return new WorktreeEnvironmentHandle(ctx.id, ctx.repo_path, checkout, ctx.spec.env, deps);
      }
      return provision(ctx);
    },
  };
}
