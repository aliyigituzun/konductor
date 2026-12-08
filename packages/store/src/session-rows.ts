import type { Database } from "bun:sqlite";
import { SessionSchema, type Session, type SessionEvent } from "@konductor/schema";

/** Row helpers shared by sessions.ts and session-events.ts. Callers own the transaction. */

export function selectSession(db: Database, id: string): Session | null {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM sessions WHERE id = ?").get(id);
  return row ? SessionSchema.parse(JSON.parse(row.body)) : null;
}

export function putSession(db: Database, session: Session): Session {
  const parsed = SessionSchema.parse(session);
  db.query(`INSERT INTO sessions (id, project_id, updated_at, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id,
      updated_at = excluded.updated_at, body = excluded.body`)
    .run(parsed.id, parsed.project_id, Date.parse(parsed.updated_at), JSON.stringify(parsed));
  return parsed;
}

type Listener = (events: SessionEvent[]) => void;
const listeners = new Map<string, Set<Listener>>();

/**
 * In-process fan-out of committed events. Other processes do not see these
 * notifications; they catch up with `listEvents(id, { after })`.
 */
export function subscribe(sessionId: string, listener: Listener): () => void {
  let set = listeners.get(sessionId);
  if (!set) listeners.set(sessionId, set = new Set());
  set.add(listener);
  return () => unsubscribe(sessionId, listener);
}

export function unsubscribe(sessionId: string, listener: Listener): void {
  const set = listeners.get(sessionId);
  if (!set) return;
  set.delete(listener);
  if (set.size === 0) listeners.delete(sessionId);
}

export function publish(sessionId: string, events: SessionEvent[]): void {
  if (events.length === 0) return;
  for (const listener of [...(listeners.get(sessionId) ?? [])]) {
    try {
      listener(events);
    } catch {
      // A failing subscriber must not break the writer or other subscribers.
    }
  }
}
