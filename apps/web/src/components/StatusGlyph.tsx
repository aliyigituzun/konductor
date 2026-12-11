import React from "react";

export type StatusGlyphKind = "approval" | "decision" | "blocker" | "commit" | "working" | "done" | "failed" | "paused" | "archived";

const LABELS: Record<StatusGlyphKind, string> = {
  approval: "Needs approval",
  decision: "Open decision",
  blocker: "Blocked",
  commit: "Commit",
  working: "Working",
  done: "Done",
  failed: "Failed",
  paused: "Paused",
  archived: "Archived",
};

interface StatusGlyphProps {
  kind: StatusGlyphKind;
  size?: number;
  /** Set when the glyph stands alone; leave it out when a text label sits beside it. */
  label?: string | true;
  className?: string;
}

/**
 * Every state has a shape as well as a colour, so nothing depends on colour alone:
 * diamond = needs a person, ring = open decision, square = blocked, filled dot =
 * commit, blue dot = working, check = done, cross = failed, two bars = paused,
 * short dash = archived.
 */
export function StatusGlyph({ kind, size = 14, label, className }: StatusGlyphProps) {
  const a11y = label
    ? { role: "img", "aria-label": label === true ? LABELS[kind] : label }
    : { "aria-hidden": true as const };
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" className={`k-glyph-svg${className ? ` ${className}` : ""}`} {...a11y}>
      {kind === "approval" ? <rect x="2.5" y="2.5" width="9" height="9" transform="rotate(45 7 7)" fill="var(--amber)" /> : null}
      {kind === "decision" ? <circle cx="7" cy="7" r="5" fill="none" stroke="var(--ink)" strokeWidth="2" /> : null}
      {kind === "blocker" ? <rect x="2" y="2" width="10" height="10" rx="1.5" fill="var(--brick)" /> : null}
      {kind === "commit" ? <circle cx="7" cy="7" r="5" fill="var(--ink)" /> : null}
      {kind === "working" ? <circle cx="7" cy="7" r="5" fill="var(--baton)" /> : null}
      {kind === "failed" ? <path d="M3 3l8 8M11 3l-8 8" fill="none" stroke="var(--brick)" strokeWidth="2" strokeLinecap="round" /> : null}
      {kind === "paused" ? <path d="M4.5 3v8M9.5 3v8" fill="none" stroke="var(--graphite)" strokeWidth="2" strokeLinecap="round" /> : null}
      {kind === "archived" ? <path d="M3.5 7h7" fill="none" stroke="var(--tick)" strokeWidth="2" strokeLinecap="round" /> : null}
      {kind === "done" ? <path d="M2.5 7.5l3 3 6-7" fill="none" stroke="var(--moss)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /> : null}
    </svg>
  );
}
