import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import type { GitHubUserToken } from "@konductor/schema";
import { GitHubClient, githubApiUrl, githubWebUrl, GitHubError, type FetchLike } from "./client.js";

/**
 * GitHub App authentication: the App JWT, installation tokens (bot reads,
 * webhooks, fallback pushes), member user tokens through OAuth with refresh, and
 * the manifest flow a server instance uses to register its own App.
 */

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/** An RS256 JWT that identifies the App for ten minutes (backdated a minute for clock skew). */
export function appJwt(appId: number, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${base64url(signer.sign(privateKeyPem))}`;
}

type InstallationToken = { token: string; expires_at: string };
const installationTokens = new Map<string, InstallationToken>();

/** A cached installation token, refreshed five minutes before it expires. */
export async function installationToken(app: { app_id: number; private_key: string }, installationId: number, fetcher?: FetchLike): Promise<string> {
  const key = `${app.app_id}:${installationId}`;
  const cached = installationTokens.get(key);
  if (cached && Date.parse(cached.expires_at) - Date.now() > 5 * 60_000) return cached.token;
  const client = new GitHubClient(appJwt(app.app_id, app.private_key), fetcher ? { fetch: fetcher } : {});
  const { data } = await client.rest<InstallationToken>("POST", `/app/installations/${installationId}/access_tokens`);
  installationTokens.set(key, data);
  return data.token;
}

export function clearInstallationTokens(): void {
  installationTokens.clear();
}

export type Installation = { id: number; account: { login: string } | null; repository_selection: string };

export async function listInstallations(app: { app_id: number; private_key: string }, fetcher?: FetchLike): Promise<Installation[]> {
  const client = new GitHubClient(appJwt(app.app_id, app.private_key), fetcher ? { fetch: fetcher } : {});
  const { data } = await client.rest<Installation[]>("GET", "/app/installations?per_page=100");
  return data;
}

/** The installation that covers `owner/name`, or null when the App is not installed there. */
export async function findRepoInstallation(app: { app_id: number; private_key: string }, repo: string, fetcher?: FetchLike): Promise<number | null> {
  const client = new GitHubClient(appJwt(app.app_id, app.private_key), fetcher ? { fetch: fetcher } : {});
  const result = await client.rest<{ id: number }>("GET", `/repos/${repo}/installation`, undefined, { allow: [404] });
  return result.status === 404 ? null : result.data.id;
}

// ---- member OAuth (App user tokens) -------------------------------------------------------

export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state });
  return `${githubWebUrl()}/login/oauth/authorize?${params}`;
}

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
};

function toUserToken(data: TokenResponse, now = Date.now()): GitHubUserToken {
  if (!data.access_token) throw new GitHubError(`GitHub sign-in failed: ${data.error_description ?? data.error ?? "no token returned"}`, 400, data);
  return {
    access_token: data.access_token,
    expires_at: data.expires_in ? new Date(now + data.expires_in * 1000).toISOString() : null,
    refresh_token: data.refresh_token ?? null,
    refresh_token_expires_at: data.refresh_token_expires_in ? new Date(now + data.refresh_token_expires_in * 1000).toISOString() : null,
  };
}

async function postToken(params: Record<string, string>, fetcher: FetchLike = (input, init) => fetch(input, init)): Promise<GitHubUserToken> {
  const response = await fetcher(`${githubWebUrl()}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Konductor" },
    body: JSON.stringify(params),
  });
  return toUserToken((await response.json()) as TokenResponse);
}

export function exchangeOAuthCode(app: { client_id: string; client_secret: string }, code: string, redirectUri: string, fetcher?: FetchLike): Promise<GitHubUserToken> {
  return postToken({ client_id: app.client_id, client_secret: app.client_secret, code, redirect_uri: redirectUri }, fetcher);
}

export function refreshUserToken(app: { client_id: string; client_secret: string }, refreshToken: string, fetcher?: FetchLike): Promise<GitHubUserToken> {
  return postToken({ client_id: app.client_id, client_secret: app.client_secret, grant_type: "refresh_token", refresh_token: refreshToken }, fetcher);
}

/** True when the token expires within five minutes and has a refresh token to renew it. */
export function needsRefresh(token: GitHubUserToken, now = Date.now()): boolean {
  return Boolean(token.expires_at && token.refresh_token && Date.parse(token.expires_at) - now < 5 * 60_000);
}

// ---- App manifest flow ---------------------------------------------------------------------

/**
 * The manifest a server instance registers. Contents, pull requests, and issues are
 * write; checks and metadata are read; `workflows` is never requested, so nothing
 * Konductor pushes can change CI.
 */
export function appManifest(publicUrl: string, name = "Konductor"): Record<string, unknown> {
  const base = publicUrl.replace(/\/+$/, "");
  return {
    name,
    url: base,
    hook_attributes: { url: `${base}/github/webhook`, active: true },
    redirect_url: `${base}/github/app/created`,
    callback_urls: [`${base}/api/auth/me/github/callback`],
    setup_url: `${base}/github/app/installed`,
    request_oauth_on_install: false,
    public: false,
    default_permissions: {
      contents: "write",
      pull_requests: "write",
      issues: "write",
      checks: "read",
      metadata: "read",
    },
    default_events: ["issues", "pull_request", "check_suite", "check_run", "create", "delete", "push"],
  };
}

export function manifestFormUrl(owner: string | null, state: string): string {
  return owner
    ? `${githubWebUrl()}/organizations/${encodeURIComponent(owner)}/settings/apps/new?state=${encodeURIComponent(state)}`
    : `${githubWebUrl()}/settings/apps/new?state=${encodeURIComponent(state)}`;
}

export type ManifestConversion = {
  id: number;
  slug: string;
  client_id: string;
  client_secret: string;
  webhook_secret: string;
  pem: string;
  html_url: string;
  owner: { login: string } | null;
};

/** Trade the manifest flow's one-time code for the App's credentials. */
export async function convertManifestCode(code: string, fetcher?: FetchLike): Promise<ManifestConversion> {
  const client = new GitHubClient(null, fetcher ? { fetch: fetcher } : {});
  const { data } = await client.rest<ManifestConversion>("POST", `/app-manifests/${encodeURIComponent(code)}/conversions`);
  return data;
}

// ---- webhooks --------------------------------------------------------------------------

/** Checks `X-Hub-Signature-256` against the raw body in constant time. */
export function verifyWebhookSignature(secret: string, body: string, signature: string | null): boolean {
  if (!signature?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function signWebhook(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export { githubApiUrl };
