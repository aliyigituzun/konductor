import type { StatusSnapshot } from "./types.js";

/**
 * The one place stored values become words. Enums, ids and placeholder dashes never
 * reach the screen: a missing value renders as nothing, and every state has a label
 * people would say out loud (DASHBOARD_REDESIGN_IMPLEMENTATION.md, section 2).
 */

const STATE_LABELS: Record<string, string> = {
  todo: "Not started",
  in_progress: "In progress",
  blocked: "Blocked",
  done: "Done",
  paused: "Paused",
  cancelled: "Cancelled",
  needs_revision: "Needs changes",
  awaiting_check: "Awaiting check",
};

/** Project, phase, feature and to-do states. */
export function stateLabel(state: string | null | undefined): string {
  if (!state) return "";
  return STATE_LABELS[state] ?? humanize(state);
}

const SEVERITY_LABELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };

/** Blocker severity and decision impact. */
export function severityLabel(severity: string | null | undefined): string {
  if (!severity) return "";
  return SEVERITY_LABELS[severity] ?? humanize(severity);
}

const SESSION_LABELS: Record<string, string> = {
  starting: "Starting",
  working: "Working",
  idle: "Waiting for input",
  blocked: "Waiting on you",
  suspended: "Paused",
  done: "Done",
  failed: "Stopped",
  archived: "Archived",
};

export function sessionStateLabel(status: string | null | undefined): string {
  if (!status) return "";
  return SESSION_LABELS[status] ?? humanize(status);
}

/** The current phase's title, never its id. Feature phases first, then legacy phases. */
export function currentPhaseTitle(snap: StatusSnapshot | null | undefined): string {
  const id = snap?.status.current_phase_id;
  if (!snap || !id) return "";
  return snap.feature_phases?.find((phase) => phase.id === id)?.title
    ?? snap.phases.find((phase) => phase.id === id)?.title
    ?? "";
}

/** A sync or report time; null means it has not happened. */
export function syncTimeLabel(iso: string | null | undefined): string {
  if (!iso) return "Not synced yet";
  return timeAgo(iso);
}

/** "just now", "4 minutes ago", "3 hours ago", "yesterday", "on 12 Mar". */
export function timeAgo(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const sec = Math.max(0, Math.floor((now - then) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"} ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? "" : "s"} ago`;
  const days = Math.round(hr / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return `on ${new Date(then).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
}

/** "in 4 minutes", "in 23 hours", for an expiry. */
export function timeUntil(iso: string, now: number = Date.now()): string {
  const minutes = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "in under a minute";
  if (minutes < 60) return `in ${plural(minutes, "minute")}`;
  return `in ${plural(Math.round(minutes / 60), "hour")}`;
}

/** "Monday" within the last week, otherwise "12 Mar". */
export function sinceLabel(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const then = new Date(iso);
  if (!Number.isFinite(then.getTime())) return "";
  const days = (now - then.getTime()) / 86_400_000;
  if (days < 1 && new Date(now).getDate() === then.getDate()) return "today";
  if (days < 7) return then.toLocaleDateString(undefined, { weekday: "long" });
  return then.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** "14:21" today, otherwise "12 Mar". */
export function clockLabel(iso: string, now: number = Date.now()): string {
  const then = new Date(iso);
  if (!Number.isFinite(then.getTime())) return "";
  const today = new Date(now);
  if (then.toDateString() === today.toDateString()) {
    return then.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return then.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** The first word of a display name, for "Mira, Claude Code in Docker". */
export function firstName(name: string | null | undefined): string {
  return name?.trim().split(/\s+/)[0] ?? "";
}

/** "1 to-do", "2 to-dos". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Joins words as people write them: "a", "a and b", "a, b and c". */
export function listWords(words: string[]): string {
  const items = words.filter(Boolean);
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Last resort for an unknown stored value: "needs_review" becomes "Needs review". */
export function humanize(value: string): string {
  const words = value.replace(/[_-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "";
}

const ADAPTER_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  gemini_cli: "Gemini CLI",
  aider: "Aider",
  opencode: "OpenCode",
  cursor_agent: "Cursor",
  amp: "Amp",
};

/** An agent adapter's product name: "claude_code" becomes "Claude Code". */
export function adapterLabel(adapterId: string | null | undefined): string {
  if (!adapterId) return "";
  return ADAPTER_LABELS[adapterId] ?? humanize(adapterId);
}

const EFFORT_LABELS: Record<string, string> = {
  minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
};

/** Reasoning effort levels. */
export function effortLabel(effort: string | null | undefined): string {
  if (!effort) return "";
  return EFFORT_LABELS[effort] ?? humanize(effort);
}

const ENFORCEMENT_LABELS: Record<string, string> = {
  native: "Held by harness",
  konductor: "Held by Konductor",
  advisory: "Advisory",
  none: "Not enforced",
};

/** Who holds a run limit (RunPolicy enforcement levels). */
export function enforcementLabel(level: string | null | undefined): string {
  if (!level) return "";
  return ENFORCEMENT_LABELS[level] ?? humanize(level);
}

const ACCURACY_LABELS: Record<string, string> = { reported: "Reported", estimated: "Estimated", unknown: "Not reported" };

/** How far reported usage can be trusted. */
export function accuracyLabel(accuracy: string | null | undefined): string {
  if (!accuracy) return "";
  return ACCURACY_LABELS[accuracy] ?? humanize(accuracy);
}

const CAPABILITY_LABELS: Record<string, string> = {
  model_selection: "Model",
  reasoning_effort: "Effort",
  usage_reporting: "Token usage",
  cost_reporting: "Cost",
  context_reporting: "Context window",
  native_budget: "Spend limit",
  native_turn_limit: "Turn limit",
  compaction_events: "Compaction",
  mcp: "Konductor MCP",
  permission_prompts: "Permission prompts",
  subagents: "Subagents",
  subagent_cap: "Subagent cap",
  subagent_usage: "Subagent spend",
};

export function capabilityLabel(key: string): string {
  return CAPABILITY_LABELS[key] ?? humanize(key);
}

const SUPPORT_LABELS: Record<string, string> = { supported: "Yes", unsupported: "No", unverified: "Unverified" };

export function supportLabel(support: string): string {
  return SUPPORT_LABELS[support] ?? humanize(support);
}

const PERMISSION_MODE_LABELS: Record<string, string> = { ask: "Ask", accept_edits: "Accept edits", bypass: "Allow everything" };

export function permissionModeLabel(mode: string | null | undefined): string {
  if (!mode) return "";
  return PERMISSION_MODE_LABELS[mode] ?? humanize(mode);
}
