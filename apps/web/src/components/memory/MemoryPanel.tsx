import { useCallback, useDeferredValue, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { MemoryDigest, MemoryEntry, MemoryKind, MemoryStatus } from "@konductor/schema";
import { formatApiError } from "../../lib/registry.js";
import {
  archiveMemory,
  consolidateMemory,
  createMemory,
  fetchMemoryDigest,
  isMissingRoute,
  listMemory,
  updateMemory,
  type ConsolidationResult,
} from "../../lib/sessions.js";
import { relativeTime } from "../../styles/ui.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ChevronRightIcon, PlusIcon, XIcon } from "../icons.js";
import { MEMORY_KINDS } from "../sessions/timeline.js";
import { consolidationSummary, parseTags } from "./helpers.js";
import "./Memory.css";

const STATUSES: Array<{ id: MemoryStatus | "all"; label: string }> = [
  { id: "active", label: "Active" },
  { id: "superseded", label: "Superseded" },
  { id: "archived", label: "Archived" },
  { id: "all", label: "All" },
];

interface MemoryPanelProps {
  projectId: string;
  onOpenSession: (sessionId: string) => void;
}

export function MemoryPanel({ projectId, onOpenSession }: MemoryPanelProps) {
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null);
  const [digest, setDigest] = useState<MemoryDigest | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<MemoryKind | "">("");
  const [tags, setTags] = useState("");
  const [status, setStatus] = useState<MemoryStatus | "all">("active");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConsolidationResult | null>(null);
  const [editing, setEditing] = useState<MemoryEntry | "new" | null>(null);
  const deferredQuery = useDeferredValue(query);
  const deferredTags = useDeferredValue(tags);

  const load = useCallback(async () => {
    try {
      const [list, nextDigest] = await Promise.all([
        listMemory(projectId, { q: deferredQuery, kinds: kind ? [kind] : [], tags: parseTags(deferredTags), status }),
        fetchMemoryDigest(projectId).catch(() => null),
      ]);
      setEntries(list);
      setDigest(nextDigest);
      setUnavailable(false);
    } catch (err) {
      if (isMissingRoute(err)) setUnavailable(true);
      else setError(formatApiError(err));
      setEntries([]);
    }
  }, [projectId, deferredQuery, kind, deferredTags, status]);

  useEffect(() => { void load(); }, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await load();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const consolidate = () => void act(async () => {
    setResult(null);
    setResult(await consolidateMemory(projectId));
  });

  if (unavailable) return <p className="k-empty mem__unavailable">Memory is not available on this host.</p>;

  return (
    <div className="mem">
      {error ? <div className="k-callout k-callout--danger">{error}</div> : null}

      <details className="k-section" open>
        <summary className="k-section__header k-section__summary">
          <ChevronRightIcon className="k-chevron" />
          Digest
          {digest ? <span className="k-row__meta mem__digest-meta">v{digest.version} · {relativeTime(digest.created_at)} · {digest.entry_ids.length} entries</span> : null}
          <span className="k-spacer" />
          <button
            type="button"
            className="k-btn k-btn--sm"
            disabled={busy}
            onClick={(event) => { event.preventDefault(); consolidate(); }}
          >
            {busy && result === null ? "Consolidating…" : "Consolidate now"}
          </button>
        </summary>
        {result ? (
          <div className="k-callout k-callout--success mem__result">
            {consolidationSummary(result)}
            {result.session_id ? <> · <button type="button" className="k-link" onClick={() => onOpenSession(result.session_id!)}>Open session</button></> : null}
          </div>
        ) : null}
        {digest ? (
          <div className="k-section__body">
            <div className="prose mem__md"><ReactMarkdown remarkPlugins={[remarkGfm]}>{digest.body}</ReactMarkdown></div>
            {digest.session_id ? (
              <button type="button" className="k-link mem__source" onClick={() => onOpenSession(digest.session_id!)}>Consolidation session</button>
            ) : null}
          </div>
        ) : <p className="k-empty mem__empty">No digest yet</p>}
      </details>

      <section className="k-section">
        <div className="k-section__header mem__toolbar">
          Entries<span className="k-section__count">{entries?.length ?? 0}</span>
          <input className="k-input mem__search" type="search" placeholder="Search" aria-label="Search memory" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select className="k-select mem__kind" aria-label="Kind" value={kind} onChange={(event) => setKind(event.target.value as MemoryKind | "")}>
            <option value="">All kinds</option>
            {MEMORY_KINDS.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <input className="k-input mem__tags" placeholder="Tags" aria-label="Filter by tags" value={tags} onChange={(event) => setTags(event.target.value)} />
          <div className="k-seg" role="tablist" aria-label="Status">
            {STATUSES.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={status === item.id} className={`k-seg__btn${status === item.id ? " k-seg__btn--active" : ""}`} onClick={() => setStatus(item.id)}>{item.label}</button>
            ))}
          </div>
          <span className="k-spacer" />
          <button type="button" className="k-btn k-btn--sm k-btn--primary" onClick={() => setEditing("new")}><PlusIcon /> Add</button>
        </div>
        <div className="k-section__body k-section__body--flush">
          {entries === null ? <p className="k-loading mem__empty">Loading…</p> : entries.length === 0 ? <p className="k-empty mem__empty">No entries</p> : entries.map((entry) => (
            <article key={entry.id} className={`mem__row${entry.status !== "active" ? " mem__row--inactive" : ""}`}>
              <div className="mem__main">
                <div className="mem__headline">
                  <span className={`k-tag mem__kind-tag mem__kind-tag--${entry.kind}`}>{entry.kind}</span>
                  <strong className="k-truncate">{entry.title}</strong>
                  {entry.pinned ? <span className="k-tag k-tag--accent">Pinned</span> : null}
                  {entry.status !== "active" ? <span className="k-tag">{entry.status}</span> : null}
                </div>
                <p className="mem__body">{entry.body}</p>
                <div className="mem__meta">
                  {entry.tags.length ? <span className="k-tags">{entry.tags.map((tag) => <button key={tag} type="button" className="k-tag mem__tag" onClick={() => setTags(tag)}>{tag}</button>)}</span> : null}
                  <span>{Math.round(entry.confidence * 100)}%</span>
                  <span>{entry.source.author ?? "unknown"}</span>
                  {entry.source.session_id ? <button type="button" className="k-link" onClick={() => onOpenSession(entry.source.session_id!)}>Source session</button> : null}
                  <span>{relativeTime(entry.updated_at)}</span>
                </div>
              </div>
              <div className="mem__actions">
                <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => void act(() => updateMemory(projectId, entry.id, { pinned: !entry.pinned }))}>{entry.pinned ? "Unpin" : "Pin"}</button>
                <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => setEditing(entry)}>Edit</button>
                {entry.status !== "archived" ? (
                  <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => { if (window.confirm(`Archive "${entry.title}"?`)) void act(() => archiveMemory(projectId, entry.id)); }}>Archive</button>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      </section>

      {editing ? (
        <MemoryEntryDialog
          entry={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSave={async (input) => {
            if (editing === "new") await createMemory(projectId, { ...input, supersedes: [] });
            else await updateMemory(projectId, editing.id, input);
            setEditing(null);
            await load();
          }}
        />
      ) : null}
    </div>
  );
}

interface EntryInput {
  kind: MemoryKind;
  title: string;
  body: string;
  tags: string[];
  confidence: number;
}

function MemoryEntryDialog({ entry, onClose, onSave }: {
  entry: MemoryEntry | null;
  onClose: () => void;
  onSave: (input: EntryInput) => Promise<void>;
}) {
  const [kind, setKind] = useState<MemoryKind>(entry?.kind ?? "fact");
  const [title, setTitle] = useState(entry?.title ?? "");
  const [body, setBody] = useState(entry?.body ?? "");
  const [tags, setTags] = useState(entry?.tags.join(", ") ?? "");
  const [confidence, setConfidence] = useState(String(Math.round((entry?.confidence ?? 0.7) * 100)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confidenceValue = Number(confidence);
  const valid = title.trim().length > 0 && title.trim().length <= 200 && body.length <= 8000 && Number.isFinite(confidenceValue) && confidenceValue >= 0 && confidenceValue <= 100;

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({ kind, title: title.trim(), body: body.trim(), tags: parseTags(tags), confidence: confidenceValue / 100 });
    } catch (err) {
      setError(formatApiError(err));
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog mem__dialog" role="dialog" aria-modal="true" aria-labelledby="memory-dialog-title">
        <header className="k-dialog__header">
          <span id="memory-dialog-title">{entry ? "Edit entry" : "Add entry"}</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body mem__form">
          <div className="k-field-grid">
            <label className="k-field">
              <span className="k-label">Kind</span>
              <select className="k-select" value={kind} onChange={(event) => setKind(event.target.value as MemoryKind)}>
                {MEMORY_KINDS.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label className="k-field">
              <span className="k-label">Confidence %</span>
              <input className="k-input" type="number" min={0} max={100} value={confidence} onChange={(event) => setConfidence(event.target.value)} />
            </label>
          </div>
          <label className="k-field">
            <span className="k-label">Title</span>
            <input className="k-input" maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
          </label>
          <label className="k-field">
            <span className="k-label">Body</span>
            <textarea className="k-textarea mem__textarea" maxLength={8000} value={body} onChange={(event) => setBody(event.target.value)} />
          </label>
          <label className="k-field">
            <span className="k-label">Tags</span>
            <input className="k-input" placeholder="comma separated" value={tags} onChange={(event) => setTags(event.target.value)} />
          </label>
          {error ? <div className="k-callout k-callout--danger">{error}</div> : null}
          <div className="k-actions">
            <span className="k-spacer" />
            <button type="button" className="k-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" onClick={() => void submit()} disabled={busy || !valid}>{busy ? "Saving…" : "Save"}</button>
          </div>
        </div>
      </section>
    </ModalBackdrop>
  );
}
