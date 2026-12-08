import type { ReactNode } from "react";
import type { AgentProfile, EnvironmentRecord, Session } from "@konductor/schema";
import { relativeTime } from "../../styles/ui.js";
import {
  environmentLabel,
  environmentStateColor,
  sessionStatusColor,
  sessionStatusLabel,
  sessionUsageLabel,
  shortId,
  transportLabel,
} from "./timeline.js";
import "./Sessions.css";

interface SessionListProps {
  title: string;
  sessions: Session[];
  profiles: AgentProfile[];
  environments: Map<string, EnvironmentRecord>;
  /** Show the owner column; only meaningful once authentication is on. */
  showOwner: boolean;
  currentUserId: string | null;
  onOpen: (id: string) => void;
  /** Rendered at the right of the section header (filters). */
  headerExtra?: ReactNode;
  empty?: string;
}

export function SessionList({ title, sessions, profiles, environments, showOwner, currentUserId, onOpen, headerExtra, empty = "None" }: SessionListProps) {
  const profileTitles = new Map(profiles.map((profile) => [profile.id, profile.title]));
  return (
    <section className="k-section">
      <div className="k-section__header">
        {title}<span className="k-section__count">{sessions.length}</span>
        {headerExtra ? <><span className="k-spacer" />{headerExtra}</> : null}
      </div>
      <div className="k-section__body k-section__body--flush">
        {sessions.length === 0 ? <p className="k-empty sesl__empty">{empty}</p> : sessions.map((session) => {
          const environment = session.environment_id ? environments.get(session.environment_id) : undefined;
          const usage = sessionUsageLabel(session);
          const owner = !showOwner || !session.owner_user_id
            ? null
            : session.owner_user_id === currentUserId ? "you" : shortId(session.owner_user_id);
          return (
            <button key={session.id} type="button" className="sesl__row" onClick={() => onOpen(session.id)}>
              <span className="sesl__main">
                <span className="sesl__headline">
                  <strong>{session.title}</strong>
                  <span className="k-pill" style={{ color: sessionStatusColor(session.status) }}>{sessionStatusLabel(session.status)}</span>
                  {session.forked_from ? <span className="k-tag">fork</span> : null}
                  {showOwner && session.visibility === "private" ? <span className="k-tag">private</span> : null}
                </span>
                <span className="sesl__meta k-truncate">
                  {profileTitles.get(session.profile_id) ?? session.profile_id} · {session.adapter_id}
                  {" · "}{transportLabel(session.transport)}
                  {environment ? ` · ${environmentLabel(environment.kind)}` : ""}
                  {owner ? ` · ${owner}` : ""}
                </span>
              </span>
              <span className="sesl__side">
                <span>{relativeTime(session.last_activity_at ?? session.updated_at)}</span>
                {usage ? <span className="sesl__tokens" title={session.transport === "tmux" ? "Estimated" : "Exact"}>{usage}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
    </section>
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
