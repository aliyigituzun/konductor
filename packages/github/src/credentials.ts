import { spawnSync } from "node:child_process";
import type { AuthUser, KonductorConfig } from "@konductor/schema";
import {
  getAuthUser,
  readGitHubApp,
  readGitHubPersonalToken,
  readGitHubUserToken,
  readProviderSecret,
  writeGitHubUserToken,
  type GitHubAppCredentials,
} from "@konductor/store";
import { installationToken, needsRefresh, refreshUserToken } from "./app.js";
import { GitHubClient, type FetchLike } from "./client.js";

/**
 * Which credential acts for which action (spec "Who does what"):
 * - a member's own actions (push their to-do branch, open their PR, create or
 *   close an issue from the dashboard) use that member's App user token;
 * - reads, webhooks, linked branches, and the fallback push use the installation
 *   token, so GitHub shows `konductor[bot]`;
 * - local instances have no App: they use the member's `gh` login or token.
 * Agents never receive any of these.
 */

export type ActingAs = { client: GitHubClient; token: string; kind: "member" | "installation" | "local"; login: string | null; github_id: number | null };

let fetchOverride: FetchLike | undefined;

/** Tests route every GitHub call through this fetch. */
export function setGitHubFetch(fetcher: FetchLike | undefined): void {
  fetchOverride = fetcher;
}

function clientFor(token: string): GitHubClient {
  return new GitHubClient(token, fetchOverride ? { fetch: fetchOverride } : {});
}

export async function serverApp(): Promise<GitHubAppCredentials | null> {
  return readGitHubApp();
}

/** The installation token client for a project's repo, or null without an App or installation. */
export async function installationClient(config: Pick<KonductorConfig, "github">): Promise<ActingAs | null> {
  const app = await readGitHubApp();
  if (!app || !config.github.installation_id) return null;
  const token = await installationToken(app, config.github.installation_id, fetchOverride);
  return { client: clientFor(token), token, kind: "installation", login: `${app.slug}[bot]`, github_id: null };
}

/** A member's App user token, refreshed when it is about to expire; else their PAT on local instances. */
export async function memberClient(userId: string): Promise<ActingAs | null> {
  const user: AuthUser | null = await getAuthUser(userId);
  if (!user?.github) return null;
  const stored = await readGitHubUserToken(userId);
  if (stored) {
    let token = stored;
    if (needsRefresh(token)) {
      const app = await readGitHubApp();
      if (!app || !token.refresh_token) return null;
      try {
        token = await refreshUserToken(app, token.refresh_token, fetchOverride);
        await writeGitHubUserToken(userId, token);
      } catch {
        return null;
      }
    }
    return { client: clientFor(token.access_token), token: token.access_token, kind: "member", login: user.github.login, github_id: user.github.id };
  }
  // Stored PATs are retired once the instance has an App.
  const pat = (await readGitHubApp()) ? null : await readGitHubPersonalToken(userId);
  if (pat) return { client: clientFor(pat), token: pat, kind: "member", login: user.github.login, github_id: user.github.id };
  return null;
}

/** The host operator's own GitHub login on a local instance: `KONDUCTOR_GITHUB_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`. */
export function localToken(): string | null {
  const env = process.env["KONDUCTOR_GITHUB_TOKEN"] || process.env["GITHUB_TOKEN"] || process.env["GH_TOKEN"];
  if (env?.trim()) return env.trim();
  if (process.env["KONDUCTOR_GITHUB_NO_GH"] === "1") return null;
  try {
    const result = spawnSync("gh", ["auth", "token"], { encoding: "utf-8", timeout: 5_000 });
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** Local instances: env or gh login, else a token stored under Configuration › Integrations. */
export async function localClient(projectId?: string): Promise<ActingAs | null> {
  // Instances with an App act only as members or the bot, never the operator's own login.
  if (await readGitHubApp()) return null;
  let token = localToken();
  if (!token) {
    const scopes = [...(projectId ? [`integration-project-${projectId}`] : []), "integration-project_space-personal", "integration-host-local"];
    for (const scope of scopes) {
      token = await readProviderSecret(scope, "github");
      if (token) break;
    }
  }
  return token ? { client: clientFor(token), token, kind: "local", login: null, github_id: null } : null;
}

/** Who reads a project's repo: the installation, else the local login. */
export async function readerClient(config: Pick<KonductorConfig, "github" | "project_id">): Promise<ActingAs | null> {
  return (await installationClient(config)) ?? (await localClient(config.project_id));
}

/**
 * Who acts for a member: their own token, else (fallback) the installation, else
 * the local login. `fallback` says the action is not attributed to the member.
 */
export async function actingClient(config: Pick<KonductorConfig, "github" | "project_id">, userId: string | null): Promise<(ActingAs & { fallback: boolean }) | null> {
  if (userId) {
    const member = await memberClient(userId);
    if (member) return { ...member, fallback: false };
  }
  const installation = await installationClient(config);
  if (installation) return { ...installation, fallback: Boolean(userId) };
  const local = await localClient(config.project_id);
  return local ? { ...local, fallback: false } : null;
}
