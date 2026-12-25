import { useCallback, useEffect, useState } from "react";
import type { TaskRun } from "@konductor/schema";
import { fetchTaskRun, fieldLabel, isRunLive, modeLabel, outputLabel, runStatusLabel, runStatusTone, stopTaskRun, triggerLabel } from "../../lib/persistentAgents.js";
import { timeAgo } from "../../lib/labels.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ErrorNotice } from "../ErrorNotice.js";
import { XIcon } from "../icons.js";
import "./Tasks.css";

/** "4 min", "1 h 12 min", "38 s". */
export function runDuration(run: Pick<TaskRun, "started_at" | "ended_at">, now: number = Date.now()): string {
  if (!run.started_at) return "";
  const ms = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function inputText(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value ?? "");
}

export function RunStatusTag({ run }: { run: Pick<TaskRun, "status"> }) {
  return <span className={`k-tag k-tag--${runStatusTone(run.status)}`}>{runStatusLabel(run.status)}</span>;
}

/** One task run's report: what went in, what came out, and how the checks went. */
export function RunReportDialog({ runId, titleOf, onClose, onOpenSession, onChanged }: {
  runId: string;
  /** Template title by id, when the caller knows the project's templates. */
  titleOf?: (templateId: string) => string;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
  onChanged?: () => void;
}) {
  const [run, setRun] = useState<TaskRun | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setRun((await fetchTaskRun(runId)).run);
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [runId]);

  useEffect(() => { void load(); }, [load]);
  const live = run ? isRunLive(run.status) : false;
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(timer);
  }, [live, load]);

  const stop = async () => {
    setBusy(true);
    try {
      setRun(await stopTaskRun(runId));
      onChanged?.();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const inputs = run ? Object.entries(run.inputs) : [];
  const outputs = run ? run.outputs.filter((output) => output.kind !== "chat_message" || output.text) : [];

  return (
    <ModalBackdrop onClose={onClose}>
      <section className="k-dialog tsk__dialog" role="dialog" aria-modal="true" aria-labelledby="run-report-title">
        <header className="k-dialog__header">
          <span id="run-report-title">{run ? `${titleOf?.(run.template_id) ?? run.template_id} · v${run.template_version}` : "Task run"}</span>
          {run ? <RunStatusTag run={run} /> : null}
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body tsk__report">
          <ErrorNotice error={error} onRetry={() => void load()} />
          {!run ? (error ? null : <p className="k-loading">Loading…</p>) : (
            <>
              <dl className="k-kv">
                <dt>Started</dt><dd>{triggerLabel(run.trigger.kind)}{run.trigger.label ? ` · ${run.trigger.label}` : ""} · {timeAgo(run.created_at)}</dd>
                <dt>Mode</dt><dd>{modeLabel(run.mode)}{run.mode === "shadow" ? " · nothing was sent" : ""}</dd>
                {runDuration(run) ? <><dt>Duration</dt><dd>{runDuration(run)}</dd></> : null}
                {run.attempts > 0 ? <><dt>Retries</dt><dd>{run.attempts}</dd></> : null}
                {run.cost_usd !== null ? <><dt>Cost</dt><dd>${run.cost_usd.toFixed(2)}</dd></> : null}
                {run.eval_case ? <><dt>Eval case</dt><dd>{run.eval_case}</dd></> : null}
              </dl>

              {run.status === "collecting_inputs" && run.missing_inputs.length ? (
                <div className="k-callout k-callout--warning">Waiting in chat for {run.missing_inputs.map(fieldLabel).join(", ")}.</div>
              ) : null}
              {run.error && run.status !== "succeeded" ? <div className="k-callout k-callout--danger">{run.error}</div> : null}

              {run.summary ? (
                <div className="tsk__block">
                  <h3 className="tsk__h">Summary</h3>
                  <p className="tsk__summary">{run.summary}</p>
                </div>
              ) : live ? <p className="k-section-empty">The report appears when the run finishes.</p> : null}

              {outputs.length ? (
                <div className="tsk__block">
                  <h3 className="tsk__h">Outputs</h3>
                  <ul className="tsk__list">
                    {outputs.map((output, index) => (
                      <li key={index}>
                        <span className="k-tag">{outputLabel(output.kind)}</span>{" "}
                        {output.url ? <a className="k-link" href={output.url} target="_blank" rel="noreferrer">{output.title ?? output.ref ?? output.url}</a> : <span>{output.title ?? output.ref ?? ""}</span>}
                        {output.text ? <p className="tsk__summary">{output.text}</p> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {run.checks.length ? (
                <div className="tsk__block">
                  <h3 className="tsk__h">Checks</h3>
                  <ul className="tsk__list">
                    {run.checks.map((check, index) => (
                      <li key={index} className="tsk__check">
                        <span className={check.ok ? "tsk__ok" : "tsk__fail"}>{check.ok ? "Passed" : "Failed"}</span>
                        <span>{check.name}</span>
                        {check.detail ? <span className="k-small tsk__detail">{check.detail}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {inputs.length ? (
                <div className="tsk__block">
                  <h3 className="tsk__h">Inputs</h3>
                  <dl className="k-kv">
                    {inputs.map(([name, value]) => <div key={name} className="tsk__kvrow"><dt>{fieldLabel(name)}</dt><dd>{inputText(value)}</dd></div>)}
                  </dl>
                </div>
              ) : null}

              <div className="k-actions">
                {run.session_id && onOpenSession ? <button type="button" className="k-btn" onClick={() => onOpenSession(run.session_id!)}>Open session</button> : null}
                <span className="k-spacer" />
                {live ? <button type="button" className="k-btn k-btn--danger" disabled={busy} onClick={() => void stop()}>{busy ? "Stopping…" : "Stop run"}</button> : null}
              </div>
            </>
          )}
        </div>
      </section>
    </ModalBackdrop>
  );
}
