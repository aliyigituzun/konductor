import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../../AuthContext.js";
import { fetchApproval, resolveApproval, type ApprovalDetail } from "../../lib/approvals.js";
import { adapterLabel, timeAgo, timeUntil } from "../../lib/labels.js";
import { APPROVE_HOLD_MS, atLeast, launchRequest, launchStage, nextStage, type LaunchStage } from "../../lib/launch.js";
import { formatApiError } from "../../lib/registry.js";
import type { AgentProfile } from "../../lib/types.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { StatusGlyph, type StatusGlyphKind } from "../StatusGlyph.js";
import { XIcon } from "../icons.js";
import { environmentLabel } from "../sessions/timeline.js";
import "./Approvals.css";
import { ErrorNotice } from "../ErrorNotice.js";

const POLL_MS = 1500;
/** How long "Agent started" shows before its session opens. */
const OPEN_AFTER_MS = 900;

const HEADLINES: Record<LaunchStage, string> = {
  waiting: "Waiting for approval",
  starting: "Starting the agent",
  started: "Agent started",
  failed: "The agent did not start",
  denied: "Launch denied",
  expired: "Request expired",
  cancelled: "Request cancelled",
};

const STOPPED: Partial<Record<LaunchStage, string>> = { denied: "Denied", expired: "Expired", cancelled: "Cancelled" };

type StepState = "done" | "current" | "next" | "stopped";

/** Requested, Approval, Running: where the launch is and where it stopped. */
function steps(stage: LaunchStage): Array<{ label: string; state: StepState; glyph: StatusGlyphKind }> {
  const stoppedAtApproval = stage in STOPPED;
  return [
    { label: "Requested", state: "done", glyph: "done" },
    {
      label: stage === "waiting" ? "Approval" : STOPPED[stage] ?? "Approved",
      state: stage === "waiting" ? "current" : stoppedAtApproval ? "stopped" : "done",
      glyph: stage === "waiting" ? "approval" : stoppedAtApproval ? "blocker" : "done",
    },
    {
      label: stage === "starting" ? "Starting" : stage === "failed" ? "Failed" : "Running",
      state: stage === "starting" ? "current" : stage === "started" ? "done" : stage === "failed" ? "stopped" : "next",
      glyph: stage === "failed" ? "blocker" : stage === "started" ? "done" : "working",
    },
  ];
}

interface LaunchApprovalDialogProps {
  approvalId: string;
  profiles: AgentProfile[];
  defaultProfileId: string | null;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  /** The request was decided, or its agent started. */
  onChanged: () => void;
}

/**
 * Follows one launch from its approval request to a running session. Closing it
 * leaves the request in Approvals; the host starts the agent whoever approves it.
 */
export function LaunchApprovalDialog({ approvalId, profiles, defaultProfileId, onClose, onOpenSession, onChanged }: LaunchApprovalDialogProps) {
  const { status: auth } = useAuth();
  const isAdmin = !auth?.required || auth.principal?.user.role === "admin";
  const [detail, setDetail] = useState<ApprovalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [always, setAlways] = useState(false);
  const [shown, setShown] = useState<{ stage: LaunchStage; since: number } | null>(null);
  const latest = useRef({ onOpenSession, onChanged });
  latest.current = { onOpenSession, onChanged };

  const load = useCallback(async () => {
    try {
      setDetail(await fetchApproval(approvalId));
      setError(null);
    } catch (err) {
      setError(formatApiError(err));
    }
  }, [approvalId]);

  const target = detail ? launchStage(detail.approval) : null;
  const settled = target !== null && target !== "waiting" && target !== "starting";

  useEffect(() => {
    void load();
    if (settled) return;
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [load, settled]);

  // Walk the shown stage towards the real one, holding each long enough to read.
  useEffect(() => {
    if (!target || busy) return;
    if (!shown) {
      setShown({ stage: target, since: Date.now() });
      return;
    }
    const next = nextStage(shown.stage, target, Date.now() - shown.since);
    if (!next) return;
    const timer = window.setTimeout(() => {
      setShown({ stage: next.stage, since: Date.now() });
      if (next.stage !== "starting") latest.current.onChanged();
    }, next.inMs);
    return () => window.clearTimeout(timer);
  }, [target, shown, busy]);

  const stage = shown?.stage ?? null;
  const sessionId = detail?.approval.execution?.session_id ?? null;
  // Only a launch watched here opens by itself; reopening a finished one does not.
  const watched = useRef(false);
  if (stage === "waiting" || stage === "starting") watched.current = true;
  useEffect(() => {
    if (stage !== "started" || !sessionId || !watched.current) return;
    const timer = window.setTimeout(() => latest.current.onOpenSession(sessionId), OPEN_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [stage, sessionId]);

  async function resolve(decision: "approve" | "deny") {
    setBusy(decision);
    setError(null);
    try {
      const approval = await atLeast(APPROVE_HOLD_MS, resolveApproval(approvalId, {
        decision,
        ...(decision === "approve" ? { grant_scope: always ? "rule" as const : "once" as const } : {}),
      }));
      setDetail((current) => (current ? { ...current, approval } : current));
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
    }
  }

  const approval = detail?.approval ?? null;
  const onServer = approval?.class === "environment.host";
  const request = approval ? launchRequest(approval) : null;
  const profileId = request?.profileId ?? defaultProfileId;
  const profile = profiles.find((item) => item.id === profileId) ?? null;
  const agent = profile ? [profile.title, adapterLabel(profile.adapter)].filter((item, index, all) => all.indexOf(item) === index).join(", ") : "";
  const model = request?.model ?? profile?.model ?? null;
  const facts: Array<[string, string]> = approval && request ? ([
    ["Agent", agent],
    ["Model", model ?? "Harness default"],
    ["Runs in", request.environment ? `${environmentLabel(request.environment)}${onServer ? ", on this server" : ""}` : ""],
    ["Requested", [approval.requested_by.label ? `by ${approval.requested_by.label}` : "", timeAgo(approval.created_at)].filter(Boolean).join(", ")],
    ["Expires", stage === "waiting" ? timeUntil(approval.expires_at) : ""],
  ] as Array<[string, string]>).filter(([, value]) => value) : [];

  return (
    <ModalBackdrop onClose={onClose} locked={busy !== null}>
      <section className="k-dialog lap" role="dialog" aria-modal="true" aria-labelledby="lap-title">
        <header className="k-dialog__header">
          <span>Start an agent</span>
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" aria-label="Close" disabled={busy !== null} onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body lap__body">
          {!stage || !approval || !request ? (
            error ? <ErrorNotice error={error} /> : <p className="k-loading">Loading…</p>
          ) : (
            <>
              <ol className="lap__steps">
                {steps(stage).map((step) => (
                  <li key={step.label} className={`lap__step lap__step--${step.state}`} aria-current={step.state === "current" ? "step" : undefined}>
                    <span className="lap__mark">{step.state === "next" ? <span className="lap__hollow" /> : <StatusGlyph kind={step.glyph} size={16} />}</span>
                    <span>{step.label}</span>
                  </li>
                ))}
              </ol>

              <h2 id="lap-title" className="lap__headline" aria-live="polite">{busy === "approve" ? "Approving" : HEADLINES[stage]}</h2>

              {stage === "failed" ? <ErrorNotice error={approval.execution?.detail ?? "The launch failed."} /> : null}
              {stage === "denied" && approval.reason ? <div className="k-callout">{approval.reason}</div> : null}

              <dl className="lap__facts">
                {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
              </dl>
              {request.prompt ? <blockquote className="lap__prompt">{request.prompt}</blockquote> : null}

              <ErrorNotice error={error} />

              {stage === "waiting" && detail?.can_resolve ? (
                <>
                  {isAdmin ? (
                    <label className="k-check">
                      <input type="checkbox" checked={always} disabled={busy !== null} onChange={(event) => setAlways(event.target.checked)} />
                      {onServer ? "Always allow launches on this server for this project" : "Always allow other models for this project"}
                    </label>
                  ) : null}
                  <div className="lap__actions">
                    <button type="button" className="k-btn k-btn--primary k-btn--lg" disabled={busy !== null} onClick={() => void resolve("approve")}>{busy === "approve" ? "Approving…" : "Approve and start"}</button>
                    <button type="button" className="k-btn k-btn--lg" disabled={busy !== null} onClick={() => void resolve("deny")}>{busy === "deny" ? "Denying…" : "Deny"}</button>
                  </div>
                </>
              ) : stage === "waiting" ? (
                <>
                  {detail?.reason ? <p className="k-note lap__reason">{detail.reason}</p> : null}
                  <div className="lap__actions"><button type="button" className="k-btn k-btn--lg" onClick={onClose}>Close</button></div>
                </>
              ) : stage === "starting" ? (
                <div className="lap__actions"><button type="button" className="k-btn k-btn--primary k-btn--lg" disabled>Starting…</button></div>
              ) : (
                <div className="lap__actions">
                  {stage === "started" && sessionId ? <button type="button" className="k-btn k-btn--primary k-btn--lg" onClick={() => onOpenSession(sessionId)}>Open session</button> : null}
                  <button type="button" className="k-btn k-btn--lg" onClick={onClose}>Close</button>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </ModalBackdrop>
  );
}
