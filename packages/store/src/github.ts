import {
  GitHubAppSchema,
  GitHubIssueLinkSchema,
  GitHubUserTokenSchema,
  type GitHubApp,
  type GitHubIssueLink,
  type GitHubUserToken,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { readSecret, removeSecret, writeSecret } from "./instance.js";
import { GLOBAL_DATABASE, repoLocal } from "./paths.js";
import { readProviderSecret, removeProviderSecret, writeProviderSecret } from "./provider-secrets.js";
import { userGitHubSecretScope } from "./user-profiles.js";

/**
 * GitHub state Konductor keeps: feature → issue links (project database, overlaid
 * on the status snapshot so whole-snapshot writers cannot drop them), a small
 * cache of issue and pull request reads (project database), the webhook delivery
 * log (host database), the server's App credentials, and members' App user tokens
 * (host secrets).
 */

// ---- feature → issue links --------------------------------------------------------

export async function listFeatureIssueLinks(cwd: string): Promise<Map<string, GitHubIssueLink>> {
  return withDatabase(repoLocal(cwd).database, (db) => new Map(
    db.query<{ feature_id: string; body: string }, []>("SELECT feature_id, body FROM feature_issue_links").all()
      .map((row) => [row.feature_id, GitHubIssueLinkSchema.parse(JSON.parse(row.body))] as const),
  ));
}

export async function getFeatureIssueLink(cwd: string, featureId: string): Promise<GitHubIssueLink | null> {
  return withDatabase(repoLocal(cwd).database, (db) => {
    const row = db.query<{ body: string }, [string]>("SELECT body FROM feature_issue_links WHERE feature_id = ?").get(featureId);
    return row ? GitHubIssueLinkSchema.parse(JSON.parse(row.body)) : null;
  });
}

export async function setFeatureIssueLink(cwd: string, featureId: string, link: GitHubIssueLink | null): Promise<void> {
  withDatabase(repoLocal(cwd).database, (db) => {
    if (!link) {
      db.query("DELETE FROM feature_issue_links WHERE feature_id = ?").run(featureId);
      return;
    }
    db.query("INSERT INTO feature_issue_links (feature_id, body) VALUES (?, ?) ON CONFLICT(feature_id) DO UPDATE SET body = excluded.body")
      .run(featureId, JSON.stringify(GitHubIssueLinkSchema.parse(link)));
  });
}

/** The feature linked to `repo#number`, if any. */
export async function findFeatureByIssue(cwd: string, repo: string, number: number): Promise<{ feature_id: string; link: GitHubIssueLink } | null> {
  for (const [featureId, link] of await listFeatureIssueLinks(cwd)) {
    if (link.repo.toLowerCase() === repo.toLowerCase() && link.number === number) return { feature_id: featureId, link };
  }
  return null;
}

// ---- cache ------------------------------------------------------------------------

export type CachedRead<T> = { body: T; etag: string | null; updated_at: number };

export async function readGitHubCache<T>(cwd: string, key: string): Promise<CachedRead<T> | null> {
  return withDatabase(repoLocal(cwd).database, (db) => {
    const row = db.query<{ body: string; etag: string | null; updated_at: number }, [string]>("SELECT body, etag, updated_at FROM github_cache WHERE key = ?").get(key);
    return row ? { body: JSON.parse(row.body) as T, etag: row.etag, updated_at: row.updated_at } : null;
  });
}

export async function writeGitHubCache(cwd: string, key: string, body: unknown, etag: string | null): Promise<void> {
  withDatabase(repoLocal(cwd).database, (db) => {
    db.query("INSERT INTO github_cache (key, etag, updated_at, body) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET etag = excluded.etag, updated_at = excluded.updated_at, body = excluded.body")
      .run(key, etag, Date.now(), JSON.stringify(body ?? null));
  });
}

// ---- webhook deliveries -------------------------------------------------------------

const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Record a delivery. False when this delivery id was already seen (GitHub retries);
 * the caller then skips it. Deliveries older than seven days are pruned.
 */
export async function recordGitHubDelivery(id: string, event: string, body: string, now = Date.now()): Promise<boolean> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    db.query("DELETE FROM github_deliveries WHERE received_at < ?").run(now - DELIVERY_RETENTION_MS);
    const inserted = db.query("INSERT OR IGNORE INTO github_deliveries (id, event, received_at, body) VALUES (?, ?, ?, ?)").run(id, event, now, body);
    return inserted.changes > 0;
  }).immediate());
}

export async function markGitHubDelivery(id: string, error: string | null): Promise<void> {
  withDatabase(GLOBAL_DATABASE, (db) => {
    db.query("UPDATE github_deliveries SET processed_at = ?, error = ? WHERE id = ?").run(Date.now(), error, id);
  });
}

export type GitHubDelivery = { id: string; event: string; received_at: number; processed_at: number | null; error: string | null; body: string };

export async function listGitHubDeliveries(limit = 50): Promise<GitHubDelivery[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<GitHubDelivery, [number]>(
    "SELECT id, event, received_at, processed_at, error, body FROM github_deliveries ORDER BY received_at DESC LIMIT ?",
  ).all(limit));
}

export async function getGitHubDelivery(id: string): Promise<GitHubDelivery | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<GitHubDelivery, [string]>(
    "SELECT id, event, received_at, processed_at, error, body FROM github_deliveries WHERE id = ?",
  ).get(id) ?? null);
}

// ---- the server's GitHub App ----------------------------------------------------------

const APP_SECRET = "github-app";
const APP_REF = `host/${APP_SECRET}`;

export type GitHubAppCredentials = GitHubApp & { private_key: string; client_secret: string; webhook_secret: string };

export async function readGitHubApp(): Promise<GitHubAppCredentials | null> {
  const raw = await readSecret(APP_REF);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const app = GitHubAppSchema.parse(parsed);
    const { private_key, client_secret, webhook_secret } = parsed;
    if (typeof private_key !== "string" || typeof client_secret !== "string" || typeof webhook_secret !== "string") return null;
    return { ...app, private_key, client_secret, webhook_secret };
  } catch {
    return null;
  }
}

/** Public metadata only, for status and the dashboard. */
export async function readGitHubAppInfo(): Promise<GitHubApp | null> {
  const app = await readGitHubApp();
  if (!app) return null;
  return GitHubAppSchema.parse(app);
}

export async function writeGitHubApp(app: GitHubAppCredentials): Promise<GitHubApp> {
  const metadata = GitHubAppSchema.parse(app);
  await writeSecret(APP_SECRET, JSON.stringify({ ...metadata, private_key: app.private_key, client_secret: app.client_secret, webhook_secret: app.webhook_secret }));
  return metadata;
}

export async function removeGitHubApp(): Promise<void> {
  await removeSecret(APP_REF);
}

// ---- members' App user tokens -----------------------------------------------------------

const USER_TOKEN_PROVIDER = "github-app";

export async function readGitHubUserToken(userId: string): Promise<GitHubUserToken | null> {
  const raw = await readProviderSecret(userGitHubSecretScope(userId), USER_TOKEN_PROVIDER);
  if (!raw) return null;
  try {
    return GitHubUserTokenSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function writeGitHubUserToken(userId: string, token: GitHubUserToken): Promise<void> {
  await writeProviderSecret(userGitHubSecretScope(userId), USER_TOKEN_PROVIDER, JSON.stringify(GitHubUserTokenSchema.parse(token)));
}

export async function removeGitHubUserToken(userId: string): Promise<void> {
  await removeProviderSecret(userGitHubSecretScope(userId), USER_TOKEN_PROVIDER);
}

/** A member's legacy personal access token (local instances only). */
export async function readGitHubPersonalToken(userId: string): Promise<string | null> {
  return readProviderSecret(userGitHubSecretScope(userId), "github");
}

// ---- App registration (manifest flow) state --------------------------------------------

const SETUP_SECRET = "github-app-setup";
const SETUP_REF = `host/${SETUP_SECRET}`;

/**
 * A one-time state for registering the App. Whoever holds it (the operator who ran
 * `konductor setup --server`, or an administrator in the dashboard) may finish the
 * manifest flow within an hour.
 */
export async function createGitHubAppSetupState(owner: string | null = null): Promise<string> {
  const state = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  await writeSecret(SETUP_SECRET, JSON.stringify({ state, owner, expires_at: Date.now() + 60 * 60_000 }));
  return state;
}

export async function readGitHubAppSetupState(state: string): Promise<{ owner: string | null } | null> {
  const raw = await readSecret(SETUP_REF);
  if (!raw || !state) return null;
  try {
    const parsed = JSON.parse(raw) as { state: string; owner: string | null; expires_at: number };
    return parsed.state === state && parsed.expires_at > Date.now() ? { owner: parsed.owner } : null;
  } catch {
    return null;
  }
}

export async function clearGitHubAppSetupState(): Promise<void> {
  await removeSecret(SETUP_REF);
}
