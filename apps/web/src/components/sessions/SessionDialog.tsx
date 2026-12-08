import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AgentProfile, Session } from "@konductor/schema";
import { useAuth } from "../../AuthContext.js";
import { fetchFleet, formatApiError, sendToAgent, stopAgent, type FleetAgent } from "../../lib/registry.js";
import {
  answerPermission,
  archiveSession,
  fetchSessionBlob,
  forkSession,
  handBackSession,
  interruptSession,
  resumeSession,
  sendSessionMessage,
  stopSession,
  takeOverSession,
  updateSession,
  type TakeoverResult,
} from "../../lib/sessions.js";
import { relativeTime } from "../../styles/ui.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ChevronRightIcon, XIcon } from "../icons.js";
import { CopyButton } from "../agents/CopyButton.js";
import { TerminalDialog } from "../agents/TerminalDialog.js";
import {
  canResume,
  environmentLabel,
  forkAncestry,
  forkLabel,
  formatJson,
  formatTokenCount,
  isLiveSession,
  isStructuredTransport,
  reduceTimeline,
  runKindLabel,
  sessionStatusColor,
  sessionStatusLabel,
  toolInputSummary,
  totalTokens,
  transportLabel,
  unresolvedPermissions,
  type TimelineItem,
} from "./timeline.js";
import { useSessionStream, type StreamState } from "./useSessionStream.js";
import "./Sessions.css";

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
  const [takeover, setTakeover] = useState<TakeoverResult | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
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
  const inTakeover = tmuxActive && (activeRun?.run_kind === "takeover" || takeover !== null);
  const terminalSlug = takeover?.run.slug ?? (tmuxActive ? activeRun?.slug ?? null : null);
  const terminalRunId = takeover?.run.id ?? (tmuxActive ? session?.active_run_id ?? null : null);
  const authEnabled = Boolean(auth?.required);
  const principal = auth?.principal ?? null;
  const canShare = authEnabled && session !== null && (!principal || principal.user.role === "admin" || principal.user.id === session.owner_user_id);

  // Follow the tail while the operator is at the bottom; leave them alone otherwise.
  useEffect(() => {
    const element = scroller.current;
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [items.length, shown[shown.length - 1]]);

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

  const startTakeover = () => void act(async () => {
    const result = await takeOverSession(sessionId);
    setTakeover(result);
    setTerminalOpen(true);
  });

  const handBack = () => void act(async () => {
    await handBackSession(sessionId);
    setTakeover(null);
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
              <span className={`ses__stream ses__stream--${stream.state}`}>{STREAM_LABEL[stream.state]}</span>
            </div>
            {session ? (
              <div className="ses__meta k-truncate">
                {profile?.title ?? session.profile_id} · {session.adapter_id}{session.model ? ` · ${session.model}` : ""}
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
            {inTakeover ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={handBack}>Hand back</button>
            ) : session && isStructuredTransport(session.transport) && capabilities?.takeover && live ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={startTakeover}>Take over</button>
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
            {session && session.status !== "archived" && !live ? (
              <button type="button" className="k-btn k-btn--sm k-btn--ghost" disabled={busy} onClick={archive}>Archive</button>
            ) : null}
          </div>
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>

        {takeover && inTakeover ? (
          <div className="term__attach">
            <span className="fleet__attach-label">Attach</span>
            <code className="fleet__attach-cmd">{takeover.attach_command}</code>
            <CopyButton text={takeover.attach_command} />
          </div>
        ) : null}

        {stream.error || error ? <div className="k-callout k-callout--danger ses__error">{error ?? stream.error}</div> : null}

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
          {stream.state !== "loading" && items.length === 0 ? <p className="k-empty ses__empty">No events</p> : null}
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
          {session && totalTokens(session.usage) > 0 ? (
            <span className="ses__usage" title={`${session.usage.input_tokens.toLocaleString()} in · ${session.usage.output_tokens.toLocaleString()} out · ${session.usage.cache_read_tokens.toLocaleString()} cache read · ${session.usage.cache_write_tokens.toLocaleString()} cache write`}>
              {isStructuredTransport(session.transport) ? "" : "~"}{formatTokenCount(totalTokens(session.usage))} tok
              {session.usage.cost_usd !== null ? ` · $${session.usage.cost_usd.toFixed(2)}` : ""}
            </span>
          ) : null}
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

      {terminalOpen && terminalSlug ? (
        <TerminalDialog
          slug={terminalSlug}
          agent={fleetAgent}
          pending={fleetAgent === null && takeover !== null}
          attachCommand={takeover?.attach_command ?? null}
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
          {item.usage ? ` · ${formatTokenCount(item.usage.input_tokens)} in · ${formatTokenCount(item.usage.output_tokens)} out${item.usage.cost_usd !== null ? ` · $${item.usage.cost_usd.toFixed(3)}` : ""}` : ""}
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
  }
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
            {loadError ? <span className="k-error">{loadError}</span> : null}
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
          {error ? <div className="k-callout k-callout--danger">{error}</div> : null}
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
