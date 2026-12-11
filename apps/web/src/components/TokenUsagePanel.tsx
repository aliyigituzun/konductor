import React, { useState } from "react";
import type { Session } from "@konductor/schema";
import type { TelemetrySnapshot } from "../lib/types.js";
import { exactSessionUsage } from "./sessions/timeline.js";
import "./sessions/Sessions.css";
import { ChevronRightIcon } from "./icons.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { formatApiError } from "../lib/errors.js";

function signalColor(status: string): string {
  switch (status) {
    case "verified": return "var(--success)";
    case "best_effort": return "var(--warning)";
    default: return "var(--text-tertiary)";
  }
}

function formatN(n: number | null | undefined): string {
  return n == null ? "n/a" : n.toLocaleString();
}

function formatCost(n: number | null | undefined): string {
  return n == null ? "n/a" : `$${n.toFixed(4)}`;
}

interface TokenUsagePanelProps {
  telemetry: TelemetrySnapshot | null;
  onReset?: () => Promise<void>;
  /**
   * The project's sessions, or null on a host without them. Structured sessions
   * report exact usage; telemetry then only covers terminal (tmux) runs and is an
   * estimate.
   */
  sessions?: Session[] | null;
}

export function TokenUsagePanel({ telemetry, onReset, sessions = null }: TokenUsagePanelProps) {
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  async function resetUsage() {
    if (!onReset) return;
    if (!window.confirm("Reset token, request and cost counters for this project?")) return;
    setResetting(true);
    setResetError(null);
    try {
      await onReset();
    } catch (error) {
      setResetError(formatApiError(error));
    } finally {
      setResetting(false);
    }
  }

  const metrics = telemetry
    ? ([
        { label: "Input", value: formatN(telemetry.input_tokens), key: "input_tokens" },
        { label: "Output", value: formatN(telemetry.output_tokens), key: "output_tokens" },
        { label: "Cache read", value: formatN(telemetry.cache_read_tokens), key: "cache_read_tokens" },
        { label: "Cache write", value: formatN(telemetry.cache_write_tokens), key: "cache_write_tokens" },
        { label: "Requests", value: formatN(telemetry.request_count), key: "request_count" },
        { label: "Cost", value: formatCost(telemetry.cost_usd), key: "cost_usd" },
      ] as const).filter(({ key }) => (telemetry.signal_availability[key] ?? "unavailable") !== "unavailable")
    : [];

  const exact = sessions ? exactSessionUsage(sessions) : null;
  const exactMetrics = exact && exact.sessions > 0
    ? [
      { label: "Input", value: formatN(exact.usage.input_tokens) },
      { label: "Output", value: formatN(exact.usage.output_tokens) },
      { label: "Cache read", value: formatN(exact.usage.cache_read_tokens) },
      { label: "Cache write", value: formatN(exact.usage.cache_write_tokens) },
      { label: "Sessions", value: formatN(exact.sessions) },
      ...(exact.usage.cost_usd !== null ? [{ label: "Cost", value: formatCost(exact.usage.cost_usd) }] : []),
    ]
    : [];
  // With a session API, telemetry only sees terminal runs: whatever it reports is an estimate.
  const terminalOnly = sessions !== null;

  return (
    <details className="k-section" open>
      <summary className="k-section__header k-section__summary">
        <ChevronRightIcon className="k-chevron" />
        Model usage
        <span className="k-spacer" />
        {telemetry && onReset ? (
          <button type="button" className="k-btn k-btn--ghost k-btn--sm" disabled={resetting} onClick={(event) => { event.preventDefault(); void resetUsage(); }}>
            {resetting ? "Resetting…" : "Reset"}
          </button>
        ) : null}
      </summary>
      {exactMetrics.length > 0 ? (
        <>
          <div className="usage__group">Sessions</div>
          <div className="k-metrics">
            {exactMetrics.map(({ label, value }) => (
              <div key={label} className="k-metric">
                <span className="k-metric__label">{label}</span>
                <span className="k-metric__value">{value}</span>
                <span className="k-metric__sub" style={{ color: signalColor("verified") }}>exact</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
      {(!telemetry || metrics.length === 0) && exactMetrics.length > 0 ? null : !telemetry || metrics.length === 0 ? (
        <p className="k-empty" style={{ padding: 10 }}>No telemetry</p>
      ) : (
        <>
        {exactMetrics.length > 0 || terminalOnly ? <div className="usage__group">Terminal runs</div> : null}
        <div className="k-metrics">
          {metrics.map(({ label, value, key }) => {
            const signal = telemetry.signal_availability[key] ?? "unavailable";
            return (
              <div key={key} className="k-metric">
                <span className="k-metric__label">{label}</span>
                <span className="k-metric__value">{value}</span>
                <span className="k-metric__sub" style={{ color: signalColor(terminalOnly ? "best_effort" : signal) }}>{terminalOnly ? "estimated" : signal.replace("_", " ")}</span>
              </div>
            );
          })}
        </div>
        </>
      )}
      <ErrorNotice error={resetError} className="k-alert--inset" />
    </details>
  );
}
