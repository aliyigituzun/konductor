import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { EnvironmentRecordSchema, type EnvironmentRecord } from "@konductor/schema";
import { withDatabase } from "./database.js";
import { GLOBAL_DATABASE } from "./paths.js";

/** Environment records live in the host database; provider credentials never do. */

export type CreateEnvironmentInput = Omit<typeof EnvironmentRecordSchema._input, "id" | "state" | "created_at" | "updated_at"> & {
  id?: string;
  /** Defaults to "provisioning". */
  state?: EnvironmentRecord["state"];
};

export type EnvironmentPatch = Partial<Pick<EnvironmentRecord, "state" | "external_id" | "workdir" | "last_error">>;

function select(db: Database, id: string): EnvironmentRecord | null {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM environments WHERE id = ?").get(id);
  return row ? EnvironmentRecordSchema.parse(JSON.parse(row.body)) : null;
}

function put(db: Database, record: EnvironmentRecord): EnvironmentRecord {
  const parsed = EnvironmentRecordSchema.parse(record);
  db.query(`INSERT INTO environments (id, project_id, body) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, body = excluded.body`)
    .run(parsed.id, parsed.project_id, JSON.stringify(parsed));
  return parsed;
}

export async function createEnvironment(input: CreateEnvironmentInput): Promise<EnvironmentRecord> {
  const now = new Date().toISOString();
  const record = EnvironmentRecordSchema.parse({
    ...input,
    id: input.id ?? `env_${randomUUID()}`,
    state: input.state ?? "provisioning",
    created_at: now,
    updated_at: now,
  });
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    if (select(db, record.id)) throw new Error(`Environment already exists: ${record.id}`);
    return put(db, record);
  }).immediate());
}

export async function getEnvironment(id: string): Promise<EnvironmentRecord | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => select(db, id));
}

/** Newest first; destroyed records are included unless `includeDestroyed` is false. */
export async function listEnvironmentsByProject(projectId: string, options: { includeDestroyed?: boolean } = {}): Promise<EnvironmentRecord[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>(
    "SELECT body FROM environments WHERE project_id = ?",
  ).all(projectId)
    .map((row) => EnvironmentRecordSchema.parse(JSON.parse(row.body)))
    .filter((record) => options.includeDestroyed !== false || record.state !== "destroyed")
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)));
}

export async function updateEnvironment(id: string, patch: EnvironmentPatch): Promise<EnvironmentRecord | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = select(db, id);
    if (!current) return null;
    return put(db, { ...current, ...patch, updated_at: new Date().toISOString() });
  }).immediate());
}

/** Records are kept for audit; destroying only moves the state. */
export async function markEnvironmentDestroyed(id: string, lastError: string | null = null): Promise<EnvironmentRecord | null> {
  return updateEnvironment(id, lastError === null ? { state: "destroyed" } : { state: "destroyed", last_error: lastError });
}
