import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  ApprovalRequestSchema,
  canonicalJson,
  type Actor,
  type ApprovalDelivery,
  type ApprovalGrantScope,
  type ApprovalOrigin,
  type ApprovalProvenance,
  type ApprovalRequest,
  type ApprovalStatus,
  type ActionClass,
  type ApprovalTier,
  type ErrorCode,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { GLOBAL_DATABASE } from "./paths.js";

/**
 * Durable approval requests (host database). The host's approval service owns the
 * lifecycle; this module only stores records and enforces that a request leaves
 * `pending` exactly once.
 */

export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export type CreateApprovalInput = {
  project_id: string;
  session_id?: string | null;
  run_id?: string | null;
  class: ActionClass;
  tier: ApprovalTier;
  origin: ApprovalOrigin;
  delivery?: ApprovalDelivery;
  requested_by: Actor;
  on_behalf_of_user_id?: string | null;
  summary: string;
  payload: Record<string, unknown>;
  provenance?: ApprovalProvenance[];
  expiry_hours: number;
  supersedes?: string | null;
  /** Policy-resolved requests (T0) are stored already approved, for the audit trail. */
  status?: ApprovalStatus;
};

function read(db: Database, id: string): ApprovalRequest | null {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM approvals WHERE id = ?").get(id);
  return row ? ApprovalRequestSchema.parse(JSON.parse(row.body)) : null;
}

function write(db: Database, approval: ApprovalRequest): void {
  db.query(`
    INSERT INTO approvals (id, project_id, session_id, status, created_at, expires_at, body)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET status = excluded.status, expires_at = excluded.expires_at, body = excluded.body
  `).run(
    approval.id,
    approval.project_id,
    approval.session_id,
    approval.status,
    Date.parse(approval.created_at),
    Date.parse(approval.expires_at),
    JSON.stringify(approval),
  );
}

export async function createApproval(input: CreateApprovalInput): Promise<ApprovalRequest> {
  const now = new Date();
  const approval = ApprovalRequestSchema.parse({
    id: `apr_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    project_id: input.project_id,
    session_id: input.session_id ?? null,
    run_id: input.run_id ?? null,
    class: input.class,
    tier: input.tier,
    origin: input.origin,
    delivery: input.delivery ?? "deferred",
    requested_by: input.requested_by,
    on_behalf_of_user_id: input.on_behalf_of_user_id ?? null,
    summary: input.summary.slice(0, 500),
    payload: input.payload,
    payload_hash: payloadHash(input.payload),
    provenance: input.provenance ?? [],
    status: input.status ?? "pending",
    supersedes: input.supersedes ?? null,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.expiry_hours * 3600_000).toISOString(),
  });
  withDatabase(GLOBAL_DATABASE, (db) => write(db, approval));
  return approval;
}

export async function getApproval(id: string): Promise<ApprovalRequest | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => read(db, id));
}

export type ListApprovalsFilter = {
  project_id?: string;
  project_ids?: string[];
  session_id?: string;
  status?: ApprovalStatus | ApprovalStatus[];
  limit?: number;
};

/** Newest first. */
export async function listApprovals(filter: ListApprovalsFilter = {}): Promise<ApprovalRequest[]> {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.project_id) {
    clauses.push("project_id = ?");
    params.push(filter.project_id);
  }
  if (filter.project_ids) {
    if (filter.project_ids.length === 0) return [];
    clauses.push(`project_id IN (${filter.project_ids.map(() => "?").join(", ")})`);
    params.push(...filter.project_ids);
  }
  if (filter.session_id) {
    clauses.push("session_id = ?");
    params.push(filter.session_id);
  }
  const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status : [filter.status];
  if (statuses.length > 0) {
    clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    params.push(...statuses);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(Math.max(1, Math.min(filter.limit ?? 200, 1000)));
  return withDatabase(GLOBAL_DATABASE, (db) => db
    .query<{ body: string }, (string | number)[]>(`SELECT body FROM approvals ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params)
    .map((row) => ApprovalRequestSchema.parse(JSON.parse(row.body))));
}

export class ApprovalStateError extends Error {
  constructor(message: string, readonly code: ErrorCode) {
    super(message);
    this.name = "ApprovalStateError";
  }
}

export type ApprovalResolution = {
  status: Extract<ApprovalStatus, "approved" | "denied" | "expired" | "cancelled" | "superseded">;
  resolved_by_user_id?: string | null;
  resolved_by_label?: string | null;
  reason?: string | null;
  grant_scope?: ApprovalGrantScope | null;
  self_approved?: boolean;
};

/** Move a pending request to a final state. Throws when it already left `pending`. */
export async function resolveApprovalRecord(id: string, resolution: ApprovalResolution): Promise<ApprovalRequest> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = read(db, id);
    if (!current) throw new ApprovalStateError(`Approval ${id} not found.`, "APPROVAL_NOT_FOUND");
    if (current.status !== "pending") {
      throw new ApprovalStateError(`Approval ${id} is already ${current.status}.`, "APPROVAL_NOT_PENDING");
    }
    const next = ApprovalRequestSchema.parse({
      ...current,
      status: resolution.status,
      resolved_by_user_id: resolution.resolved_by_user_id ?? null,
      resolved_by_label: resolution.resolved_by_label ?? null,
      reason: resolution.reason ?? null,
      grant_scope: resolution.status === "approved" ? resolution.grant_scope ?? "once" : null,
      self_approved: resolution.self_approved ?? false,
      resolved_at: new Date().toISOString(),
    });
    write(db, next);
    return next;
  }).immediate());
}

/** Patch bookkeeping fields (delivery, execution, consumption) on any request. */
export async function patchApproval(
  id: string,
  patch: Partial<Pick<ApprovalRequest, "delivery" | "execution" | "consumed_at">> & { status?: "superseded" },
): Promise<ApprovalRequest | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = read(db, id);
    if (!current) return null;
    const next = ApprovalRequestSchema.parse({ ...current, ...patch });
    write(db, next);
    return next;
  }).immediate());
}

/** Atomically claim an approved request for execution; null when someone else did. */
export async function claimApprovalExecution(id: string): Promise<ApprovalRequest | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = read(db, id);
    if (!current || current.status !== "approved" || current.execution) return null;
    const next = ApprovalRequestSchema.parse({
      ...current,
      execution: { ok: false, detail: "running", at: new Date().toISOString() },
    });
    write(db, next);
    return next;
  }).immediate());
}

/** Pending requests whose expiry passed. */
export async function listExpiredApprovals(now = new Date()): Promise<ApprovalRequest[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db
    .query<{ body: string }, [number]>("SELECT body FROM approvals WHERE status = 'pending' AND expires_at <= ?")
    .all(now.getTime())
    .map((row) => ApprovalRequestSchema.parse(JSON.parse(row.body))));
}

/** Approved requests that have not run yet (the executor's queue). */
export async function listApprovedUnexecuted(): Promise<ApprovalRequest[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db
    .query<{ body: string }, []>("SELECT body FROM approvals WHERE status = 'approved' AND json_extract(body, '$.execution') IS NULL ORDER BY created_at")
    .all()
    .map((row) => ApprovalRequestSchema.parse(JSON.parse(row.body))));
}

/**
 * An approved, unused allow for this exact harness tool call, or one granted for
 * the rest of the session. Consumes a `once` grant.
 */
export async function consumeHarnessGrant(sessionId: string, hash: string): Promise<ApprovalRequest | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const rows = db.query<{ body: string }, [string]>(
      "SELECT body FROM approvals WHERE session_id = ? AND status = 'approved' ORDER BY created_at DESC",
    ).all(sessionId).map((row) => ApprovalRequestSchema.parse(JSON.parse(row.body)));
    const match = rows.find((row) => row.origin === "harness_prompt" && row.payload_hash === hash
      && (row.grant_scope === "session" || row.consumed_at === null));
    if (!match) return null;
    if (match.grant_scope !== "session") {
      write(db, ApprovalRequestSchema.parse({ ...match, consumed_at: new Date().toISOString() }));
    }
    return match;
  }).immediate());
}

/** Whether an approved session-scoped grant of this class exists (budget overrides). */
export async function hasSessionGrant(sessionId: string, actionClass: ActionClass): Promise<boolean> {
  return withDatabase(GLOBAL_DATABASE, (db) => Boolean(db.query<{ n: number }, [string, string]>(
    "SELECT COUNT(*) AS n FROM approvals WHERE session_id = ? AND status = 'approved' AND json_extract(body, '$.class') = ?",
  ).get(sessionId, actionClass)?.n));
}

// ---- branch leases --------------------------------------------------------------

export type BranchLease = { project_id: string; branch: string; session_id: string; acquired_at: string };

/**
 * Give a session the branch, unless another session holds it. Re-acquiring your own
 * lease is a no-op. Returns the current holder.
 */
export async function acquireBranchLease(projectId: string, branch: string, sessionId: string): Promise<{ ok: boolean; holder: BranchLease }> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const row = db.query<{ session_id: string; acquired_at: number }, [string, string]>(
      "SELECT session_id, acquired_at FROM branch_leases WHERE project_id = ? AND branch = ?",
    ).get(projectId, branch);
    if (row && row.session_id !== sessionId) {
      return { ok: false, holder: { project_id: projectId, branch, session_id: row.session_id, acquired_at: new Date(row.acquired_at).toISOString() } };
    }
    const at = row?.acquired_at ?? Date.now();
    if (!row) db.query("INSERT INTO branch_leases (project_id, branch, session_id, acquired_at) VALUES (?, ?, ?, ?)").run(projectId, branch, sessionId, at);
    return { ok: true, holder: { project_id: projectId, branch, session_id: sessionId, acquired_at: new Date(at).toISOString() } };
  }).immediate());
}

export async function releaseBranchLeases(sessionId: string): Promise<number> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query("DELETE FROM branch_leases WHERE session_id = ?").run(sessionId).changes);
}

export async function listBranchLeases(projectId: string): Promise<BranchLease[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db
    .query<{ project_id: string; branch: string; session_id: string; acquired_at: number }, [string]>(
      "SELECT project_id, branch, session_id, acquired_at FROM branch_leases WHERE project_id = ? ORDER BY branch",
    ).all(projectId)
    .map((row) => ({ ...row, acquired_at: new Date(row.acquired_at).toISOString() })));
}

// ---- spend ------------------------------------------------------------------------

/**
 * USD reported by usage events since `since`, for a project or for the sessions one
 * member owns. Exact for structured transports; tmux runs report no cost.
 */
export async function spendSince(filter: { project_id?: string; owner_user_id?: string; since: Date }): Promise<number> {
  const clauses = ["e.type = 'usage'", "e.at >= ?"];
  const params: (string | number)[] = [filter.since.getTime()];
  if (filter.project_id) {
    clauses.push("s.project_id = ?");
    params.push(filter.project_id);
  }
  if (filter.owner_user_id) {
    clauses.push("json_extract(s.body, '$.owner_user_id') = ?");
    params.push(filter.owner_user_id);
  }
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ total: number | null }, (string | number)[]>(`
    SELECT SUM(COALESCE(json_extract(e.payload, '$.usage.cost_usd'), 0)) AS total
    FROM session_events e JOIN sessions s ON s.id = e.session_id
    WHERE ${clauses.join(" AND ")}
  `).get(...params)?.total ?? 0);
}
