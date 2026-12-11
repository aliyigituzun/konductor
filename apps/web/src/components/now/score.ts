import type { ApprovalRequest, Session, SessionEvent, StatusSnapshot } from "@konductor/schema";
import { humanize } from "../../lib/labels.js";

/**
 * Pure logic behind the Now tab: the phase bar, the "Running now" score, and the
 * Needs you list. Kept free of React so it can be tested with fixture data.
 */

// ---- phase bar -------------------------------------------------------------------

export interface PhaseSegment {
  id: string;
  title: string;
  /** Flex weight: the phase's feature count, at least 2. */
  weight: number;
  /** 0..1 of the segment to fill. */
  fill: number;
  tone: "done" | "current" | "later";
  caption: string;
}

export function phaseSegments(snap: StatusSnapshot | null): PhaseSegment[] {
  if (!snap) return [];
  const current = snap.status.current_phase_id;
  const featurePhases = snap.feature_phases ?? [];
  if (featurePhases.length > 0) {
    const features = (snap.features ?? []).flatMap((category) => category.items);
    const currentIndex = featurePhases.findIndex((phase) => phase.id === current);
    return featurePhases.map((phase, index) => {
      const items = features.filter((item) => item.phase_ids?.includes(phase.id));
      const done = items.filter((item) => item.status === "done").length;
      return segment(phase.id, phase.title, items.length, done, index === currentIndex, currentIndex >= 0 && index < currentIndex);
    });
  }
  return [...snap.phases].sort((a, b) => a.order - b.order).map((phase) => {
    const done = phase.items.filter((item) => item.status === "done").length;
    const finished = phase.status === "done";
    return segment(phase.id, phase.title, phase.items.length, finished ? phase.items.length : done, phase.id === current, finished);
  });
}

function segment(id: string, title: string, total: number, done: number, isCurrent: boolean, before: boolean): PhaseSegment {
  const complete = (total > 0 && done === total) || (before && total === 0);
  const fill = complete ? 1 : total > 0 ? done / total : 0;
  const tone = complete ? "done" : isCurrent ? "current" : "later";
  const caption = complete
    ? "Done"
    : total === 0
      ? (isCurrent ? "No features yet" : "Not started")
      : done === 0 && !isCurrent
        ? "Not started"
        : `${done} of ${total} feature${total === 1 ? "" : "s"} done`;
  return { id, title, weight: Math.max(total, 2), fill, tone, caption };
}

// ---- the score -------------------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const MAX_LANES = 6;

const LIVE = new Set(["starting", "working", "idle", "blocked"]);
const ENDED = new Set(["done", "failed", "suspended"]);

export function isLive(session: Pick<Session, "status">): boolean {
  return LIVE.has(session.status);
}

export interface ScoreWindow {
  start: number;
  end: number;
}

/**
 * Two hours back from now, stretched to the earliest running session's start,
 * never more than eight hours.
 */
export function scoreWindow(sessions: Session[], now: number): ScoreWindow {
  let start = now - 2 * HOUR;
  for (const session of sessions) {
    if (!isLive(session)) continue;
    const began = Date.parse(session.created_at);
    if (Number.isFinite(began)) start = Math.min(start, began);
  }
  return { start: Math.max(start, now - 8 * HOUR), end: now };
}

/** Running or waiting sessions, plus those that ended inside the window; most recently active first. */
export function laneSessions(sessions: Session[], window: ScoreWindow): Session[] {
  return sessions
    .filter((session) => isLive(session) || (ENDED.has(session.status) && activity(session) >= window.start))
    .sort((a, b) => activity(b) - activity(a));
}

function activity(session: Session): number {
  return Date.parse(session.last_activity_at ?? session.updated_at);
}

/** Axis labels every 30 minutes, as fractions of the window. */
export function axisTicks(window: ScoreWindow): Array<{ at: number; x: number; label: string }> {
  const span = window.end - window.start;
  const step = span > 4 * HOUR ? HOUR : 30 * MINUTE;
  const ticks: Array<{ at: number; x: number; label: string }> = [];
  for (let at = Math.ceil(window.start / step) * step; at < window.end; at += step) {
    const x = (at - window.start) / span;
    // Leave room for the "Now" label at the right edge.
    if (x > 0.9) continue;
    const date = new Date(at);
    ticks.push({ at, x, label: `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` });
  }
  return ticks;
}

export interface LaneMarks {
  /** Where the lane's track runs, as fractions of the window. */
  segments: Array<{ from: number; to: number }>;
  ticks: number[];
  commits: Array<{ x: number; label: string }>;
  approvals: Array<{ x: number; label: string }>;
  failures: Array<{ x: number; label: string }>;
  /** The session is working right now: draw the baton dot at the now line. */
  working: boolean;
  /** Summary of the oldest request still waiting on a person. */
  waitingOn: string | null;
  /** What the agent did last, in words ("Editing arena_collision.gd"). */
  lastAction: string | null;
  /** The fatal error or run failure, if the session stopped on one. */
  failure: string | null;
}

/** Turns a session's events into marks on the shared time axis. */
export function laneMarks(session: Session, events: SessionEvent[], window: ScoreWindow): LaneMarks {
  const span = Math.max(window.end - window.start, 1);
  const x = (iso: string) => clamp((Date.parse(iso) - window.start) / span);
  const own = events.filter((event) => event.session_id === session.id);
  const segments: LaneMarks["segments"] = [];
  const ticks: number[] = [];
  const commits: LaneMarks["commits"] = [];
  const failures: LaneMarks["failures"] = [];
  const open = new Map<string, { x: number; label: string }>();
  let runStart: number | null = null;
  let lastAction: string | null = null;
  let failure: string | null = null;

  for (const event of own) {
    const payload = event.payload;
    switch (payload.type) {
      case "run.started":
        runStart = x(event.at);
        break;
      case "run.ended":
        segments.push({ from: runStart ?? x(event.at), to: x(event.at) });
        runStart = null;
        if (payload.outcome === "failed") {
          failure = payload.error ?? failure ?? "The run failed.";
          failures.push({ x: x(event.at), label: failure });
        }
        break;
      case "tool.started":
        ticks.push(x(event.at));
        lastAction = toolAction(payload.name, payload.paths);
        break;
      case "git.commit":
        commits.push({ x: x(event.at), label: payload.message });
        break;
      case "permission.requested":
        open.set(`p:${payload.request_id}`, { x: x(event.at), label: payload.summary });
        break;
      case "permission.resolved":
        open.delete(`p:${payload.request_id}`);
        break;
      case "approval.requested":
        open.set(`a:${payload.approval_id}`, { x: x(event.at), label: payload.summary });
        break;
      case "approval.resolved":
        open.delete(`a:${payload.approval_id}`);
        break;
      case "error":
        if (payload.fatal) {
          failure = payload.message;
          failures.push({ x: x(event.at), label: payload.message });
        }
        break;
      default:
        break;
    }
  }
  const live = isLive(session);
  if (runStart !== null) segments.push({ from: runStart, to: live ? 1 : runStart });
  // A live session whose run.started fell outside the loaded page still gets a track.
  if (segments.length === 0 && live) segments.push({ from: clamp((Date.parse(session.created_at) - window.start) / span), to: 1 });
  const approvals = [...open.values()];
  return {
    segments: segments.filter((item) => item.to >= item.from),
    ticks,
    commits,
    approvals,
    failures,
    working: session.status === "working" || session.status === "starting",
    waitingOn: approvals[0]?.label ?? null,
    lastAction,
    failure: session.status === "failed" ? failure : null,
  };
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** "Editing arena_collision.gd", "Reading README.md", "Running a command". */
export function toolAction(name: string, paths: string[]): string {
  const file = paths[0] ? basename(paths[0]) : null;
  const lower = name.toLowerCase();
  if (/(edit|write|patch|apply|multiedit|create)/.test(lower)) return file ? `Editing ${file}` : "Editing files";
  if (/(read|view|open|cat)/.test(lower)) return file ? `Reading ${file}` : "Reading files";
  if (/(grep|glob|search|find|ls)/.test(lower)) return "Searching the code";
  if (/(bash|shell|exec|command|terminal)/.test(lower)) return "Running a command";
  if (/(fetch|web)/.test(lower)) return "Reading the web";
  if (lower.startsWith("mcp__konductor") || lower.includes("konductor")) return "Updating Konductor";
  return `Using ${humanize(name.replace(/^mcp__[^_]+__/, ""))}`;
}

export type LaneState = "waiting" | "working" | "done" | "failed" | "idle";

export function laneState(session: Session, marks: Pick<LaneMarks, "waitingOn">): LaneState {
  if (marks.waitingOn || session.waiting_approval || session.status === "blocked") return "waiting";
  if (session.status === "failed") return "failed";
  if (session.status === "done") return "done";
  if (session.status === "working" || session.status === "starting") return "working";
  return "idle";
}

/** Line 3 of a lane's label, in the state's words. */
export function laneStatusLine(session: Session, marks: LaneMarks): string {
  switch (laneState(session, marks)) {
    case "waiting": return marks.waitingOn ?? "Waiting on you";
    case "working": return marks.lastAction ?? "Working";
    case "failed": return `Stopped: ${marks.failure ?? "the run failed"}`;
    case "done": return "Done";
    default: return session.status === "suspended" ? "Paused" : "Waiting for input";
  }
}

// ---- needs you -------------------------------------------------------------------

/** The action an approval asks for, as its title ("Push kd/12-stamina-drain"). */
export function approvalTitle(approval: ApprovalRequest): string {
  const branch = typeof approval.payload["branch"] === "string" ? approval.payload["branch"] : null;
  if (approval.class === "git.push.branch" && branch) return `Push ${branch}`;
  if (approval.class === "git.pull_request") {
    const title = typeof approval.payload["title"] === "string" ? approval.payload["title"] : null;
    return title ? `Open pull request: ${title}` : branch ? `Open a pull request for ${branch}` : approval.summary;
  }
  return approval.summary;
}

/** The primary button's words: "Review push", "Review pull request", "Review". */
export function approvalAction(approval: ApprovalRequest): string {
  if (approval.class === "git.push.branch") return "Review push";
  if (approval.class === "git.pull_request") return "Review pull request";
  return "Review";
}

/** What backs the request, when the payload says: "3 commits, checks passing". */
export function approvalEvidence(approval: ApprovalRequest): string {
  const parts: string[] = [];
  const commits = approval.payload["commits"];
  const count = Array.isArray(commits) ? commits.length : typeof commits === "number" ? commits : null;
  if (count !== null) parts.push(`${count} commit${count === 1 ? "" : "s"}`);
  const checks = approval.payload["checks"];
  if (checks === "success" || checks === "passing") parts.push("checks passing");
  else if (checks === "failure" || checks === "failing") parts.push("checks failing");
  return parts.join(", ");
}
