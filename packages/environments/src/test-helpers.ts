import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvironmentProviderSettingsSchema, EnvironmentSpecSchema, type EnvironmentProviderSettings } from "@konductor/schema";
import type { ProvisionContext } from "./types.js";

export function sh(cwd: string, ...argv: string[]): string {
  const result = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A temp repo with one commit on `main` and a bare `origin`. Call `cleanup` when done. */
export function tempRepo(): { root: string; repo: string; remote: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "konductor-env-"));
  const repo = join(root, "project");
  const remote = join(root, "origin.git");
  sh(root, "git", "init", "--bare", "-b", "main", remote);
  sh(root, "git", "init", "-b", "main", repo);
  sh(repo, "git", "config", "user.email", "test@example.com");
  sh(repo, "git", "config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "hello\n");
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-m", "init");
  sh(repo, "git", "remote", "add", "origin", remote);
  sh(repo, "git", "push", "-u", "origin", "main");
  return { root, repo, remote, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function settings(overrides: Record<string, unknown> = {}): EnvironmentProviderSettings {
  return EnvironmentProviderSettingsSchema.parse(overrides);
}

export function context(partial: Omit<Partial<ProvisionContext>, "spec"> & { spec?: Record<string, unknown> } = {}): ProvisionContext {
  const { spec, ...rest } = partial;
  return {
    id: "env1",
    repo_path: "/nonexistent",
    repo_remote_url: null,
    settings: settings(),
    secrets: async () => null,
    ...rest,
    spec: EnvironmentSpecSchema.parse({ kind: "worktree", project_id: "proj", ...(spec ?? {}) }),
  };
}
