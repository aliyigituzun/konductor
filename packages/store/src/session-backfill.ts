import type { Database } from "bun:sqlite";
import { SessionSchema, TransportKindSchema, type Session, type SessionStatus } from "@konductor/schema";

/** Deterministic, so re-running the backfill for a run never creates a second session. */
export function legacySessionId(runId: string): string {
  return `ses_run_${runId}`;
}

type RawRun = Record<string, unknown>;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * A run that is still `running` keeps a live status only when it names a tmux pane
 * the host can re-adopt; otherwise nothing is attached and the session is resumable.
 */
function statusFromRun(run: RawRun): SessionStatus {
  switch (run["status"]) {
    case "succeeded":
    case "stopped":
      return "done";
    case "failed":
      return "failed";
    case "running": {
      if (!text(run["pane_id"]) && !text(run["window_id"])) return "suspended";
      const agent = run["agent_status"];
      if (agent === "starting" || agent === "working" || agent === "idle" || agent === "blocked") return agent;
      if (agent === "done") return "done";
      if (agent === "dead") return "failed";
      return "working";
    }
    default:
      return "suspended";
  }
}

/**
 * Build the one session a legacy run is migrated to. Reads raw bodies, which may
 * predate 0.3.0. Returns null when the body lacks what a session needs.
 */
export function sessionFromRun(run: RawRun): Session | null {
  const id = String(run["id"]);
  const status = statusFromRun(run);
  const live = status !== "suspended" && status !== "done" && status !== "failed";
  const transport = TransportKindSchema.safeParse(run["transport"]);
  const startedAt = String(run["started_at"]);
  const endedAt = text(run["ended_at"]);
  const featureIds = Array.isArray(run["feature_item_ids"])
    ? run["feature_item_ids"].filter((value): value is string => typeof value === "string")
    : text(run["feature_item_id"]) ? [run["feature_item_id"] as string] : [];
  const todoIds = Array.isArray(run["todo_ids"])
    ? run["todo_ids"].filter((value): value is string => typeof value === "string")
    : text(run["todo_id"]) ? [run["todo_id"] as string] : [];
  const parsed = SessionSchema.safeParse({
    id: legacySessionId(id),
    project_id: String(run["project_id"]),
    profile_id: String(run["profile_id"]),
    adapter_id: text(run["adapter_id"]) ?? text(run["agent_kind"]) ?? "claude_code",
    title: text(run["feature_item_title"]) ?? text(run["slug"]) ?? `run-${id.slice(0, 8)}`,
    transport: transport.success ? transport.data : "headless",
    environment_id: text(run["environment_id"]),
    harness_session_id: null,
    owner_user_id: null,
    visibility: "project",
    forked_from: null,
    status,
    active_run_id: live ? id : null,
    provider: text(run["provider"]),
    model: text(run["model"]),
    feature_item_ids: featureIds,
    todo_ids: todoIds,
    decision_id: text(run["decision_id"]),
    branch: text(run["branch"]),
    last_seq: 0,
    usage: run["usage"] && typeof run["usage"] === "object" ? run["usage"] : {},
    created_at: startedAt,
    updated_at: endedAt ?? startedAt,
    last_activity_at: endedAt ?? text(run["last_status_at"]) ?? startedAt,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * Give every run without a `session_id` its own session and point the run at it.
 * Runs as part of the v11 migration and after lazy legacy run imports. A body that
 * cannot form a session (missing project, profile or start time) is left unchanged
 * rather than blocking the migration; the run stays readable without a session.
 */
export function backfillRunSessions(db: Database, runIds?: string[]): number {
  const rows = runIds
    ? runIds.map((id) => db.query<{ id: string; body: string }, [string]>("SELECT id, body FROM runs WHERE id = ?").get(id))
      .filter((row): row is { id: string; body: string } => Boolean(row))
    : db.query<{ id: string; body: string }, []>("SELECT id, body FROM runs").all();
  const insert = db.query("INSERT OR IGNORE INTO sessions (id, project_id, updated_at, body) VALUES (?, ?, ?, ?)");
  const link = db.query("UPDATE runs SET body = json_set(body, '$.session_id', ?) WHERE id = ?");
  let created = 0;
  for (const row of rows) {
    const raw = JSON.parse(row.body) as RawRun;
    if (text(raw["session_id"])) continue;
    const session = sessionFromRun(raw);
    if (!session) continue;
    created += insert.run(session.id, session.project_id, Date.parse(session.updated_at), JSON.stringify(session)).changes;
    link.run(session.id, row.id);
  }
  return created;
}
