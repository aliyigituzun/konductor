import { randomUUID } from "node:crypto";
import {
  SessionSchema,
  type Session,
  type SessionEvent,
  type SessionStatus,
  type SessionVisibility,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { GLOBAL_DATABASE } from "./paths.js";
import { insertEvents } from "./session-events.js";
import { publish, putSession, selectSession } from "./session-rows.js";

/** Sessions live in the host database next to runs. */

type SessionInput = typeof SessionSchema._input;

export type CreateSessionInput = Omit<SessionInput, "id" | "status" | "created_at" | "updated_at" | "last_seq" | "schema_version"> & {
  id?: string;
  /** Defaults to "starting". */
  status?: SessionStatus;
};

/** Fields a caller may change; identity, fork point, seq and timestamps are store-owned. */
export type SessionPatch = Partial<Omit<Session, "id" | "project_id" | "forked_from" | "last_seq" | "created_at" | "updated_at" | "schema_version">>;

export interface ListSessionsFilters {
  status?: SessionStatus | SessionStatus[];
  /** Owner user id; `null` selects sessions without an owner. */
  owner?: string | null;
  visibility?: SessionVisibility;
}

/** Creates the session and appends `session.created` as seq 1. */
export async function createSession(input: CreateSessionInput): Promise<Session> {
  const now = new Date().toISOString();
  const session = SessionSchema.parse({
    ...input,
    id: input.id ?? `ses_${randomUUID()}`,
    status: input.status ?? "starting",
    last_seq: 0,
    created_at: now,
    updated_at: now,
  });
  const { stored, events } = withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    if (selectSession(db, session.id)) throw new Error(`Session already exists: ${session.id}`);
    putSession(db, session);
    const events = insertEvents(db, session.id, null, [{ type: "session.created", title: session.title }]);
    return { stored: selectSession(db, session.id)!, events };
  }).immediate());
  publish(stored.id, events);
  return stored;
}

export async function getSession(id: string): Promise<Session | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => selectSession(db, id));
}

/** Newest activity first. */
export async function listSessions(projectId: string, filters: ListSessionsFilters = {}): Promise<Session[]> {
  const statuses = filters.status === undefined ? null : new Set([filters.status].flat());
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>(
    "SELECT body FROM sessions WHERE project_id = ? ORDER BY updated_at DESC, id",
  ).all(projectId)
    .map((row) => SessionSchema.parse(JSON.parse(row.body)))
    .filter((session) => (!statuses || statuses.has(session.status))
      && (filters.owner === undefined || session.owner_user_id === filters.owner)
      && (filters.visibility === undefined || session.visibility === filters.visibility)));
}

/** Every session a member owns, across projects (registered or not); for offboarding. */
export async function listSessionsOwnedBy(userId: string): Promise<Session[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>(
    "SELECT body FROM sessions WHERE json_extract(body, '$.owner_user_id') = ? ORDER BY updated_at DESC, id",
  ).all(userId).map((row) => SessionSchema.parse(JSON.parse(row.body))));
}

/** Shallow patch; bumps `updated_at`. Returns null when the session does not exist. */
export async function updateSession(id: string, patch: SessionPatch): Promise<Session | null> {
  const guarded = patch as Partial<Session>;
  for (const key of ["id", "project_id", "forked_from", "last_seq", "created_at"] as const) {
    if (key in guarded) throw new Error(`Session field ${key} cannot be patched.`);
  }
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = selectSession(db, id);
    if (!current) return null;
    return putSession(db, { ...current, ...patch, updated_at: new Date().toISOString() });
  }).immediate());
}

export async function archiveSession(id: string): Promise<Session | null> {
  return updateSession(id, { status: "archived", active_run_id: null });
}

/**
 * Fork `sourceId` after its event `seq`. The new session copies the source's
 * configuration, starts suspended with no harness session or run attached, and
 * its log begins with `session.forked` at seq 1.
 */
export async function forkSession(sourceId: string, seq: number, overrides: SessionPatch & { id?: string } = {}): Promise<Session> {
  const now = new Date().toISOString();
  const { stored, events } = withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const source = selectSession(db, sourceId);
    if (!source) throw new Error(`Session not found: ${sourceId}`);
    if (!Number.isInteger(seq) || seq < 0 || seq > source.last_seq) {
      throw new Error(`Fork point ${seq} is outside session ${sourceId} (last seq ${source.last_seq}).`);
    }
    const forkedFrom = { session_id: source.id, seq };
    const session = SessionSchema.parse({
      ...source,
      harness_session_id: null,
      active_run_id: null,
      status: "suspended",
      title: `Fork of ${source.title}`,
      usage: {},
      last_activity_at: null,
      ...overrides,
      id: overrides.id ?? `ses_${randomUUID()}`,
      forked_from: forkedFrom,
      last_seq: 0,
      created_at: now,
      updated_at: now,
    });
    if (selectSession(db, session.id)) throw new Error(`Session already exists: ${session.id}`);
    putSession(db, session);
    const events: SessionEvent[] = insertEvents(db, session.id, null, [{ type: "session.forked", from: forkedFrom }]);
    return { stored: selectSession(db, session.id)!, events };
  }).immediate());
  publish(stored.id, events);
  return stored;
}
