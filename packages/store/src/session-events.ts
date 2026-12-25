import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  ActorSchema,
  SessionEventPayloadSchema,
  TraceContextSchema,
  type Actor,
  type Session,
  type SessionEvent,
  type SessionEventPayload,
  type SessionEventType,
  type TokenUsage,
  type TraceContext,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { GLOBAL_DATABASE, SESSIONS_DIR } from "./paths.js";
import { publish, putSession, selectSession } from "./session-rows.js";

export { subscribe, unsubscribe } from "./session-rows.js";

/** tool.completed output above this many bytes is moved to a blob file. */
export const EVENT_OUTPUT_INLINE_LIMIT = 16 * 1024;

export type SessionEventPayloadInput = typeof SessionEventPayloadSchema._input;

export interface ListEventsOptions {
  /** Only events with seq greater than this. */
  after?: number;
  limit?: number;
  types?: SessionEventType[];
}

type EventRow = {
  session_id: string; seq: number; run_id: string | null; at: number; actor: string | null; payload: string;
  trace_id: string | null; span_id: string | null; parent_span_id: string | null;
};

function rowToEvent(row: EventRow): SessionEvent {
  return {
    session_id: row.session_id,
    seq: row.seq,
    run_id: row.run_id,
    at: new Date(row.at).toISOString(),
    actor: row.actor ? ActorSchema.parse(JSON.parse(row.actor)) : null,
    trace: row.trace_id && row.span_id
      ? { trace_id: row.trace_id, span_id: row.span_id, parent_span_id: row.parent_span_id }
      : eventTrace(row.session_id, row.run_id, row.seq),
    payload: JSON.parse(row.payload) as SessionEventPayload,
  };
}

const hex = (input: string, length: number) => createHash("sha256").update(input).digest("hex").slice(0, length);

/** A session's trace id: stable, so every event and fleet message of it agrees. */
export function sessionTraceId(sessionId: string): string {
  return hex(`konductor.session:${sessionId}`, 32);
}

/** A run's span id; events inside the run are its children. */
export function runSpanId(runId: string): string {
  return hex(`konductor.run:${runId}`, 16);
}

/** The trace context Konductor gives an event it wrote itself. */
export function eventTrace(sessionId: string, runId: string | null, seq: number): TraceContext {
  return {
    trace_id: sessionTraceId(sessionId),
    span_id: hex(`konductor.event:${sessionId}:${seq}`, 16),
    parent_span_id: runId ? runSpanId(runId) : null,
  };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
    cache_write_tokens: a.cache_write_tokens + b.cache_write_tokens,
    cost_usd: a.cost_usd === null && b.cost_usd === null ? null : (a.cost_usd ?? 0) + (b.cost_usd ?? 0),
  };
}

const ZERO_USAGE: TokenUsage = {
  input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null,
};

function assertSafeSessionId(id: string): void {
  if (!id || id.includes("/") || id.includes("\\") || id === "." || id === "..") {
    throw new Error(`Invalid session id for blob storage: ${id}`);
  }
}

function storeBlob(sessionId: string, seq: number, output: string): string {
  assertSafeSessionId(sessionId);
  const ref = `${sessionId}/blobs/${seq}.txt`;
  const file = join(SESSIONS_DIR, sessionId, "blobs", `${seq}.txt`);
  mkdirSync(join(SESSIONS_DIR, sessionId, "blobs"), { recursive: true });
  writeFileSync(file, output, "utf-8");
  return ref;
}

/**
 * Append validated payloads inside the caller's immediate transaction. `seq` comes
 * from the stored log, so concurrent writers in other processes serialize on the
 * write lock and never collide.
 */
export function insertEvents(
  db: Database,
  sessionId: string,
  runId: string | null,
  payloads: SessionEventPayloadInput[],
  now = new Date(),
  actor: Actor | null | ReadonlyArray<Actor | null> = null,
  /** Trace context events arrived with (fleet messages), one per payload; absent ones are derived. */
  traces: ReadonlyArray<TraceContext | null | undefined> = [],
): SessionEvent[] {
  const session = selectSession(db, sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  if (payloads.length === 0) return [];
  const parsed = payloads.map((payload) => SessionEventPayloadSchema.parse(payload));
  const last = db.query<{ seq: number | null }, [string]>(
    "SELECT MAX(seq) AS seq FROM session_events WHERE session_id = ?",
  ).get(sessionId)?.seq ?? 0;
  const insert = db.query(
    "INSERT INTO session_events (session_id, seq, run_id, at, type, payload, actor, trace_id, span_id, parent_span_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const actorAt = (index: number): Actor | null => {
    const value = Array.isArray(actor) ? actor[index] ?? null : actor as Actor | null;
    return value ? ActorSchema.parse(value) : null;
  };
  const at = now.getTime();
  let usageDelta: TokenUsage | null = null;
  let context: Session["context"] | undefined;
  let reportedModel: string | null = null;
  const events: SessionEvent[] = [];
  parsed.forEach((original, index) => {
    const seq = last + index + 1;
    let payload = original;
    if (payload.type === "tool.completed" && payload.output !== null
      && Buffer.byteLength(payload.output, "utf-8") > EVENT_OUTPUT_INLINE_LIMIT) {
      const blobRef = storeBlob(sessionId, seq, payload.output);
      const head = Buffer.from(payload.output, "utf-8").subarray(0, EVENT_OUTPUT_INLINE_LIMIT).toString("utf-8");
      payload = { ...payload, output: head, blob_ref: blobRef };
    }
    if (payload.type === "usage") usageDelta = addUsage(usageDelta ?? ZERO_USAGE, payload.usage);
    if (payload.type === "model.reported") reportedModel = payload.model;
    // Occupancy replaces, never sums: the last report in the batch wins.
    if (payload.type === "context.updated") {
      context = { used_tokens: payload.used_tokens, window_tokens: payload.window_tokens, at: now.toISOString() };
    }
    const eventActor = actorAt(index);
    const given = traces[index] ? TraceContextSchema.parse(traces[index]) : null;
    insert.run(
      sessionId, seq, runId, at, payload.type, JSON.stringify(payload), eventActor ? JSON.stringify(eventActor) : null,
      given?.trace_id ?? null, given?.span_id ?? null, given?.parent_span_id ?? null,
    );
    events.push({ session_id: sessionId, seq, run_id: runId, at: now.toISOString(), actor: eventActor, trace: given ?? eventTrace(sessionId, runId, seq), payload });
  });
  const iso = now.toISOString();
  putSession(db, {
    ...session,
    last_seq: last + parsed.length,
    last_activity_at: iso,
    updated_at: iso,
    usage: usageDelta ? addUsage(session.usage, usageDelta) : session.usage,
    context: context !== undefined ? context : session.context ?? null,
    reported_model: reportedModel ?? session.reported_model ?? null,
  });
  if (usageDelta && runId) {
    const row = db.query<{ body: string }, [string]>("SELECT body FROM runs WHERE id = ?").get(runId);
    if (row) {
      const current = (JSON.parse(row.body) as { usage?: TokenUsage | null }).usage;
      const next = addUsage({ ...ZERO_USAGE, ...(current ?? {}) }, usageDelta);
      db.query("UPDATE runs SET body = json_set(body, '$.usage', json(?)) WHERE id = ?").run(JSON.stringify(next), runId);
    }
  }
  return events;
}

/**
 * Append events to a session's log in one transaction. Assigns seq, validates each
 * payload, moves oversized tool output to a blob, and rolls `usage` events into the
 * session's and run's totals. Subscribers in this process are notified after commit.
 */
export async function appendEvents(
  sessionId: string,
  runId: string | null,
  payloads: SessionEventPayloadInput[],
  /** One actor for every event, or one per payload. */
  actor: Actor | null | ReadonlyArray<Actor | null> = null,
  /** Trace context per payload, for events relayed from elsewhere (the fleet). */
  traces: ReadonlyArray<TraceContext | null | undefined> = [],
): Promise<SessionEvent[]> {
  const events = withDatabase(GLOBAL_DATABASE, (db) =>
    db.transaction(() => insertEvents(db, sessionId, runId, payloads, new Date(), actor, traces)).immediate());
  publish(sessionId, events);
  return events;
}

function selectEvents(db: Database, sessionId: string, options: ListEventsOptions & { upTo?: number | undefined }): SessionEvent[] {
  const clauses = ["session_id = ?", "seq > ?"];
  const params: (string | number)[] = [sessionId, options.after ?? 0];
  if (options.upTo !== undefined) {
    clauses.push("seq <= ?");
    params.push(options.upTo);
  }
  if (options.types && options.types.length > 0) {
    clauses.push(`type IN (${options.types.map(() => "?").join(", ")})`);
    params.push(...options.types);
  }
  let sql = `SELECT session_id, seq, run_id, at, actor, payload, trace_id, span_id, parent_span_id FROM session_events WHERE ${clauses.join(" AND ")} ORDER BY seq`;
  if (options.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(options.limit);
  }
  return db.query<EventRow, (string | number)[]>(sql).all(...params).map(rowToEvent);
}

export async function listEvents(sessionId: string, options: ListEventsOptions = {}): Promise<SessionEvent[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => selectEvents(db, sessionId, options));
}

/**
 * The log as a reader of this session sees it: for a fork, the parent's events up
 * to the fork point (recursively through its own ancestry), then the fork's own.
 * Inherited events keep their original `session_id`.
 */
export async function listEventsWithAncestry(sessionId: string): Promise<SessionEvent[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => {
    const chain: { id: string; upTo?: number }[] = [];
    const seen = new Set<string>();
    let current: { id: string; upTo?: number } | null = { id: sessionId };
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.unshift(current);
      const session = selectSession(db, current.id);
      if (!session) {
        if (current.id === sessionId) throw new Error(`Session not found: ${sessionId}`);
        break;
      }
      const from = session.forked_from;
      // Fork seqs count only the parent's own events, so each link's cutoff is independent.
      current = from ? { id: from.session_id, upTo: from.seq } : null;
    }
    return chain.flatMap((link) => selectEvents(db, link.id, { upTo: link.upTo }));
  });
}

/** Read a blob written for truncated tool output. Refs are relative to the sessions directory. */
export async function readBlob(ref: string): Promise<string> {
  const root = resolve(SESSIONS_DIR);
  const file = resolve(root, ref);
  if (!file.startsWith(root + sep)) throw new Error(`Invalid blob reference: ${ref}`);
  return readFileSync(file, "utf-8");
}
