import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ACCOUNT_PERMISSIONS, UpdateEntrySchema } from "@konductor/schema";
import { GLOBAL_DATABASE } from "./paths.js";
import { inferUpdateTags } from "./update-tags.js";
import { backfillUpdates } from "./update-backfill.js";
import { backfillRunSessions } from "./session-backfill.js";

/** Connections are scoped to an operation, so repo deletion and test cleanup never
 * leave cached connections pointing at unlinked databases. Callbacks must be sync. */
export function withDatabase<T>(path: string, work: (db: Database) => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    if (version > 16) throw new Error(`Unsupported Konductor database version ${version}: ${path}`);
    if (version < 1) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS imports (source TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));
        CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, repo_path TEXT NOT NULL, started_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS runs_repo_started ON runs(repo_path, started_at DESC);
        CREATE INDEX IF NOT EXISTS runs_started ON runs(started_at DESC);
        CREATE TABLE IF NOT EXISTS updates (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        PRAGMA user_version = 1;
      `);
    }).immediate();
    if (version < 2) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS access_tokens (
          id TEXT PRIMARY KEY,
          token_prefix TEXT NOT NULL UNIQUE,
          token_hash TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS access_tokens_prefix ON access_tokens(token_prefix);
        CREATE TABLE IF NOT EXISTS token_audit_events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          occurred_at INTEGER NOT NULL,
          actor_token_id TEXT,
          project_id TEXT,
          action TEXT NOT NULL,
          outcome TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS token_audit_project_time
          ON token_audit_events(project_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS token_audit_actor_time
          ON token_audit_events(actor_token_id, occurred_at DESC);
        PRAGMA user_version = 2;
      `);
    }).immediate();
    if (version < 3) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS configuration_scopes (
          scope_type TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body)),
          PRIMARY KEY(scope_type, scope_id)
        );
        CREATE TABLE IF NOT EXISTS auth_users (
          id TEXT PRIMARY KEY,
          scope_type TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          email TEXT NOT NULL,
          credential_hash TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body)),
          UNIQUE(scope_type, scope_id, email)
        );
        CREATE INDEX IF NOT EXISTS auth_users_scope
          ON auth_users(scope_type, scope_id);
        PRAGMA user_version = 3;
      `);
    }).immediate();
    if (version < 4) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS decisions (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS decisions_status_created ON decisions(status, created_at DESC);
        PRAGMA user_version = 4;
      `);
    }).immediate();
    if (version < 5) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS preview_instances (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          port INTEGER NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS preview_instances_status ON preview_instances(status);
        CREATE INDEX IF NOT EXISTS preview_instances_project_created ON preview_instances(project_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS review_sessions (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS review_sessions_created ON review_sessions(created_at DESC);
        CREATE TABLE IF NOT EXISTS change_requests (
          id TEXT PRIMARY KEY,
          review_session_id TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS change_requests_session_created ON change_requests(review_session_id, created_at DESC);
        PRAGMA user_version = 5;
      `);
    }).immediate();
    if (version < 6) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS todos (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        PRAGMA user_version = 6;
      `);
    }).immediate();
    if (version < 6) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS auth_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          secret_hash TEXT NOT NULL UNIQUE,
          expires_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
        CREATE INDEX IF NOT EXISTS auth_sessions_expires ON auth_sessions(expires_at);
        PRAGMA user_version = 6;
      `);
    }).immediate();
    // Backfill subject/action on updates written before those fields existed, so
    // dashboard filters cover the whole feed. Rows the classifier cannot place
    // are left untagged rather than guessed.
    if (version < 7) db.transaction(() => {
      const rows = db.query<{ id: string; body: string }, []>("SELECT id, body FROM updates").all();
      const write = db.query("UPDATE updates SET body = ? WHERE id = ?");
      for (const row of rows) {
        const parsed = UpdateEntrySchema.safeParse(JSON.parse(row.body));
        if (!parsed.success) continue;
        const tags = inferUpdateTags(parsed.data);
        if (!tags.subject && !tags.action) continue;
        write.run(JSON.stringify({ ...parsed.data, ...tags }), row.id);
      }
      db.exec("PRAGMA user_version = 7");
    }).immediate();
    // Re-classify with the wider rule set and reconstruct feature history from the
    // status snapshot backups next to this database.
    if (version < 8) db.transaction(() => {
      backfillUpdates(db, dirname(dirname(path)));
      db.exec("PRAGMA user_version = 8");
    }).immediate();
    // Project spaces created from the `/root` super-admin route: a named container
    // for a `project_space` configuration scope, its users, and its registered projects.
    if (version < 9) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_spaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS project_spaces_created ON project_spaces(created_at DESC);
        PRAGMA user_version = 9;
      `);
    }).immediate();
    // Run bodies remain the authoritative, backwards-compatible record, while
    // this relation makes multi-feature assignments durable and queryable.
    if (version < 10) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS run_feature_items (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          feature_item_id TEXT NOT NULL,
          PRIMARY KEY(run_id, feature_item_id)
        );
        CREATE INDEX IF NOT EXISTS run_feature_items_feature_run
          ON run_feature_items(feature_item_id, run_id);
      `);
      const rows = db.query<{ id: string; body: string }, []>("SELECT id, body FROM runs").all();
      const insert = db.query("INSERT OR IGNORE INTO run_feature_items (run_id, feature_item_id) VALUES (?, ?)");
      for (const row of rows) {
        const raw = JSON.parse(row.body) as { feature_item_id?: unknown; feature_item_ids?: unknown };
        const ids = Array.isArray(raw.feature_item_ids)
          ? raw.feature_item_ids.filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
          : typeof raw.feature_item_id === "string" && raw.feature_item_id.trim()
            ? [raw.feature_item_id]
            : [];
        for (const featureItemId of new Set(ids)) insert.run(row.id, featureItemId);
      }
      db.exec("PRAGMA user_version = 10");
    }).immediate();
    // v2 sessions, event log, environments and project memory. The ladder runs on
    // both the host and every project database, so all tables exist in both; only
    // the host database holds sessions/events/environments rows and only project
    // databases hold memory rows. Every existing run becomes one session.
    if (version < 11) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS sessions_project_updated ON sessions(project_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS session_events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          run_id TEXT,
          at INTEGER NOT NULL,
          type TEXT NOT NULL,
          payload TEXT NOT NULL CHECK(json_valid(payload)),
          PRIMARY KEY(session_id, seq)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS session_events_type ON session_events(session_id, type);
        CREATE INDEX IF NOT EXISTS runs_session ON runs(json_extract(body, '$.session_id'));
        CREATE TABLE IF NOT EXISTS environments (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS environments_project ON environments(project_id);
        CREATE TABLE IF NOT EXISTS memory_entries (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          project_id TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS memory_entries_project_status
          ON memory_entries(project_id, status, updated_at DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title, body, tags);
        CREATE TRIGGER IF NOT EXISTS memory_fts_insert AFTER INSERT ON memory_entries BEGIN
          INSERT INTO memory_fts(rowid, title, body, tags) VALUES (
            new.sequence, json_extract(new.body, '$.title'), json_extract(new.body, '$.body'),
            (SELECT group_concat(value, ' ') FROM json_each(new.body, '$.tags')));
        END;
        CREATE TRIGGER IF NOT EXISTS memory_fts_update AFTER UPDATE ON memory_entries BEGIN
          DELETE FROM memory_fts WHERE rowid = old.sequence;
          INSERT INTO memory_fts(rowid, title, body, tags) VALUES (
            new.sequence, json_extract(new.body, '$.title'), json_extract(new.body, '$.body'),
            (SELECT group_concat(value, ' ') FROM json_each(new.body, '$.tags')));
        END;
        CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memory_entries BEGIN
          DELETE FROM memory_fts WHERE rowid = old.sequence;
        END;
        CREATE TABLE IF NOT EXISTS memory_digests (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body)),
          UNIQUE(project_id, version)
        );
      `);
      backfillRunSessions(db);
      db.exec("PRAGMA user_version = 11");
    }).immediate();
    // Agent ownership and approvals: who caused each session event, durable approval
    // requests, and per-branch session leases. Host-database tables; the ladder
    // creates them in project databases too, where they stay empty.
    if (version < 12) db.transaction(() => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(session_events)").all().map((row) => row.name);
      if (!columns.includes("actor")) db.exec("ALTER TABLE session_events ADD COLUMN actor TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS approvals (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          session_id TEXT,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS approvals_project_status ON approvals(project_id, status, created_at DESC);
        CREATE INDEX IF NOT EXISTS approvals_session ON approvals(session_id, status);
        CREATE TABLE IF NOT EXISTS branch_leases (
          project_id TEXT NOT NULL,
          branch TEXT NOT NULL,
          session_id TEXT NOT NULL,
          acquired_at INTEGER NOT NULL,
          PRIMARY KEY(project_id, branch)
        );
        PRAGMA user_version = 12;
      `);
    }).immediate();
    // GitHub integration. Project databases hold feature → issue links (overlaid on
    // the status snapshot) and the issue/PR cache; the host database holds the
    // webhook delivery log. Both files get every table.
    if (version < 13) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS feature_issue_links (
          feature_id TEXT PRIMARY KEY,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE TABLE IF NOT EXISTS github_cache (
          key TEXT PRIMARY KEY,
          etag TEXT,
          updated_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE TABLE IF NOT EXISTS github_deliveries (
          id TEXT PRIMARY KEY,
          event TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          processed_at INTEGER,
          error TEXT,
          body TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS github_deliveries_received ON github_deliveries(received_at);
        PRAGMA user_version = 13;
      `);
    }).immediate();
    // Modules. Which module migrations a project has run; the migrations themselves
    // live with each module (`modules.ts`) and run when the module is switched on.
    if (version < 14) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS module_migrations (
          project_id TEXT NOT NULL,
          module_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          applied_at INTEGER NOT NULL,
          PRIMARY KEY(project_id, module_id, version)
        );
        PRAGMA user_version = 14;
      `);
    }).immediate();
    // Trace context on session events. Ids are derived from the session, run and seq
    // unless an event arrived with its own (from the fleet), which these columns keep.
    if (version < 15) db.transaction(() => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(session_events)").all().map((row) => row.name);
      if (!columns.includes("trace_id")) db.exec("ALTER TABLE session_events ADD COLUMN trace_id TEXT");
      if (!columns.includes("span_id")) db.exec("ALTER TABLE session_events ADD COLUMN span_id TEXT");
      if (!columns.includes("parent_span_id")) db.exec("ALTER TABLE session_events ADD COLUMN parent_span_id TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS session_events_trace ON session_events(trace_id) WHERE trace_id IS NOT NULL");
      db.exec("PRAGMA user_version = 15");
    }).immediate();
    // Persistent agents and task runs, the chat bots that speak for them, linked
    // chat accounts, and the chat threads mapped to sessions (PERSISTENT_AGENTS_IMPLEMENTATION.md).
    if (version < 16) db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS persistent_agents (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          status TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS persistent_agents_project ON persistent_agents(project_id);
        CREATE TABLE IF NOT EXISTS persistent_agent_versions (
          agent_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body)),
          PRIMARY KEY(agent_id, version)
        );
        CREATE TABLE IF NOT EXISTS task_template_versions (
          project_id TEXT NOT NULL,
          template_id TEXT NOT NULL,
          hash TEXT NOT NULL,
          version TEXT NOT NULL,
          seen_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body)),
          PRIMARY KEY(project_id, template_id, hash)
        );
        CREATE TABLE IF NOT EXISTS task_runs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          template_id TEXT NOT NULL,
          agent_id TEXT,
          session_id TEXT,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS task_runs_project_created ON task_runs(project_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS task_runs_session ON task_runs(session_id);
        CREATE INDEX IF NOT EXISTS task_runs_agent_created ON task_runs(agent_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS chat_bots (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE TABLE IF NOT EXISTS chat_links (
          channel TEXT NOT NULL,
          external_user_id TEXT NOT NULL,
          user_id TEXT,
          body TEXT NOT NULL CHECK(json_valid(body)),
          PRIMARY KEY(channel, external_user_id)
        );
        CREATE TABLE IF NOT EXISTS chat_link_tokens (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT,
          label TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_threads (
          id TEXT PRIMARY KEY,
          place TEXT NOT NULL UNIQUE,
          session_id TEXT,
          task_run_id TEXT,
          body TEXT NOT NULL CHECK(json_valid(body))
        );
        CREATE INDEX IF NOT EXISTS chat_threads_session ON chat_threads(session_id);
        CREATE INDEX IF NOT EXISTS chat_threads_task_run ON chat_threads(task_run_id);
        CREATE TABLE IF NOT EXISTS chat_cursors (
          bot_id TEXT PRIMARY KEY,
          cursor TEXT NOT NULL
        );
        PRAGMA user_version = 16;
      `);
    }).immediate();
    if (path === GLOBAL_DATABASE) grantAccountPermissions(db);
    return work(db);
  } finally {
    db.close();
  }
}

/**
 * Members could always edit their own profile before that became a permission, so
 * sets saved earlier receive it once. Later sets hold whatever the form chose.
 */
function grantAccountPermissions(db: Database): void {
  importOnce(db, "auth_users#account-permissions", () => {
    for (const row of db.query<{ id: string; body: string }, []>("SELECT id, body FROM auth_users").all()) {
      const user = JSON.parse(row.body) as { permission_sets?: Array<{ permissions: string[] }> };
      if (!user.permission_sets?.length) continue;
      for (const set of user.permission_sets) set.permissions = [...new Set([...set.permissions, ...ACCOUNT_PERMISSIONS])];
      db.query("UPDATE auth_users SET body = ? WHERE id = ?").run(JSON.stringify(user), row.id);
    }
  });
}

/** Import and marker commit together. Failed validation leaves the source retryable.
 * Legacy files remain untouched and are never treated as newer than DB records. */
export function importOnce(db: Database, source: string, work: () => void): void {
  if (db.query("SELECT 1 FROM imports WHERE source = ?").get(source)) return;
  db.transaction(() => {
    if (db.query("SELECT 1 FROM imports WHERE source = ?").get(source)) return;
    try {
      work();
    } catch (error) {
      throw new Error(`Failed to import legacy state from ${source}: ${String(error)}`, { cause: error });
    }
    db.query("INSERT INTO imports (source) VALUES (?)").run(source);
  }).immediate();
}

export function legacyJson(path: string): unknown | undefined {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : undefined;
}

export function readDocument<T>(db: Database, key: string, parse: (value: unknown) => T): T | null {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM documents WHERE key = ?").get(key);
  return row ? parse(JSON.parse(row.body)) : null;
}

export function writeDocument(db: Database, key: string, value: unknown): void {
  db.query("INSERT INTO documents VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body")
    .run(key, JSON.stringify(value));
}

export function importDocument<T>(db: Database, key: string, path: string, parse: (value: unknown) => T): void {
  importOnce(db, path, () => {
    const raw = legacyJson(path);
    if (raw !== undefined && !db.query("SELECT 1 FROM documents WHERE key = ?").get(key)) {
      writeDocument(db, key, parse(raw));
    }
  });
}
