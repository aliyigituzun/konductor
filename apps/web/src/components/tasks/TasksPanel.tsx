import { useCallback, useEffect, useMemo, useState } from "react";
import type { PersistentAgent, TaskMode, TaskRun, TaskTemplate } from "@konductor/schema";
import {
  fieldLabel,
  installStarter,
  isRunLive,
  listAgents,
  listStarters,
  listTaskRuns,
  listTemplates,
  modeLabel,
  startTaskRun,
  taskInputValues,
  triggerLabel,
  type StarterTemplate,
  type TemplateEntry,
} from "../../lib/persistentAgents.js";
import { isMissingRoute } from "../../lib/sessions.js";
import { timeAgo } from "../../lib/labels.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ErrorNotice } from "../ErrorNotice.js";
import { ChevronRightIcon, XIcon } from "../icons.js";
import { RunReportDialog, RunStatusTag, runDuration } from "./RunReportDialog.js";
import "./Tasks.css";

interface TasksPanelProps {
  projectId: string;
  /** `?run=` deep link: the run whose report is open. */
  openRunId: string | null;
  onOpenRun: (runId: string | null) => void;
  onOpenSession: (sessionId: string) => void;
}

const TRIGGER_WORDS: Record<string, (raw: string) => string> = {
  manual: () => "By hand",
  command: (raw) => `/${raw.replace(/^command:\s*\/?/, "")} in chat`,
  schedule: () => "On a schedule",
  upload: () => "When a file is sent",
  event: (raw) => `On ${raw.replace(/^event:\s*/, "")}`,
};

function triggerWords(template: TaskTemplate): string {
  return template.triggers.map((trigger) => TRIGGER_WORDS[trigger.kind]?.(trigger.raw) ?? trigger.raw).join(" · ");
}

export function TasksPanel({ projectId, openRunId, onOpenRun, onOpenSession }: TasksPanelProps) {
  const [templates, setTemplates] = useState<TemplateEntry[] | null>(null);
  const [starters, setStarters] = useState<StarterTemplate[]>([]);
  const [runs, setRuns] = useState<TaskRun[] | null>(null);
  const [agents, setAgents] = useState<PersistentAgent[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [starting, setStarting] = useState<TaskTemplate | null>(null);
  const [installed, setInstalled] = useState<string | null>(null);

  const loadRuns = useCallback(async () => {
    setRuns(await listTaskRuns(projectId, { limit: 50 }));
  }, [projectId]);

  const load = useCallback(async () => {
    try {
      const [nextTemplates, nextStarters] = await Promise.all([listTemplates(projectId), listStarters().catch(() => [])]);
      setTemplates(nextTemplates);
      setStarters(nextStarters);
      await loadRuns();
      setAgents(await listAgents(projectId).catch(() => []));
      setUnavailable(false);
    } catch (err) {
      if (isMissingRoute(err)) setUnavailable(true);
      else setError(err);
      setTemplates((current) => current ?? []);
      setRuns((current) => current ?? []);
    }
  }, [projectId, loadRuns]);

  useEffect(() => { void load(); }, [load]);

  const anyLive = runs?.some((run) => isRunLive(run.status)) ?? false;
  useEffect(() => {
    if (!anyLive) return;
    const timer = window.setInterval(() => void loadRuns().catch(() => undefined), 8000);
    return () => window.clearInterval(timer);
  }, [anyLive, loadRuns]);

  const titles = useMemo(() => new Map((templates ?? []).flatMap((entry) => entry.template ? [[entry.template.id, entry.template.title ?? entry.template.id] as const] : [])), [templates]);
  const titleOf = (id: string) => titles.get(id) ?? id;
  const installedIds = new Set(titles.keys());
  const freshStarters = starters.filter((starter) => !installedIds.has(starter.id));

  const install = async (starter: StarterTemplate) => {
    setBusy(starter.id);
    setError(null);
    setInstalled(null);
    try {
      await installStarter(projectId, starter.id);
      setInstalled(starter.title);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  if (unavailable) return <p className="k-section-empty">Task templates are not available on this host.</p>;

  return (
    <div className="tsk">
      <ErrorNotice error={error} onDismiss={() => setError(null)} />
      {installed ? <div className="k-callout k-callout--success">{installed} added to the project.</div> : null}

      <section className="k-section">
        <div className="k-section__header">
          Templates<span className="k-section__count">{templates?.filter((entry) => entry.template).length ?? 0}</span>
        </div>
        <div className="k-section__body k-section__body--flush">
          {templates === null ? <p className="k-loading tsk__pad">Loading…</p> : templates.length === 0 ? (
            <p className="k-section-empty tsk__pad">No task templates yet. Add a starter below to begin.</p>
          ) : templates.map((entry) => entry.template ? (
            <article key={entry.template.id} className="tsk__row">
              <div className="tsk__main">
                <div className="tsk__headline">
                  <strong className="k-truncate">{entry.template.title ?? entry.template.id}</strong>
                  <span className="k-small">v{entry.template.version}</span>
                  <span className={`k-tag${entry.template.mode === "autonomous" ? " k-tag--warning" : ""}`}>{modeLabel(entry.template.mode)}</span>
                </div>
                {entry.template.description ? <p className="tsk__desc">{entry.template.description}</p> : null}
                <div className="tsk__meta">
                  <span>{triggerWords(entry.template)}</span>
                  {Object.keys(entry.template.inputs).length ? <span>Inputs: {Object.keys(entry.template.inputs).map(fieldLabel).join(", ")}</span> : null}
                  <span>Owner {entry.template.owner}</span>
                </div>
                {entry.problems.length ? (
                  <ul className="tsk__problems">
                    {entry.problems.map((problem, index) => <li key={index}>{problem}</li>)}
                  </ul>
                ) : null}
              </div>
              <div className="tsk__actions">
                <button type="button" className="k-btn k-btn--sm k-btn--primary" onClick={() => setStarting(entry.template)}>Start run</button>
              </div>
            </article>
          ) : (
            <article key={entry.path} className="tsk__row">
              <div className="tsk__main">
                <div className="tsk__headline"><strong className="k-truncate">{entry.path.split("/").pop()}</strong><span className="k-tag k-tag--danger">Can't be read</span></div>
                {entry.error ? <p className="tsk__desc tsk__fail">{entry.error}</p> : null}
              </div>
            </article>
          ))}
        </div>
      </section>

      {freshStarters.length ? (
        <details className="k-section" open={templates !== null && templates.length === 0}>
          <summary className="k-section__header k-section__summary">
            <ChevronRightIcon className="k-chevron" />
            Starters<span className="k-section__count">{freshStarters.length}</span>
          </summary>
          <div className="k-section__body k-section__body--flush">
            {freshStarters.map((starter) => (
              <article key={starter.id} className="tsk__row">
                <div className="tsk__main">
                  <strong>{starter.title}</strong>
                  {starter.description ? <p className="tsk__desc">{starter.description}</p> : null}
                </div>
                <div className="tsk__actions">
                  <button type="button" className="k-btn k-btn--sm" disabled={busy !== null} onClick={() => void install(starter)}>{busy === starter.id ? "Adding…" : "Add to project"}</button>
                </div>
              </article>
            ))}
          </div>
        </details>
      ) : null}

      <section className="k-section">
        <div className="k-section__header">
          Runs<span className="k-section__count">{runs?.length ?? 0}</span>
        </div>
        <div className="k-section__body k-section__body--flush">
          {runs === null ? <p className="k-loading tsk__pad">Loading…</p> : runs.length === 0 ? <p className="k-section-empty tsk__pad">No runs yet</p> : runs.map((run) => (
            <RunRow key={run.id} run={run} title={titleOf(run.template_id)} agentName={agents.find((agent) => agent.id === run.agent_id)?.name ?? null} onOpen={() => onOpenRun(run.id)} />
          ))}
        </div>
      </section>

      {starting ? (
        <StartRunDialog
          projectId={projectId}
          template={starting}
          agents={agents.filter((agent) => agent.tasks.includes(starting.id) && agent.status !== "retired")}
          onClose={() => setStarting(null)}
          onStarted={(run) => {
            setStarting(null);
            void loadRuns().catch(() => undefined);
            onOpenRun(run.id);
          }}
        />
      ) : null}
      {openRunId ? (
        <RunReportDialog
          key={openRunId}
          runId={openRunId}
          titleOf={titleOf}
          onClose={() => onOpenRun(null)}
          onOpenSession={onOpenSession}
          onChanged={() => void loadRuns().catch(() => undefined)}
        />
      ) : null}
    </div>
  );
}

export function RunRow({ run, title, agentName, onOpen }: { run: TaskRun; title: string; agentName?: string | null; onOpen: () => void }) {
  return (
    <button type="button" className="k-row tsk__runrow" onClick={onOpen}>
      <RunStatusTag run={run} />
      <span className="k-row__main">
        <span className="tsk__runtitle">{title}</span>
        <span className="tsk__runmeta">
          {[agentName, triggerLabel(run.trigger.kind), run.trigger.label, run.mode === "shadow" ? "Shadow" : null].filter(Boolean).join(" · ")}
        </span>
        {run.summary ? <span className="tsk__runsummary k-truncate">{run.summary}</span> : run.error && run.status !== "succeeded" ? <span className="tsk__runsummary tsk__fail k-truncate">{run.error}</span> : null}
      </span>
      <span className="k-row__meta">{[runDuration(run), timeAgo(run.created_at)].filter(Boolean).join(" · ")}</span>
    </button>
  );
}

/** Least trusted first; a run may be held back from its template's mode, never pushed past it. */
const MODES: Array<{ id: TaskMode; label: string }> = [
  { id: "shadow", label: "Shadow (nothing is sent)" },
  { id: "gated", label: "Gated (asks before writes)" },
  { id: "autonomous", label: "Autonomous" },
];

function StartRunDialog({ projectId, template, agents, onClose, onStarted }: {
  projectId: string;
  template: TaskTemplate;
  agents: PersistentAgent[];
  onClose: () => void;
  onStarted: (run: TaskRun) => void;
}) {
  const [form, setForm] = useState<Record<string, string>>(() => Object.fromEntries(
    Object.entries(template.inputs).map(([name, field]) => [name, field.default === undefined ? "" : Array.isArray(field.default) ? field.default.join(", ") : String(field.default)]),
  ));
  const [agentId, setAgentId] = useState("");
  const [mode, setMode] = useState<TaskMode>(template.mode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const { values, missing } = taskInputValues(template.inputs, form);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onStarted(await startTaskRun(projectId, { template_id: template.id, inputs: values, agent_id: agentId || null, mode }));
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const set = (name: string, value: string) => setForm((current) => ({ ...current, [name]: value }));

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog tsk__dialog" role="dialog" aria-modal="true" aria-labelledby="start-run-title">
        <header className="k-dialog__header">
          <span id="start-run-title">Start {template.title ?? template.id}</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body tsk__form">
          {Object.entries(template.inputs).map(([name, field]) => (
            <label key={name} className="k-field">
              <span className="k-label">{fieldLabel(name)}{field.required ? "" : " (optional)"}</span>
              {field.type === "enum" ? (
                <select className="k-select" value={form[name] ?? ""} onChange={(event) => set(name, event.target.value)}>
                  <option value="">Choose…</option>
                  {(field.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              ) : field.type === "boolean" ? (
                <select className="k-select" value={form[name] ?? ""} onChange={(event) => set(name, event.target.value)}>
                  <option value="">Choose…</option>
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </select>
              ) : field.type === "text" ? (
                <textarea className="k-textarea" value={form[name] ?? ""} onChange={(event) => set(name, event.target.value)} />
              ) : (
                <input
                  className="k-input"
                  type={field.type === "number" ? "number" : field.type === "url" ? "url" : "text"}
                  placeholder={field.type === "files" ? `File links, comma separated${field.accept?.length ? ` (${field.accept.join(", ")})` : ""}` : undefined}
                  value={form[name] ?? ""}
                  onChange={(event) => set(name, event.target.value)}
                />
              )}
              {field.description ? <span className="k-small">{field.description}</span> : null}
            </label>
          ))}
          <div className="k-field-grid">
            <label className="k-field">
              <span className="k-label">Run as</span>
              <select className="k-select" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
                <option value="">No agent</option>
                {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </label>
            <label className="k-field">
              <span className="k-label">Mode</span>
              <select className="k-select" value={mode} onChange={(event) => setMode(event.target.value as TaskMode)}>
                {MODES.slice(0, MODES.findIndex((item) => item.id === template.mode) + 1).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
          </div>
          <ErrorNotice error={error} />
          <div className="k-actions">
            {missing.length ? <span className="k-small">Fill in {missing.map(fieldLabel).join(", ")}</span> : null}
            <span className="k-spacer" />
            <button type="button" className="k-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy || missing.length > 0} onClick={() => void submit()}>{busy ? "Starting…" : "Start run"}</button>
          </div>
        </div>
      </section>
    </ModalBackdrop>
  );
}
