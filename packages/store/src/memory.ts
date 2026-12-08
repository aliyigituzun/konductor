import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  MemoryDigestSchema,
  MemoryEntrySchema,
  MemorySearchSchema,
  MemorySourceSchema,
  MemoryWriteSchema,
  type MemoryDigest,
  type MemoryEntry,
  type MemorySource,
  type MemoryStatus,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { repoLocal } from "./paths.js";
import { getProject } from "./registry.js";

/**
 * Project memory lives in the project's `.konductor/state.sqlite`. Callers address
 * it by project id; the repository is resolved through the host registry.
 */

async function withMemory<T>(projectId: string, work: (db: Database) => T): Promise<T> {
  const project = await getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return withDatabase(repoLocal(project.repo_path).database, work);
}

function select(db: Database, projectId: string, id: string): MemoryEntry | null {
  const row = db.query<{ body: string }, [string, string]>(
    "SELECT body FROM memory_entries WHERE id = ? AND project_id = ?",
  ).get(id, projectId);
  return row ? MemoryEntrySchema.parse(JSON.parse(row.body)) : null;
}

function put(db: Database, entry: MemoryEntry): MemoryEntry {
  const parsed = MemoryEntrySchema.parse(entry);
  db.query(`INSERT INTO memory_entries (id, project_id, status, updated_at, body) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, status = excluded.status,
      updated_at = excluded.updated_at, body = excluded.body`)
    .run(parsed.id, parsed.project_id, parsed.status, Date.parse(parsed.updated_at), JSON.stringify(parsed));
  return parsed;
}

function selectAll(db: Database, projectId: string, statuses?: MemoryStatus[]): MemoryEntry[] {
  const filter = statuses && statuses.length > 0 ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : "";
  return db.query<{ body: string }, string[]>(
    `SELECT body FROM memory_entries WHERE project_id = ?${filter} ORDER BY updated_at DESC, id`,
  ).all(projectId, ...(statuses ?? [])).map((row) => MemoryEntrySchema.parse(JSON.parse(row.body)));
}

/**
 * Create an entry, or update one when `write.id` names an existing entry. Every id
 * in `supersedes` moves to `superseded` (pinned entries included: superseding is an
 * explicit writer decision, unlike consolidation). Entries are never deleted.
 */
export async function writeMemory(
  projectId: string,
  input: typeof MemoryWriteSchema._input,
  source: typeof MemorySourceSchema._input = {},
): Promise<MemoryEntry> {
  const write = MemoryWriteSchema.parse(input);
  const parsedSource: MemorySource = MemorySourceSchema.parse(source);
  return withMemory(projectId, (db) => db.transaction(() => {
    const now = new Date().toISOString();
    const existing = write.id ? select(db, projectId, write.id) : null;
    const supersedes = write.supersedes.filter((id) => id !== write.id);
    for (const id of supersedes) {
      if (!select(db, projectId, id)) throw new Error(`Memory entry not found: ${id}`);
    }
    const entry = put(db, existing
      ? {
        ...existing,
        kind: write.kind,
        title: write.title,
        body: write.body,
        tags: write.tags,
        confidence: write.confidence ?? existing.confidence,
        supersedes: [...new Set([...existing.supersedes, ...supersedes])],
        expires_at: write.expires_at === undefined ? existing.expires_at : write.expires_at,
        source: parsedSource,
        status: existing.status === "archived" ? "archived" : "active",
        updated_at: now,
      }
      : MemoryEntrySchema.parse({
        id: write.id ?? `mem_${randomUUID()}`,
        project_id: projectId,
        kind: write.kind,
        title: write.title,
        body: write.body,
        tags: write.tags,
        source: parsedSource,
        confidence: write.confidence,
        supersedes,
        expires_at: write.expires_at ?? null,
        created_at: now,
        updated_at: now,
      }));
    for (const id of supersedes) {
      const old = select(db, projectId, id)!;
      if (old.status !== "superseded") put(db, { ...old, status: "superseded", updated_at: now });
    }
    return entry;
  }).immediate());
}

export async function getMemory(projectId: string, id: string): Promise<MemoryEntry | null> {
  return withMemory(projectId, (db) => select(db, projectId, id));
}

export interface ListMemoryOptions {
  /** Defaults to every status. */
  status?: MemoryStatus | MemoryStatus[];
  pinned?: boolean;
}

/** Most recently updated first. */
export async function listMemory(projectId: string, options: ListMemoryOptions = {}): Promise<MemoryEntry[]> {
  const statuses = options.status === undefined ? undefined : [options.status].flat();
  return withMemory(projectId, (db) => selectAll(db, projectId, statuses)
    .filter((entry) => options.pinned === undefined || entry.pinned === options.pinned));
}

/** Quote each word so operator input can never be parsed as FTS5 syntax. */
function ftsQuery(query: string): string | null {
  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return terms.length > 0 ? terms.map((term) => `"${term}"*`).join(" OR ") : null;
}

/**
 * Full-text search over title, body and tags, ranked by bm25. An empty query lists
 * by recency. `kinds` matches any listed kind; `tags` requires every listed tag.
 * Returned entries get `last_used_at` set to now.
 */
export async function searchMemory(projectId: string, input: typeof MemorySearchSchema._input = {}): Promise<MemoryEntry[]> {
  const search = MemorySearchSchema.parse(input);
  return withMemory(projectId, (db) => db.transaction(() => {
    const match = ftsQuery(search.query);
    const candidates = match
      ? db.query<{ body: string }, [string, string]>(`
          SELECT e.body FROM memory_fts f JOIN memory_entries e ON e.sequence = f.rowid
          WHERE memory_fts MATCH ? AND e.project_id = ? ORDER BY bm25(memory_fts), e.updated_at DESC`,
        ).all(match, projectId).map((row) => MemoryEntrySchema.parse(JSON.parse(row.body)))
      : selectAll(db, projectId);
    const kinds = new Set(search.kinds);
    const results = candidates
      .filter((entry) => search.include_inactive || entry.status === "active")
      .filter((entry) => kinds.size === 0 || kinds.has(entry.kind))
      .filter((entry) => search.tags.every((tag) => entry.tags.includes(tag)))
      .slice(0, search.limit);
    const now = new Date().toISOString();
    const touch = db.query("UPDATE memory_entries SET body = json_set(body, '$.last_used_at', ?) WHERE id = ?");
    for (const entry of results) {
      touch.run(now, entry.id);
      entry.last_used_at = now;
    }
    return results;
  }).immediate());
}

async function patchEntry(projectId: string, id: string, patch: (entry: MemoryEntry) => Partial<MemoryEntry>): Promise<MemoryEntry | null> {
  return withMemory(projectId, (db) => db.transaction(() => {
    const current = select(db, projectId, id);
    if (!current) return null;
    return put(db, { ...current, ...patch(current), updated_at: new Date().toISOString() });
  }).immediate());
}

export async function archiveMemory(projectId: string, id: string): Promise<MemoryEntry | null> {
  return patchEntry(projectId, id, () => ({ status: "archived" }));
}

export async function pinMemory(projectId: string, id: string, pinned = true): Promise<MemoryEntry | null> {
  return patchEntry(projectId, id, () => ({ pinned }));
}

/** Archive active entries whose `expires_at` has passed. Pinned entries are never touched. */
export async function expireMemory(projectId: string, now: Date = new Date()): Promise<MemoryEntry[]> {
  return withMemory(projectId, (db) => db.transaction(() => {
    const iso = now.toISOString();
    return selectAll(db, projectId, ["active"])
      .filter((entry) => !entry.pinned && entry.expires_at !== null && Date.parse(entry.expires_at) <= now.getTime())
      .map((entry) => put(db, { ...entry, status: "archived", updated_at: iso }));
  }).immediate());
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Deterministic consolidation: active, unpinned entries with the same kind and
 * normalized title and body are merged into the newest one, which supersedes the
 * rest. Returns the entries that were superseded.
 */
export async function mergeExactDuplicates(projectId: string): Promise<MemoryEntry[]> {
  return withMemory(projectId, (db) => db.transaction(() => {
    const groups = new Map<string, MemoryEntry[]>();
    for (const entry of selectAll(db, projectId, ["active"])) {
      if (entry.pinned) continue;
      const key = JSON.stringify([entry.kind, normalize(entry.title), normalize(entry.body)]);
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    const now = new Date().toISOString();
    const superseded: MemoryEntry[] = [];
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.created_at.localeCompare(a.created_at));
      const [keep, ...rest] = group as [MemoryEntry, ...MemoryEntry[]];
      put(db, {
        ...keep,
        tags: [...new Set(group.flatMap((entry) => entry.tags))],
        supersedes: [...new Set([...keep.supersedes, ...rest.map((entry) => entry.id)])],
        updated_at: now,
      });
      for (const entry of rest) superseded.push(put(db, { ...entry, status: "superseded", updated_at: now }));
    }
    return superseded;
  }).immediate());
}

/** Store a new digest as the next version; earlier versions are kept for audit. */
export async function writeDigest(
  projectId: string,
  body: string,
  entryIds: string[],
  sessionId: string | null = null,
): Promise<MemoryDigest> {
  return withMemory(projectId, (db) => db.transaction(() => {
    const last = db.query<{ version: number | null }, [string]>(
      "SELECT MAX(version) AS version FROM memory_digests WHERE project_id = ?",
    ).get(projectId)?.version ?? 0;
    const digest = MemoryDigestSchema.parse({
      id: `dig_${randomUUID()}`,
      project_id: projectId,
      version: last + 1,
      body,
      entry_ids: entryIds,
      session_id: sessionId,
      created_at: new Date().toISOString(),
    });
    db.query("INSERT INTO memory_digests (id, project_id, version, body) VALUES (?, ?, ?, ?)")
      .run(digest.id, projectId, digest.version, JSON.stringify(digest));
    return digest;
  }).immediate());
}

export async function latestDigest(projectId: string): Promise<MemoryDigest | null> {
  return withMemory(projectId, (db) => {
    const row = db.query<{ body: string }, [string]>(
      "SELECT body FROM memory_digests WHERE project_id = ? ORDER BY version DESC LIMIT 1",
    ).get(projectId);
    return row ? MemoryDigestSchema.parse(JSON.parse(row.body)) : null;
  });
}

/** Entries created or updated after `iso`; drives the "consolidate after N writes" trigger. */
export async function countWritesSince(projectId: string, iso: string): Promise<number> {
  return withMemory(projectId, (db) => db.query<{ count: number }, [string, number]>(
    "SELECT COUNT(*) AS count FROM memory_entries WHERE project_id = ? AND updated_at > ?",
  ).get(projectId, Date.parse(iso))!.count);
}
