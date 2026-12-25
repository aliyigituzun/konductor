import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Link } from "react-router-dom";
import remarkGfm from "remark-gfm";
import type { AgentProfile, RunSummary, Session } from "@konductor/schema";
import { useAuth } from "../../AuthContext.js";
import { fetchFleet, formatApiError, sendToAgent, stopAgent, type FleetAgent } from "../../lib/registry.js";
import {
  answerPermission,
  archiveSession,
  fetchSessionBlob,
  fetchSessionLogs,
  forkSession,
  handBackSession,
  interruptSession,
  resumeSession,
  sendSessionMessage,
  stopSession,
  updateSession,
} from "../../lib/sessions.js";
import { adapterLabel, enforcementLabel } from "../../lib/labels.js";
import { sessionModel } from "../../lib/models.js";
import { relativeTime } from "../../styles/ui.js";
import { pushSessionBranch } from "../../lib/approvals.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ChevronRightIcon, XIcon } from "../icons.js";
import { TerminalDialog } from "../agents/TerminalDialog.js";
import {
  canResume,
  contextLabel,
  environmentLabel,
  forkAncestry,
  forkLabel,
  formatJson,
  formatTokenCount,
  isLiveSession,
  isStructuredTransport,
  reduceTimeline,
  runDurationLabel,
  runKindLabel,
  sessionStatusColor,
  sessionStatusLabel,
  toolInputSummary,
  totalTokens,
  sessionUsageDetail,
  formatUsd,
  usageParts,
  transportLabel,
  unresolvedPermissions,
  type TimelineItem,
} from "./timeline.js";
import { TakeoverCommandDialog } from "./TakeoverCommandDialog.js";
import { useSessionStream, type StreamState } from "./useSessionStream.js";
import "./Sessions.css";
import { ErrorNotice } from "../ErrorNotice.js";

/** Items rendered at first; older ones appear on request so long logs stay fast. */
const RENDER_WINDOW = 200;

interface SessionDialogProps {
  sessionId: string;
  profiles: AgentProfile[];
  /** Sessions already loaded by the page, used to title fork parents. */
  knownSessions: Session[];
  onClose: () => void;
  onOpenSession: (id: string) => void;
  /** Called after any action that changes the session list. */
  onChanged?: () => void;
}

const STREAM_LABEL: Record<StreamState, string> = {
  loading: "Loading",
  live: "Live",
  reconnecting: "Reconnecting",
  polling: "Polling",
  closed: "Offline",
};

export function SessionDialog({ sessionId, profiles, knownSessions, onClose, onOpenSession, onChanged }: SessionDialogProps) {
  const stream = useSessionStream(sessionId);
  const { session, detail, events } = stream;
  const { status: auth } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [visible, setVisible] = useState(RENDER_WINDOW);
  const [forkFrom, setForkFrom] = useState<{ session_id: string; seq: number } | null>(null);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [pushResult, setPushResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [fleetAgent, setFleetAgent] = useState<FleetAgent | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const items = useMemo(() => reduceTimeline(events, sessionId), [events, sessionId]);
  const shown = items.slice(Math.max(0, items.length - visible));
  const hiddenCount = items.length - shown.length;

  const pending = useMemo(() => {
    const fromTimeline = unresolvedPermissions(items);
    const resolved = new Set(items.filter((item) => item.kind === "permission" && item.resolution).map((item) => (item as { request_id: string }).request_id));
    const seen = new Set(fromTimeline.map((item) => item.request_id));
    const extra = (detail?.pending_permissions ?? []).filter((item) => !seen.has(item.request_id) && !resolved.has(item.request_id));
    return [
      ...fromTimeline.map((item) => ({ request_id: item.request_id, summary: item.summary, tool_name: item.tool_name, options: item.options })),
      ...extra.map((item) => ({ request_id: item.request_id, summary: item.summary, tool_name: item.tool_name ?? null, options: item.options ?? [] })),
    ];
  }, [items, detail]);

  const known = useMemo(() => new Map(knownSessions.map((item) => [item.id, item])), [knownSessions]);
  const ancestry = session ? forkAncestry(session, known) : [];
  const profile = session ? profiles.find((item) => item.id === session.profile_id) : undefined;
  const capabilities = detail?.capabilities ?? null;
  const live = session ? isLiveSession(session.status) : false;
  const activeRun = detail?.runs.find((run) => run.id === session?.active_run_id) ?? null;
  const tmuxActive = session?.transport === "tmux" && Boolean(session.active_run_id);
  const inTakeover = tmuxActive && activeRun?.run_kind === "takeover";
  const terminalSlug = tmuxActive ? activeRun?.slug ?? null : null;
  const terminalRunId = tmuxActive ? session?.active_run_id ?? null : null;
  const authEnabled = Boolean(auth?.required);
  const principal = auth?.principal ?? null;
  const canShare = authEnabled && session !== null && (!principal || principal.user.role === "admin" || principal.user.id === session.owner_user_id);

  // Follow the tail while the operator is at the bottom; leave them alone otherwise.
  useEffect(() => {
    const element = scroller.current;
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [items.length, shown[shown.length - 1]]);

  // The stream carries the session, not its runs. A run started elsewhere (a takeover
  // from the CLI) has to be loaded before Hand back can apply to it.
  useEffect(() => {
    const runId = session?.active_run_id;
    if (runId && detail && !detail.runs.some((run) => run.id === runId)) void stream.refresh().catch(() => undefined);
  }, [session?.active_run_id]);

  // The tmux mirror needs the fleet's view of the pane.
  useEffect(() => {
    if (!terminalRunId) {
      setFleetAgent(null);
      return;
    }
    let cancelled = false;
    const tick = async () => {
      try {
        const { agents } = await fetchFleet();
        if (!cancelled) setFleetAgent(agents.find((agent) => agent.run_id === terminalRunId) ?? null);
      } catch {
        if (!cancelled) setFleetAgent(null);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [terminalRunId]);

  const act = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await stream.refresh().catch(() => undefined);
      onChanged?.();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  }, [stream, onChanged]);

  const send = async () => {
    const text = draft.trim();
    if (!text || !session) return;
    stickToBottom.current = true;
    await act(async () => {
      if (live) await sendSessionMessage(sessionId, text);
      else await resumeSession(sessionId, text);
      setDraft("");
    });
  };

  const rename = () => {
    if (!session) return;
    const title = window.prompt("Session title", session.title)?.trim();
    if (title && title !== session.title) void act(() => updateSession(sessionId, { title }));
  };

  const archive = () => {
    if (!session || !window.confirm(`Archive "${session.title}"? Its environment is destroyed.`)) return;
    void act(async () => {
      await archiveSession(sessionId);
      onClose();
    });
  };

  const push = () => void act(async () => {
    setPushResult(null);
    const approval = await pushSessionBranch(sessionId);
    setPushResult({ ok: approval.execution?.ok ?? false, text: approval.execution?.detail ?? approval.status });
  });

  const handBack = () => void act(async () => {
    await handBackSession(sessionId);
    setTerminalOpen(false);
  });

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog ses" role="dialog" aria-modal="true" aria-labelledby="session-title">
        <header className="k-dialog__header ses__header">
          <div className="ses__heading">
            <div className="ses__title-row">
              <button type="button" id="session-title" className="ses__title" onClick={rename} title="Rename">
                {session?.title ?? "Session"}
              </button>
              {session ? <span className="k-pill" style={{ color: sessionStatusColor(session.status) }}>{sessionStatusLabel(session.status)}</span> : null}
              {/* A finished session has nothing to follow, so only trouble is worth a label. */}
              {live || stream.state === "loading" || stream.state === "closed"
                ? <span className={`ses__stream ses__stream--${stream.state}`}>{STREAM_LABEL[stream.state]}</span>
                : null}
            </div>
            {session ? (
              <div className="ses__meta k-truncate">
                {[...new Set([profile?.title, adapterLabel(session.adapter_id)].filter(Boolean))].join(" · ")}{" · "}{sessionModel(session).label}
                {" · "}{transportLabel(session.transport)}
                {detail?.environment ? ` · ${environmentLabel(detail.environment.kind)}` : ""}
                {session.branch ? ` · ${session.branch}` : ""}
                {" · "}{relativeTime(session.last_activity_at ?? session.updated_at)}
              </div>
            ) : null}
            {ancestry.length > 0 ? (
              <div className="ses__fork-links">
                {ancestry.map((link) => (
                  <button key={link.session_id} type="button" className="k-link" onClick={() => onOpenSession(link.session_id)}>{forkLabel(link)}</button>
                ))}
              </div>
            ) : null}
          </div>
          <span className="k-spacer" />
          <div className="ses__actions">
            {canShare && session ? (
              <label className="ses__share" title="Visible to project members">
                <input
                  type="checkbox"
                  checked={session.visibility === "project"}
                  disabled={busy}
                  onChange={(event) => void act(() => updateSession(sessionId, { visibility: event.target.checked ? "project" : "private" }))}
                />
                Shared
              </label>
            ) : null}
            {terminalSlug ? <button type="button" className="k-btn k-btn--sm" onClick={() => setTerminalOpen(true)}>Terminal</button> : null}
            {tmuxActive ? <button type="button" className="k-btn k-btn--sm" onClick={() => setTakeoverOpen(true)}>Attach</button> : null}
            {inTakeover ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={handBack}>Hand back</button>
            ) : session && isStructuredTransport(session.transport) && live ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => setTakeoverOpen(true)}>Take over</button>
            ) : null}
            {live && capabilities?.interrupt && session?.status === "working" ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void act(() => interruptSession(sessionId))}>Interrupt</button>
            ) : null}
            {live ? (
              <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => void act(() => stopSession(sessionId))}>Stop</button>
            ) : null}
            {session && canResume(session.status) && (capabilities?.resume ?? true) ? (
              <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={busy} onClick={() => void act(() => resumeSession(sessionId))}>Resume</button>
            ) : null}
            {session?.branch && session.status !== "archived" ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={push}>Push</button>
            ) : null}
            {session && session.status !== "archived" && !live ? (
              <button type="button" className="k-btn k-btn--sm k-btn--ghost" disabled={busy} onClick={archive}>Archive</button>
            ) : null}
          </div>
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>

        <ErrorNotice error={error ?? stream.error} className="ses__error" />
        {session?.waiting_approval ? (
          <div className="k-callout k-callout--warning ses__error">
            Waiting on approval · <Link className="k-link" to={`/project/${encodeURIComponent(session.project_id)}?tab=agents&view=approvals`}>Approvals</Link>
          </div>
        ) : null}
        {pushResult ? <div className={`k-callout ${pushResult.ok ? "k-callout--success" : "k-callout--danger"} ses__error`}>{pushResult.text}</div> : null}

        <div
          className="ses__log"
          ref={scroller}
          onScroll={(event) => {
            const element = event.currentTarget;
            stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
          }}
        >
          {hiddenCount > 0 || stream.hasEarlier ? (
            <div className="ses__earlier">
              <button
                type="button"
                className="k-btn k-btn--sm k-btn--ghost"
                onClick={() => {
                  stickToBottom.current = false;
                  if (hiddenCount > 0) setVisible((current) => current + RENDER_WINDOW);
                  else void stream.loadEarlier().then(() => setVisible((current) => current + RENDER_WINDOW));
                }}
              >
                {hiddenCount > 0 ? `Show ${Math.min(hiddenCount, RENDER_WINDOW)} earlier` : "Load earlier"}
              </button>
            </div>
          ) : null}
          {stream.state === "loading" && items.length === 0 ? <p className="k-loading">Loading…</p> : null}
          {stream.state !== "loading" && items.length === 0 && !stream.error ? (
            !live && detail && detail.runs.length > 0
              ? <RunRecords sessionId={sessionId} runs={detail.runs} />
              : <p className="k-empty ses__empty">No events</p>
          ) : null}
          {shown.map((item, index) => {
            const firstOwn = !item.inherited && index > 0 && shown[index - 1]!.inherited;
            return (
              <div key={item.key}>
                {firstOwn ? <div className="ses__fork-divider"><span>Fork point</span></div> : null}
                <TimelineRow
                  item={item}
                  sessionId={sessionId}
                  busy={busy}
                  onFork={() => setForkFrom({ session_id: item.session_id, seq: item.seq })}
                  onAnswer={(requestId, decision, optionId) => void act(() => answerPermission(sessionId, requestId, decision, optionId))}
                />
              </div>
            );
          })}
        </div>

        {pending.length > 0 ? (
          <div className="ses__pending">
            {pending.map((request) => (
              <div key={request.request_id} className="ses__pending-row">
                <span className="k-pill ses__pill--warning">Approval</span>
                <span className="k-truncate ses__pending-summary" title={request.summary}>
                  {request.tool_name ? <strong>{request.tool_name}</strong> : null} {request.summary}
                </span>
                <PermissionButtons
                  options={request.options}
                  busy={busy}
                  onAnswer={(decision, optionId) => void act(() => answerPermission(sessionId, request.request_id, decision, optionId))}
                />
              </div>
            ))}
          </div>
        ) : null}

        <footer className="ses__composer">
          {session ? <SessionMeter session={session} run={activeRun ?? detail?.runs[0] ?? null} /> : null}
          {session?.status === "archived" ? (
            <span className="k-faint">Archived</span>
          ) : inTakeover ? (
            <span className="k-faint">In terminal · hand back to continue here</span>
          ) : (
            <>
              <textarea
                className="k-textarea ses__input"
                rows={1}
                placeholder={live ? "Message… (Enter sends, Shift+Enter for a new line)" : "Resume with a message…"}
                value={draft}
                disabled={!session}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void send();
                  }
                }}
              />
              <button type="button" className="k-btn k-btn--primary" disabled={busy || !draft.trim() || !session} onClick={() => void send()}>
                {live ? "Send" : "Resume"}
              </button>
            </>
          )}
        </footer>
      </section>

      {forkFrom && session ? (
        <ForkDialog
          seq={forkFrom.seq}
          defaultTitle={`${session.title} (fork)`}
          onClose={() => setForkFrom(null)}
          onFork={async (input) => {
            const created = await forkSession(forkFrom.session_id, { seq: forkFrom.seq, ...input });
            setForkFrom(null);
            onChanged?.();
            onOpenSession(created.id);
          }}
        />
      ) : null}

      {takeoverOpen ? (
        <TakeoverCommandDialog
          sessionId={sessionId}
          onClose={() => setTakeoverOpen(false)}
          onStarted={() => void act(async () => undefined)}
        />
      ) : null}

      {terminalOpen && terminalSlug ? (
        <TerminalDialog
          slug={terminalSlug}
          agent={fleetAgent}
          pending={fleetAgent === null}
          busy={busy}
          onSend={async (slug, text) => { await sendToAgent(slug, text); }}
          onStop={async (slug) => {
            await act(() => stopAgent(slug));
            setTerminalOpen(false);
          }}
          onClose={() => setTerminalOpen(false)}
        />
      ) : null}
    </ModalBackdrop>
  );
}

// ---- run record ------------------------------------------------------------------

/**
 * Sessions migrated from runs that predate the event log have no timeline. Their task,
 * outcome and host log are still on record, so show those.
 */
function RunRecords({ sessionId, runs }: { sessionId: string; runs: RunSummary[] }) {
  const [logs, setLogs] = useState<Map<string, string> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLogs(null);
    setError(null);
    fetchSessionLogs(sessionId)
      .then((next) => { if (!cancelled) setLogs(new Map(next.map((entry) => [entry.run_id, entry.log]))); })
      .catch((err: unknown) => { if (!cancelled) setError(formatApiError(err)); });
    return () => { cancelled = true; };
  }, [sessionId]);

  return (
    <>
      {runs.map((run) => {
        const log = logs?.get(run.id)?.trim();
        const duration = runDurationLabel(run.started_at, run.ended_at);
        return (
          <section key={run.id} className="ses__record">
            <span className="ses__line ses__line--meta">
              {new Date(run.started_at).toLocaleString()}{duration ? ` · ${duration}` : ""}
              {run.exit_code !== null && run.exit_code !== undefined ? ` · exit ${run.exit_code}` : ""}
            </span>
            {run.prompt_excerpt.trim() ? <><span className="ses__label">Task</span><p className="ses__record-task">{run.prompt_excerpt.trim()}</p></> : null}
            {run.last_error ? <><span className="ses__label">Error</span><pre className="ses__pre ses__pre--danger">{run.last_error}</pre></> : null}
            <span className="ses__label">Log</span>
            {error ? <ErrorNotice error={error} />
              : logs === null ? <span className="k-loading">Loading…</span>
              : log ? <pre className="ses__pre">{log}</pre>
              : <span className="k-faint">No log was kept</span>}
          </section>
        );
      })}
    </>
  );
}

// ---- timeline rows ---------------------------------------------------------------

interface RowProps {
  item: TimelineItem;
  sessionId: string;
  busy: boolean;
  onFork: () => void;
  onAnswer: (requestId: string, decision: "allow" | "deny", optionId?: string) => void;
}

function TimelineRow({ item, sessionId, busy, onFork, onAnswer }: RowProps) {
  const className = `ses__item ses__item--${item.kind}${item.inherited ? " ses__item--inherited" : ""}`;
  const forkable = item.kind === "user" || item.kind === "assistant" || item.kind === "tool" || item.kind === "turn";
  return (
    <div className={className}>
      <span className="ses__seq" title={new Date(item.at).toLocaleString()}>#{item.seq}</span>
      <div className="ses__body"><ItemBody item={item} sessionId={sessionId} busy={busy} onAnswer={onAnswer} /></div>
      {forkable ? (
        <button type="button" className="k-btn k-btn--ghost k-btn--sm ses__fork" onClick={onFork}>Fork from here</button>
      ) : null}
    </div>
  );
}

function ItemBody({ item, sessionId, busy, onAnswer }: Omit<RowProps, "onFork">) {
  switch (item.kind) {
    case "user":
      return (
        <div className="ses__msg ses__msg--user">
          <span className="ses__who">{item.author ?? "You"}</span>
          <div className="prose ses__md"><ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown></div>
        </div>
      );
    case "assistant":
      return (
        <div className="ses__msg">
          <span className="ses__who">Agent{item.streaming ? " · typing" : ""}</span>
          <div className="prose ses__md"><ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown></div>
        </div>
      );
    case "thinking":
      return (
        <details className="ses__fold">
          <summary><ChevronRightIcon className="k-chevron" size={12} />Thinking</summary>
          <pre className="ses__pre ses__pre--soft">{item.text}</pre>
        </details>
      );
    case "tool":
      return <ToolBody item={item} sessionId={sessionId} />;
    case "permission":
      return (
        <div className="ses__permission">
          <span className="ses__line">
            <span className="k-pill ses__pill--warning">Approval</span>
            {item.tool_name ? <strong>{item.tool_name}</strong> : null}
            <span>{item.summary}</span>
          </span>
          {item.input !== undefined ? <pre className="ses__pre">{formatJson(item.input)}</pre> : null}
          {item.resolution ? (
            <span className="k-row__meta">
              {item.resolution.decision === "allow" ? "Allowed" : item.resolution.decision === "deny" ? "Denied" : "Cancelled"}
              {item.resolution.by ? ` by ${item.resolution.by}` : ""}
            </span>
          ) : item.inherited ? null : (
            <PermissionButtons options={item.options} busy={busy} onAnswer={(decision, optionId) => onAnswer(item.request_id, decision, optionId)} />
          )}
        </div>
      );
    case "turn":
      return (
        <span className="ses__line ses__line--meta">
          Turn complete{item.stop_reason && item.stop_reason !== "end_turn" ? ` · ${item.stop_reason}` : ""}
          {item.usage ? ` · ${[formatUsd(item.usage.cost_usd, 3), ...usageParts(item.usage)].join(" · ")}` : ""}
          {item.cache_expired ? <span className="ses__cache-expired" title="This turn waited longer than the prompt cache lasts, then rewrote its context."> · cache likely expired</span> : null}
        </span>
      );
    case "status":
      return <span className="ses__line ses__line--meta">{sessionStatusLabel(item.status)}{item.reason ? ` · ${item.reason}` : ""}</span>;
    case "run":
      return item.phase === "started"
        ? <span className="ses__line ses__line--meta">{runKindLabel(item.run_kind)} · {transportLabel(item.transport)}</span>
        : (
          <span className={`ses__line ses__line--meta${item.outcome === "failed" ? " ses__line--danger" : ""}`}>
            Run {item.outcome.replace("_", " ")}{item.exit_code !== null ? ` · exit ${item.exit_code}` : ""}{item.error ? ` · ${item.error}` : ""}
          </span>
        );
    case "handoff":
      return <span className="ses__line ses__line--meta">Handed from {transportLabel(item.from)} to {transportLabel(item.to)}{item.by ? ` by ${item.by}` : ""}</span>;
    case "forked":
      return <span className="ses__line ses__line--meta">Forked at #{item.from.seq}</span>;
    case "created":
      return <span className="ses__line ses__line--meta">Created · {item.title}</span>;
    case "terminal":
      return (
        <details className="ses__fold">
          <summary><ChevronRightIcon className="k-chevron" size={12} />Terminal output</summary>
          <pre className="ses__pre">{item.text}</pre>
        </details>
      );
    case "memory":
      return (
        <span className="ses__line ses__line--meta">
          Memory {item.action}{item.query ? ` · “${item.query}”` : ""}{item.entry_ids.length ? ` · ${item.entry_ids.length} entr${item.entry_ids.length === 1 ? "y" : "ies"}` : ""}
        </span>
      );
    case "environment":
      return <span className="ses__line ses__line--meta">Environment {item.state}</span>;
    case "error":
      return <span className="ses__line ses__line--danger">{item.fatal ? "Fatal: " : ""}{item.message}</span>;
    case "notice":
      return <span className={`ses__line ${item.tone === "warning" ? "ses__line--warning" : "ses__line--meta"}`}>{item.text}</span>;
    case "approval":
      return (
        <span className={`ses__line ${item.ok === false ? "ses__line--danger" : "ses__line--meta"}`}>
          Approval {item.approval_id} {item.phase} · {item.text}{item.by ? ` · ${item.by}` : ""}
        </span>
      );
  }
}

/**
 * Session totals, live context occupancy, and the run's spend limit, each labelled
 * with how far it can be trusted. Cumulative usage and occupancy are different
 * numbers and are shown apart.
 */
function SessionMeter({ session, run }: { session: Session; run: RunSummary | null }) {
  const policy = run?.policy ?? null;
  const tokens = totalTokens(session.usage);
  const estimated = policy ? policy.token_accuracy !== "reported" : !isStructuredTransport(session.transport);
  const cost = session.usage.cost_usd;
  const context = contextLabel(session.context);
  const runCost = run?.usage?.cost_usd ?? null;
  const model = sessionModel(session);
  return (
    <span className="ses__usage">
      <span className={model.mismatch ? "ses__model-warning" : "ses__model"}>{model.mismatch ?? model.label}</span>
      {tokens > 0 || (cost ?? 0) > 0 ? (
        <span title={`Estimated cost · ${session.usage.input_tokens.toLocaleString()} fresh input · ${session.usage.cache_read_tokens.toLocaleString()} cache read · ${session.usage.cache_write_tokens.toLocaleString()} cache write · ${session.usage.output_tokens.toLocaleString()} output${policy ? ` · subagent spend ${policy.subagent_usage === "included" ? "included" : "not reported"}` : ""}`}>
          {sessionUsageDetail(session, estimated)}
        </span>
      ) : null}
      {context ? <span>{context}</span> : null}
      {policy?.max_budget_usd ? (
        <span title={enforcementLabel(policy.budget_enforcement)}>
          Run ${(runCost ?? 0).toFixed(2)} / ${policy.max_budget_usd.toFixed(2)}{policy.budget_enforcement === "none" ? " · not enforced" : ""}
        </span>
      ) : null}
    </span>
  );
}

function ToolBody({ item, sessionId }: { item: Extract<TimelineItem, { kind: "tool" }>; sessionId: string }) {
  const [full, setFull] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const summary = toolInputSummary(item.input, item.paths);
  const stateLabel = item.state === "running" ? "running" : item.state === "ok" ? "ok" : "failed";

  const onToggle = (open: boolean) => {
    if (!open || !item.blob_ref || full !== null || loading) return;
    setLoading(true);
    // Blobs belong to the log that recorded them, which is the parent for inherited calls.
    fetchSessionBlob(item.session_id || sessionId, item.blob_ref)
      .then(setFull)
      .catch((err: unknown) => setLoadError(formatApiError(err)))
      .finally(() => setLoading(false));
  };

  return (
    <details className="ses__fold ses__tool" onToggle={(event) => onToggle(event.currentTarget.open)}>
      <summary>
        <ChevronRightIcon className="k-chevron" size={12} />
        <strong className="ses__tool-name">{item.name}</strong>
        <span className="k-truncate ses__tool-summary k-mono">{summary}</span>
        <span className={`ses__tool-state ses__tool-state--${item.state}`}>{stateLabel}</span>
      </summary>
      <div className="ses__tool-detail">
        {item.input !== undefined ? (<><span className="ses__label">Input</span><pre className="ses__pre">{formatJson(item.input)}</pre></>) : null}
        {item.output !== null || item.blob_ref ? (
          <>
            <span className="ses__label">Output{item.blob_ref && full === null ? " (truncated)" : ""}</span>
            <pre className={`ses__pre${item.state === "error" ? " ses__pre--danger" : ""}`}>{full ?? item.output ?? ""}</pre>
            {loading ? <span className="k-loading">Loading full output…</span> : null}
            <ErrorNotice error={loadError} />
          </>
        ) : null}
      </div>
    </details>
  );
}

function PermissionButtons({ options, busy, onAnswer }: {
  options: Array<{ id: string; label: string }>;
  busy: boolean;
  onAnswer: (decision: "allow" | "deny", optionId?: string) => void;
}) {
  return (
    <span className="ses__answer">
      {options.length > 0
        ? options.map((option) => (
          <button key={option.id} type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => onAnswer("allow", option.id)}>{option.label}</button>
        ))
        : <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={busy} onClick={() => onAnswer("allow")}>Allow</button>}
      <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => onAnswer("deny")}>Deny</button>
    </span>
  );
}

function ForkDialog({ seq, defaultTitle, onClose, onFork }: {
  seq: number;
  defaultTitle: string;
  onClose: () => void;
  onFork: (input: { title?: string; prompt?: string; start: boolean }) => Promise<void>;
}) {
  const [title, setTitle] = useState(defaultTitle);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onFork({
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        start: prompt.trim().length > 0,
      });
    } catch (err) {
      setError(formatApiError(err));
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog ses__fork-dialog" role="dialog" aria-modal="true" aria-labelledby="fork-title">
        <header className="k-dialog__header">
          <span id="fork-title">Fork from #{seq}</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body ses__fork-body">
          <label className="k-field">
            <span className="k-label">Title</span>
            <input className="k-input" value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
          </label>
          <label className="k-field">
            <span className="k-label">First message</span>
            <textarea className="k-textarea" placeholder="Optional; starts the fork right away" value={prompt} onChange={(event) => setPrompt(event.target.value)} />
          </label>
          <ErrorNotice error={error} />
          <div className="k-actions">
            <span className="k-spacer" />
            <button type="button" className="k-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" onClick={() => void submit()} disabled={busy}>{busy ? "Forking…" : prompt.trim() ? "Fork and start" : "Fork"}</button>
          </div>
        </div>
      </section>
    </ModalBackdrop>
  );
}
