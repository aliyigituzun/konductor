import { useState, type ReactNode } from "react";
import type { AgentProfile, EnvironmentRecord, RunSummary, Session, SessionStatus } from "@konductor/schema";
import { adapterLabel, timeAgo } from "../../lib/labels.js";
import { sessionModel } from "../../lib/models.js";
import { relativeTime } from "../../styles/ui.js";
import { ArchiveIcon, ChevronRightIcon } from "../icons.js";
import { StatusGlyph, type StatusGlyphKind } from "../StatusGlyph.js";
import {
  environmentLabel,
  environmentStateColor,
  isLiveSession,
  runDurationLabel,
  sessionDisplayTitle,
  sessionStatusColor,
  sessionStatusLabel,
  sessionUsageLabel,
  shortId,
  transportLabel,
} from "./timeline.js";
import "./Sessions.css";

/** Rows shown before "Show all", so a long history does not bury what is under it. */
const ROW_LIMIT = 10;

interface SessionListProps {
  title: string;
  sessions: Session[];
  profiles: AgentProfile[];
  environments: Map<string, EnvironmentRecord>;
  /** Latest run per session: the task it was given, how long it took, why it failed. */
  runs: Map<string, RunSummary>;
  /** Show the owner column; only meaningful once authentication is on. */
  showOwner: boolean;
  currentUserId: string | null;
  onOpen: (id: string) => void;
  /** Puts an Archive button on every finished row. */
  onArchive?: (session: Session) => void;
  /** Sessions whose archive request is in flight. */
  archiving?: ReadonlySet<string>;
  /** Makes the section fold; the choice is remembered under this key. */
  collapseKey?: string;
  /** Rendered at the right of the section header (filters). */
  headerExtra?: ReactNode;
  empty?: string;
}

const GLYPHS: Record<SessionStatus, StatusGlyphKind> = {
  starting: "working",
  working: "working",
  idle: "decision",
  blocked: "approval",
  suspended: "paused",
  done: "done",
  failed: "failed",
  archived: "archived",
};

function readCollapsed(key: string | undefined): boolean {
  if (!key) return false;
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}

export function SessionList({
  title, sessions, profiles, environments, runs, showOwner, currentUserId, onOpen, onArchive, archiving, collapseKey, headerExtra, empty = "None yet.",
}: SessionListProps) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(collapseKey));
  const [showAll, setShowAll] = useState(false);
  const profileTitles = new Map(profiles.map((profile) => [profile.id, profile.title]));
  const shown = showAll ? sessions : sessions.slice(0, ROW_LIMIT);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    if (!collapseKey) return;
    try { localStorage.setItem(collapseKey, next ? "1" : "0"); } catch { /* Not remembered; still folds. */ }
  };

  const heading = <>{title}<span className="k-section__count">{sessions.length}</span></>;
  return (
    <section className="k-section">
      <div className={`k-section__header${collapsed ? " sesl__header--closed" : ""}`}>
        {collapseKey ? (
          <button type="button" className="sesl__collapse" aria-expanded={!collapsed} onClick={toggle}>
            <ChevronRightIcon className={`sesl__chevron${collapsed ? "" : " sesl__chevron--open"}`} size={16} />
            {heading}
          </button>
        ) : heading}
        {headerExtra && !collapsed ? <><span className="k-spacer" />{headerExtra}</> : null}
      </div>
      {collapsed ? null : (
        <div className="k-section__body k-section__body--flush">
          {sessions.length === 0 ? <p className="k-empty sesl__empty">{empty}</p> : null}
          {shown.map((session) => {
            const environment = session.environment_id ? environments.get(session.environment_id) : undefined;
            const owner = !showOwner || !session.owner_user_id
              ? null
              : session.owner_user_id === currentUserId ? "you" : shortId(session.owner_user_id);
            return (
              <SessionRow
                key={session.id}
                session={session}
                run={runs.get(session.id)}
                profileTitle={profileTitles.get(session.profile_id)}
                environment={environment}
                owner={owner}
                showPrivate={showOwner && session.visibility === "private"}
                archiving={archiving?.has(session.id) ?? false}
                onOpen={onOpen}
                onArchive={onArchive}
              />
            );
          })}
          {sessions.length > ROW_LIMIT ? (
            <button type="button" className="sesl__more" onClick={() => setShowAll((current) => !current)}>
              {showAll ? "Show fewer" : `Show all ${sessions.length}`}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

function SessionRow({ session, run, profileTitle, environment, owner, showPrivate, archiving, onOpen, onArchive }: {
  session: Session;
  run: RunSummary | undefined;
  profileTitle: string | undefined;
  environment: EnvironmentRecord | undefined;
  owner: string | null;
  showPrivate: boolean;
  archiving: boolean;
  onOpen: (id: string) => void;
  onArchive: ((session: Session) => void) | undefined;
}) {
  const live = isLiveSession(session.status);
  const task = run?.prompt_excerpt.trim() ?? "";
  const title = sessionDisplayTitle(session, task);
  const agent = adapterLabel(session.adapter_id);
  const usage = sessionUsageLabel(session);
  const meta = [
    profileTitle ?? agent,
    profileTitle && profileTitle !== agent ? agent : "",
    sessionModel(session).model,
    transportLabel(session.transport),
    environment ? environmentLabel(environment.kind) : "",
    !live && run ? runDurationLabel(run.started_at, run.ended_at) : "",
    owner ?? "",
  ].filter(Boolean).join(" · ");
  const at = session.last_activity_at ?? session.updated_at;

  return (
    <div className="sesl__row">
      <StatusGlyph kind={GLYPHS[session.status]} className="sesl__glyph" />
      <div className="sesl__main">
        <span className="sesl__headline">
          {/* The button stretches over the row (CSS), so Archive can sit beside it. */}
          <button type="button" className="sesl__open k-truncate" onClick={() => onOpen(session.id)}>{title}</button>
          <span className="sesl__state" style={{ color: sessionStatusColor(session.status) }}>{sessionStatusLabel(session.status)}</span>
          {session.waiting_approval ? <span className="k-tag sesl__approval">Waiting on you</span> : null}
          {session.forked_from ? <span className="k-tag">Fork</span> : null}
          {showPrivate ? <span className="k-tag">Private</span> : null}
        </span>
        {task && task !== title ? <span className="sesl__task k-truncate">{task}</span> : null}
        {session.status === "failed" && run?.last_error ? <span className="sesl__error k-truncate">{run.last_error}</span> : null}
        <span className="sesl__meta k-truncate">{meta}</span>
      </div>
      <div className="sesl__side">
        <time dateTime={at} title={new Date(at).toLocaleString()}>{timeAgo(at)}</time>
        {usage ? <span className="sesl__tokens" title={session.transport === "tmux" ? "Estimated" : "Exact"}>{usage}</span> : null}
      </div>
      {onArchive && !live && session.status !== "archived" ? (
        <button type="button" className="k-btn k-btn--sm sesl__archive" disabled={archiving} aria-label={`Archive ${title}`} onClick={() => onArchive(session)}>
          <ArchiveIcon size={14} />{archiving ? "Archiving…" : "Archive"}
        </button>
      ) : null}
    </div>
  );
}

interface EnvironmentListProps {
  environments: EnvironmentRecord[];
  sessionsByEnvironment: Map<string, Session>;
  busy: boolean;
  onAction: (id: string, action: "suspend" | "resume" | "destroy") => void;
  onOpenSession: (id: string) => void;
}

export function EnvironmentList({ environments, sessionsByEnvironment, busy, onAction, onOpenSession }: EnvironmentListProps) {
  const shown = environments.filter((environment) => environment.state !== "destroyed");
  // An empty section is one line, not a box.
  if (shown.length === 0) return <p className="k-section-empty">No environments are running.</p>;
  return (
    <section className="k-section">
      <div className="k-section__header">Environments<span className="k-section__count">{shown.length}</span></div>
      <div className="k-section__body k-section__body--flush">
        {shown.length === 0 ? <p className="k-empty sesl__empty">None</p> : shown.map((environment) => {
          const session = sessionsByEnvironment.get(environment.id);
          return (
            <div key={environment.id} className="envl__row">
              <span className="sesl__main">
                <span className="sesl__headline">
                  <strong>{environmentLabel(environment.kind)}</strong>
                  <span className="k-pill" style={{ color: environmentStateColor(environment.state) }}>{environment.state}</span>
                  {session ? <button type="button" className="k-link k-truncate" onClick={() => onOpenSession(session.id)}>{session.title}</button> : null}
                </span>
                <span className="sesl__meta k-truncate" title={environment.last_error ?? environment.workdir ?? undefined}>
                  {environment.last_error ?? [environment.spec.branch, environment.workdir ?? environment.external_id].filter(Boolean).join(" · ")}
                  {" · "}{relativeTime(environment.updated_at)}
                </span>
              </span>
              <span className="envl__actions">
                {environment.state === "ready" ? <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => onAction(environment.id, "suspend")}>Suspend</button> : null}
                {environment.state === "suspended" ? <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => onAction(environment.id, "resume")}>Resume</button> : null}
                <button
                  type="button"
                  className="k-btn k-btn--sm k-btn--danger"
                  disabled={busy}
                  onClick={() => { if (window.confirm(`Destroy this ${environmentLabel(environment.kind)} environment? Unpushed work in it is lost.`)) onAction(environment.id, "destroy"); }}
                >
                  Destroy
                </button>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
