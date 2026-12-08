import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectProcess } from "./process.js";
import { createLocalProvider } from "./local.js";
import { createWorktreeProvider, environmentSlug } from "./worktree.js";
import { worktreePath } from "@konductor/agents";
import { EnvironmentError, recordFields } from "./types.js";
import { context, sh, tempRepo } from "./test-helpers.js";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

function repo() {
  const made = tempRepo();
  cleanups.push(made.cleanup);
  return made;
}

describe("local provider", () => {
  test("runs in place, spawns with piped stdio, and destroy is a no-op", async () => {
    const { repo: path } = repo();
    const provider = createLocalProvider();
    expect(await provider.available(context().settings, async () => null)).toEqual({ ok: true });
    const handle = await provider.provision(context({ repo_path: path, spec: { kind: "local", env: { FOO: "bar" } } }));
    expect(handle.workdir).toBe(path);
    expect(handle.external_id).toBeNull();
    expect(recordFields(handle)).toEqual({ external_id: null, workdir: path, state: "ready" });

    const proc = handle.spawn(["sh", "-c", 'read line; echo "$line $FOO"; pwd; echo err >&2'], {});
    const result = await collectProcess(proc, 5_000, "hi\n");
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("hi bar");
    expect(realpathSync(result.stdout.split("\n")[1]!)).toBe(realpathSync(path));
    expect(result.stderr.trim()).toBe("err");

    const exec = await handle.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"]);
    expect(exec.stdout.trim()).toBe("main");
    expect(await handle.status()).toBe("ready");

    await handle.destroy();
    expect(existsSync(path)).toBe(true);
    expect(handle.takeoverCommand(["claude"])).toEqual(["tmux", "new-session", "-A", "-s", "konductor-env-env1", "-c", path, "claude"]);
  });

  test("exec reports a timeout", async () => {
    const { repo: path } = repo();
    const handle = await createLocalProvider().provision(context({ repo_path: path }));
    const result = await handle.exec(["sleep", "5"], { timeoutMs: 100 });
    expect(result.code).toBeNull();
    expect(result.stderr).toContain("timed out");
  });

  test("kill stops a spawned process", async () => {
    const { repo: path } = repo();
    const handle = await createLocalProvider().provision(context({ repo_path: path }));
    const proc = handle.spawn(["sleep", "30"], {});
    proc.kill("SIGTERM");
    expect(await proc.exited).toBeNull();
  });
});

describe("worktree provider", () => {
  test("creates a worktree on a konductor branch, syncs back by push, and removes when clean", async () => {
    const { repo: path, remote } = repo();
    const provider = createWorktreeProvider();
    expect((await provider.available(context().settings, async () => null)).ok).toBe(true);
    const handle = await provider.provision(context({ repo_path: path }));
    expect(handle.workdir).toBe(worktreePath(path, environmentSlug("env1")));
    expect(sh(handle.workdir, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("konductor/env-env1");

    writeFileSync(join(handle.workdir, "work.txt"), "done\n");
    const pushed = await handle.syncBack({ branch: "konductor/env-env1", message: "agent work" });
    expect(pushed.pushed).toBe(true);
    expect(sh(remote, "git", "log", "--format=%s", "-1", "konductor/env-env1")).toBe("agent work");

    // Reattach finds the same checkout.
    const again = await provider.reattach({ ...context({ repo_path: path }), external_id: null, workdir: handle.workdir });
    expect(again.workdir).toBe(handle.workdir);

    await handle.destroy();
    expect(existsSync(handle.workdir)).toBe(false);
  });

  test("checks out a requested branch from base_ref and keeps a dirty worktree unless forced", async () => {
    const { repo: path } = repo();
    sh(path, "git", "checkout", "-b", "base");
    writeFileSync(join(path, "base.txt"), "base\n");
    sh(path, "git", "add", "-A");
    sh(path, "git", "commit", "-m", "base commit");
    sh(path, "git", "checkout", "main");

    const provider = createWorktreeProvider();
    const handle = await provider.provision(context({ repo_path: path, spec: { branch: "feature/x", base_ref: "base" } }));
    expect(sh(handle.workdir, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/x");
    expect(existsSync(join(handle.workdir, "base.txt"))).toBe(true);

    writeFileSync(join(handle.workdir, "dirty.txt"), "x\n");
    await expect(handle.destroy()).rejects.toBeInstanceOf(EnvironmentError);
    expect(existsSync(handle.workdir)).toBe(true);
    await handle.destroy({ force: true });
    expect(existsSync(handle.workdir)).toBe(false);
  });

  test("reuses the checkout that already has the branch and never removes it", async () => {
    const { repo: path } = repo();
    const handle = await createWorktreeProvider().provision(context({ repo_path: path, spec: { branch: "main" } }));
    expect(realpathSync(handle.workdir)).toBe(realpathSync(path));
    await handle.destroy({ force: true });
    expect(existsSync(path)).toBe(true);
  });

  test("syncBack without a remote reports why nothing was pushed", async () => {
    const { repo: path } = repo();
    sh(path, "git", "remote", "remove", "origin");
    const handle = await createWorktreeProvider().provision(context({ repo_path: path }));
    const result = await handle.syncBack({ branch: "konductor/env-env1" });
    expect(result.pushed).toBe(false);
    expect(result.detail).toContain("no origin");
    await handle.destroy();
  });

  test("refuses a non-git directory", async () => {
    const { root } = repo();
    await expect(createWorktreeProvider().provision(context({ repo_path: root }))).rejects.toBeInstanceOf(EnvironmentError);
  });
});
