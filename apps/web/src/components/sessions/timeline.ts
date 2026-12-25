import type {
  EnvironmentKind,
  EnvironmentState,
  MemoryKind,
  RunKind,
  Session,
  SessionEvent,
  SessionForkPoint,
  SessionStatus,
  TokenUsage,
  TransportKind,
} from "@konductor/schema";

/**
 * Framework-free helpers for the session surfaces: event → timeline reduction,
 * labels, fork ancestry, and usage formatting. Kept out of the components so they
 * can be unit-tested without rendering.
 */

// ---- labels ----------------------------------------------------------------------

const STATUS_LABELS: Record<SessionStatus, string> = {
  starting: "Starting",
  working: "Working",
  idle: "Waiting for input",
  blocked: "Needs approval",
  suspended: "Suspended",
  done: "Done",
  failed: "Failed",
  archived: "Archived",
};

export function sessionStatusLabel(status: SessionStatus): string {
  return STATUS_LABELS[status] ?? status;
}

export function sessionStatusColor(status: SessionStatus): string {
  switch (status) {
    case "starting":
    case "working":
      return "var(--accent)";
    case "idle":
    case "done":
      return "var(--success)";
    case "blocked":
      return "var(--warning)";
    case "failed":
      return "var(--danger)";
    default:
      return "var(--text-tertiary)";
  }
}

const TRANSPORT_LABELS: Record<TransportKind, string> = {
  claude_agent_sdk: "Claude SDK",
  codex_app_server: "Codex app-server",
  acp: "ACP",
  managed_agents: "Managed Agents",
  tmux: "tmux",
  headless: "Headless",
};

export function transportLabel(kind: TransportKind): string {
  return TRANSPORT_LABELS[kind] ?? kind;
}

const ENVIRONMENT_LABELS: Record<EnvironmentKind, string> = {
  local: "Local",
  worktree: "Worktree",
  docker: "Docker",
  e2b: "E2B",
  daytona: "Daytona",
  modal: "Modal",
  managed: "Managed",
  fleet: "Fleet",
};

export const ENVIRONMENT_KINDS = Object.keys(ENVIRONMENT_LABELS) as EnvironmentKind[];

export function environmentLabel(kind: EnvironmentKind): string {
  return ENVIRONMENT_LABELS[kind] ?? kind;
}

export function environmentStateColor(state: EnvironmentState): string {
  switch (state) {
    case "ready": return "var(--success)";
    case "provisioning": return "var(--accent)";
    case "failed": return "var(--danger)";
    case "suspended": return "var(--warning)";
    default: return "var(--text-tertiary)";
  }
}

export const MEMORY_KINDS: MemoryKind[] = ["fact", "convention", "decision", "gotcha", "preference"];

const RUN_KIND_LABELS: Record<RunKind, string> = {
  launch: "Started",
  resume: "Resumed",
  fork: "Forked",
  takeover: "Taken over",
  handback: "Handed back",
};

export function runKindLabel(kind: RunKind): string {
  return RUN_KIND_LABELS[kind] ?? kind;
}

/** Structured transports report exact usage; tmux and headless numbers are estimates. */
export function isStructuredTransport(kind: TransportKind): boolean {
  return kind !== "tmux" && kind !== "headless";
}

// ---- lifecycle -------------------------------------------------------------------

const LIVE_STATUSES = new Set<SessionStatus>(["starting", "working", "idle", "blocked"]);

/** A transport is attached and the session can take messages, interrupts, and stops. */
export function isLiveSession(status: SessionStatus): boolean {
  return LIVE_STATUSES.has(status);
}

export function canResume(status: SessionStatus): boolean {
  return status === "suspended" || status === "done" || status === "failed";
}

/** Active fleet first by most recent activity; everything else is completed work. */
export function splitSessions(sessions: Session[]): { active: Session[]; completed: Session[] } {
  const byActivity = [...sessions].sort((a, b) => activityTime(b) - activityTime(a));
  return {
    active: byActivity.filter((session) => isLiveSession(session.status)),
    completed: byActivity.filter((session) => !isLiveSession(session.status)),
  };
}

/**
 * What a row is called. Runs launched without a name were titled after their id, which
 * says nothing, so their task stands in when it is known.
 */
export function sessionDisplayTitle(session: Pick<Session, "title">, task: string | null | undefined): string {
  const firstLine = task?.trim().split("\n")[0]?.trim();
  return firstLine && /^run-[0-9a-f]{8}$/.test(session.title) ? firstLine : session.title;
}

/** "45s", "12m", "3h 20m"; "" when the run has no usable end. */
export function runDurationLabel(startedAt: string, endedAt: string | null | undefined): string {
  if (!endedAt) return "";
  const seconds = Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function activityTime(session: Session): number {
  return Date.parse(session.last_activity_at ?? session.updated_at ?? session.created_at) || 0;
}

// ---- usage -----------------------------------------------------------------------

export function totalTokens(usage: Partial<TokenUsage> | null | undefined): number {
  if (!usage) return 0;
  return (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_tokens ?? 0) + (usage.cache_write_tokens ?? 0);
}

export function formatTokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** "Context 42k / 200k · 21%" from the session's last occupancy report, or "". */
export function contextLabel(context: Session["context"] | null | undefined): string {
  if (!context) return "";
  if (!context.window_tokens) return `Context ${formatTokenCount(context.used_tokens)}`;
  const share = Math.round((context.used_tokens / context.window_tokens) * 100);
  return `Context ${formatTokenCount(context.used_tokens)} / ${formatTokenCount(context.window_tokens)} · ${share}%`;
}

/**
 * Cost as the harness reported it. It is an estimate (Konductor applies no price
 * table of its own), so it carries "~"; "n/a" rather than $0 when unreported.
 */
export function formatUsd(cost: number | null | undefined, digits = 2): string {
  if (cost === null || cost === undefined) return "n/a";
  const fixed = cost.toFixed(digits);
  return Number(fixed) === 0 && cost > 0 ? `~<$${(10 ** -digits).toFixed(digits)}` : `~$${fixed}`;
}

/** The four token types, in the order the dashboard shows them. */
export function usageParts(usage: Partial<TokenUsage>): string[] {
  return [
    `${formatTokenCount(usage.input_tokens ?? 0)} fresh`,
    `${formatTokenCount(usage.cache_read_tokens ?? 0)} cache read`,
    `${formatTokenCount(usage.cache_write_tokens ?? 0)} cache write`,
    `${formatTokenCount(usage.output_tokens ?? 0)} out`,
  ];
}

/** Session header: cost first, then every token type, always visible. */
export function sessionUsageDetail(session: Pick<Session, "usage" | "transport">, estimated = !isStructuredTransport(session.transport)): string {
  const prefix = estimated ? "~" : "";
  return [formatUsd(session.usage.cost_usd), ...usageParts(session.usage).map((part) => `${prefix}${part}`)].join(" · ");
}

/**
 * Session list: the cost when known (also for cost-only transports with no token
 * counts); otherwise tokens split into uncached and cached, or "" when nothing was used.
 */
export function sessionUsageLabel(session: Pick<Session, "usage" | "transport">): string {
  if (session.usage.cost_usd !== null && session.usage.cost_usd !== undefined && session.usage.cost_usd > 0) return formatUsd(session.usage.cost_usd);
  const total = totalTokens(session.usage);
  if (total === 0) return "";
  const prefix = isStructuredTransport(session.transport) ? "" : "~";
  const cached = session.usage.cache_read_tokens ?? 0;
  return `${prefix}${formatTokenCount(total - cached)} uncached · ${prefix}${formatTokenCount(cached)} cached`;
}

/** A gap longer than the default prompt-cache lifetime. */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * A turn that waited past the cache lifetime (an approval, or idle before the
 * message) and then wrote more cache than it read most likely re-sent its whole
 * context. A hint, not a measurement: the cache lifetime may be longer.
 */
export function cacheLikelyExpired(usage: TokenUsage | null, longestWaitMs: number): boolean {
  if (!usage || longestWaitMs <= CACHE_TTL_MS) return false;
  return usage.cache_write_tokens > 0 && usage.cache_write_tokens > usage.cache_read_tokens;
}

export function addUsage(a: TokenUsage, b: Partial<TokenUsage>): TokenUsage {
  return {
    input_tokens: a.input_tokens + (b.input_tokens ?? 0),
    output_tokens: a.output_tokens + (b.output_tokens ?? 0),
    cache_read_tokens: a.cache_read_tokens + (b.cache_read_tokens ?? 0),
    cache_write_tokens: a.cache_write_tokens + (b.cache_write_tokens ?? 0),
    cost_usd: a.cost_usd === null && (b.cost_usd ?? null) === null ? null : (a.cost_usd ?? 0) + (b.cost_usd ?? 0),
  };
}

export const ZERO_USAGE: TokenUsage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null };

/** Exact totals across sessions with a structured transport; tmux sessions are left out. */
export function exactSessionUsage(sessions: Session[]): { usage: TokenUsage; sessions: number } {
  let usage = ZERO_USAGE;
  let count = 0;
  for (const session of sessions) {
    if (!isStructuredTransport(session.transport)) continue;
    usage = addUsage(usage, session.usage);
    count += 1;
  }
  return { usage, sessions: count };
}

// ---- fork ancestry ----------------------------------------------------------------

/** An event from the fork parent rather than the session itself. */
export function isInherited(event: Pick<SessionEvent, "session_id">, sessionId: string): boolean {
  return event.session_id !== sessionId;
}

export interface AncestryLink {
  session_id: string;
  title: string;
  seq: number;
}

/**
 * The chain of fork points from the nearest parent outwards. Parents that are not
 * in `known` still appear (titled by id) so the link is never lost; cycles stop.
 */
export function forkAncestry(
  session: Pick<Session, "id" | "forked_from">,
  known: Map<string, Pick<Session, "id" | "title" | "forked_from">>,
): AncestryLink[] {
  const chain: AncestryLink[] = [];
  const seen = new Set<string>([session.id]);
  let point: SessionForkPoint | null = session.forked_from;
  while (point && !seen.has(point.session_id)) {
    seen.add(point.session_id);
    const parent = known.get(point.session_id);
    chain.push({ session_id: point.session_id, title: parent?.title || shortId(point.session_id), seq: point.seq });
    point = parent?.forked_from ?? null;
  }
  return chain;
}

export function forkLabel(link: AncestryLink): string {
  return `Forked from ${link.title} at #${link.seq}`;
}

export function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) : id;
}

// ---- timeline reduction -------------------------------------------------------------

interface ItemBase {
  /** Stable React key: session id and seq of the event that opened the item. */
  key: string;
  seq: number;
  /** The session whose log holds the event; differs from the view's for inherited events. */
  session_id: string;
  at: string;
  inherited: boolean;
}

export type TimelineItem = ItemBase & (
  | { kind: "user"; text: string; author: string | null }
  | { kind: "assistant"; text: string; streaming: boolean }
  | { kind: "thinking"; text: string }
  | {
    kind: "tool";
    tool_call_id: string;
    name: string;
    input: unknown;
    paths: string[];
    state: "running" | "ok" | "error";
    output: string | null;
    blob_ref: string | null;
  }
  | {
    kind: "permission";
    request_id: string;
    tool_name: string | null;
    summary: string;
    input: unknown;
    options: Array<{ id: string; label: string }>;
    resolution: { decision: "allow" | "deny" | "cancelled"; option_id: string | null; by: string | null } | null;
  }
  | { kind: "turn"; stop_reason: string | null; usage: TokenUsage | null; cache_expired: boolean }
  | { kind: "status"; status: SessionStatus; reason: string | null }
  | { kind: "run"; phase: "started"; run_kind: RunKind; transport: TransportKind }
  | { kind: "run"; phase: "ended"; outcome: "succeeded" | "failed" | "stopped" | "handed_off"; error: string | null; exit_code: number | null }
  | { kind: "handoff"; from: TransportKind; to: TransportKind; by: string | null }
  | { kind: "forked"; from: SessionForkPoint }
  | { kind: "created"; title: string }
  | { kind: "terminal"; text: string }
  | { kind: "memory"; action: "search" | "read" | "write" | "forget"; entry_ids: string[]; query: string | null }
  | { kind: "environment"; environment_id: string; state: string }
  | { kind: "error"; message: string; fatal: boolean }
  /** Limits reached, compaction, and subagent changes. */
  | { kind: "notice"; tone: "warning" | "meta"; text: string }
  | { kind: "approval"; approval_id: string; phase: "requested" | "resolved" | "executed"; text: string; ok: boolean | null; by: string | null }
);

export type TimelineKind = TimelineItem["kind"];

/**
 * Fold an ordered event log into display items.
 *
 * - message deltas accumulate into one streaming assistant item, replaced in place
 *   by the final `message.assistant` with the same message id;
 * - `tool.completed` and `permission.resolved` update the item their id opened;
 * - usage events sum into the next `turn.completed`, and any left over at the end
 *   are attached to the last turn (or dropped when there is none yet);
 * - consecutive terminal output collapses into one block;
 * - `raw` records and status changes that only repeat the previous status are hidden.
 *
 * Events must be in log order (inherited parent events first, as the API returns them).
 */
export function reduceTimeline(events: SessionEvent[], sessionId: string): TimelineItem[] {
  const items: TimelineItem[] = [];
  const messages = new Map<string, number>();
  const tools = new Map<string, number>();
  const permissions = new Map<string, number>();
  let pendingUsage: TokenUsage | null = null;
  let lastStatus: SessionStatus | null = null;
  // Longest gap between consecutive events since the last turn ended.
  let lastAt: number | null = null;
  let longestWait = 0;

  for (const event of events) {
    const at = Date.parse(event.at);
    if (Number.isFinite(at)) {
      if (lastAt !== null && event.session_id === sessionId) longestWait = Math.max(longestWait, at - lastAt);
      lastAt = at;
    }
    const base: ItemBase = {
      key: `${event.session_id}:${event.seq}`,
      seq: event.seq,
      session_id: event.session_id,
      at: event.at,
      inherited: isInherited(event, sessionId),
    };
    const payload = event.payload;
    const messageKey = (id: string) => `${event.session_id}:${id}`;
    switch (payload.type) {
      case "session.created":
        items.push({ ...base, kind: "created", title: payload.title });
        break;
      case "session.forked":
        items.push({ ...base, kind: "forked", from: payload.from });
        break;
      case "run.started":
        items.push({ ...base, kind: "run", phase: "started", run_kind: payload.kind, transport: payload.transport });
        break;
      case "run.ended":
        items.push({ ...base, kind: "run", phase: "ended", outcome: payload.outcome, error: payload.error ?? null, exit_code: payload.exit_code ?? null });
        break;
      case "status.changed":
        if (payload.status !== lastStatus) {
          items.push({ ...base, kind: "status", status: payload.status, reason: payload.reason ?? null });
          lastStatus = payload.status;
        }
        break;
      case "message.user":
        items.push({ ...base, kind: "user", text: payload.text, author: payload.author ?? null });
        break;
      case "message.delta": {
        const index = messages.get(messageKey(payload.message_id));
        const existing = index === undefined ? undefined : items[index];
        if (existing?.kind === "assistant") {
          if (existing.streaming) items[index!] = { ...existing, text: existing.text + payload.text };
        } else {
          messages.set(messageKey(payload.message_id), items.length);
          items.push({ ...base, kind: "assistant", text: payload.text, streaming: true });
        }
        break;
      }
      case "message.assistant": {
        const index = messages.get(messageKey(payload.message_id));
        const existing = index === undefined ? undefined : items[index];
        if (existing?.kind === "assistant") {
          items[index!] = { ...existing, text: payload.text, streaming: false };
        } else {
          messages.set(messageKey(payload.message_id), items.length);
          items.push({ ...base, kind: "assistant", text: payload.text, streaming: false });
        }
        break;
      }
      case "thinking": {
        const previous = items[items.length - 1];
        // Thinking often arrives in several chunks; keep it one collapsible block.
        if (previous?.kind === "thinking" && previous.session_id === event.session_id) {
          items[items.length - 1] = { ...previous, text: `${previous.text}${payload.text}` };
        } else {
          items.push({ ...base, kind: "thinking", text: payload.text });
        }
        break;
      }
      case "tool.started":
        tools.set(messageKey(payload.tool_call_id), items.length);
        items.push({
          ...base,
          kind: "tool",
          tool_call_id: payload.tool_call_id,
          name: payload.name,
          input: payload.input,
          paths: payload.paths ?? [],
          state: "running",
          output: null,
          blob_ref: null,
        });
        break;
      case "tool.completed": {
        const index = tools.get(messageKey(payload.tool_call_id));
        const existing = index === undefined ? undefined : items[index];
        const result = { state: payload.ok ? "ok" as const : "error" as const, output: payload.output ?? null, blob_ref: payload.blob_ref ?? null };
        if (existing?.kind === "tool") {
          items[index!] = { ...existing, ...result };
        } else {
          items.push({ ...base, kind: "tool", tool_call_id: payload.tool_call_id, name: payload.name, input: undefined, paths: [], ...result });
        }
        break;
      }
      case "permission.requested":
        permissions.set(messageKey(payload.request_id), items.length);
        items.push({
          ...base,
          kind: "permission",
          request_id: payload.request_id,
          tool_name: payload.tool_name ?? null,
          summary: payload.summary,
          input: payload.input,
          options: payload.options ?? [],
          resolution: null,
        });
        break;
      case "permission.resolved": {
        const index = permissions.get(messageKey(payload.request_id));
        const existing = index === undefined ? undefined : items[index];
        if (existing?.kind === "permission") {
          items[index!] = { ...existing, resolution: { decision: payload.decision, option_id: payload.option_id ?? null, by: payload.by ?? null } };
        }
        break;
      }
      case "usage":
        pendingUsage = addUsage(pendingUsage ?? ZERO_USAGE, payload.usage);
        break;
      case "turn.completed":
        items.push({ ...base, kind: "turn", stop_reason: payload.stop_reason ?? null, usage: pendingUsage, cache_expired: cacheLikelyExpired(pendingUsage, longestWait) });
        pendingUsage = null;
        longestWait = 0;
        break;
      case "transport.handoff":
        items.push({ ...base, kind: "handoff", from: payload.from, to: payload.to, by: payload.by ?? null });
        break;
      case "terminal.output": {
        const previous = items[items.length - 1];
        if (previous?.kind === "terminal" && previous.session_id === event.session_id) {
          items[items.length - 1] = { ...previous, text: previous.text + payload.text };
        } else {
          items.push({ ...base, kind: "terminal", text: payload.text });
        }
        break;
      }
      case "memory.accessed":
        items.push({ ...base, kind: "memory", action: payload.action, entry_ids: payload.entry_ids ?? [], query: payload.query ?? null });
        break;
      case "environment.changed":
        items.push({ ...base, kind: "environment", environment_id: payload.environment_id, state: payload.state });
        break;
      case "error":
        items.push({ ...base, kind: "error", message: payload.message, fatal: payload.fatal ?? false });
        break;
      case "approval.requested":
        items.push({ ...base, kind: "approval", approval_id: payload.approval_id, phase: "requested", text: `${payload.tier} ${payload.class} · ${payload.summary}`, ok: null, by: event.actor?.label ?? null });
        break;
      case "approval.resolved":
        items.push({ ...base, kind: "approval", approval_id: payload.approval_id, phase: "resolved", text: `${payload.status}${payload.reason ? ` · ${payload.reason}` : ""}`, ok: payload.status === "approved", by: payload.by ?? null });
        break;
      case "approval.executed":
        items.push({ ...base, kind: "approval", approval_id: payload.approval_id, phase: "executed", text: payload.detail, ok: payload.ok, by: null });
        break;
      case "limit.reached":
        items.push({ ...base, kind: "notice", tone: "warning", text: payload.message });
        break;
      case "context.compacted": {
        const pre = payload.pre_tokens ?? null;
        const post = payload.post_tokens ?? null;
        const sizes = pre !== null ? ` · ${formatTokenCount(pre)}${post !== null ? ` to ${formatTokenCount(post)}` : ""} tok` : "";
        items.push({ ...base, kind: "notice", tone: "meta", text: `Context compacted${sizes}` });
        break;
      }
      case "subagent.changed":
        items.push({
          ...base, kind: "notice", tone: "meta",
          text: `Subagent ${payload.state}${payload.agent_type ? ` · ${payload.agent_type}` : ""} · ${payload.active} running`,
        });
        break;
      case "context.updated":
      case "raw":
        break;
    }
  }

  if (pendingUsage) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]!;
      if (item.kind === "turn") {
        items[index] = { ...item, usage: addUsage(item.usage ?? ZERO_USAGE, pendingUsage) };
        break;
      }
    }
  }
  return items;
}

/** Permission requests in the timeline that nobody has answered yet. */
export function unresolvedPermissions(items: TimelineItem[]): Array<Extract<TimelineItem, { kind: "permission" }>> {
  return items.filter((item): item is Extract<TimelineItem, { kind: "permission" }> =>
    item.kind === "permission" && item.resolution === null && !item.inherited);
}

/**
 * Merge newly received events into the log. Events are keyed by session and seq,
 * so replays after a reconnect are dropped; inherited parent events stay ahead of
 * the session's own log, which is kept in seq order.
 */
export function mergeEvents(current: SessionEvent[], incoming: SessionEvent[], sessionId: string): SessionEvent[] {
  if (incoming.length === 0) return current;
  const key = (event: SessionEvent) => `${event.session_id}:${event.seq}`;
  const seen = new Set(current.map(key));
  const fresh = incoming.filter((event) => !seen.has(key(event)));
  if (fresh.length === 0) return current;
  const all = [...current, ...fresh];
  const inherited = all.filter((event) => event.session_id !== sessionId);
  const own = all.filter((event) => event.session_id === sessionId).sort((a, b) => a.seq - b.seq);
  return [...inherited, ...own];
}

/** Highest seq among the session's own events; 0 when none are loaded. */
export function lastOwnSeq(events: SessionEvent[], sessionId: string): number {
  let max = 0;
  for (const event of events) if (event.session_id === sessionId && event.seq > max) max = event.seq;
  return max;
}

export function firstOwnSeq(events: SessionEvent[], sessionId: string): number | null {
  let min: number | null = null;
  for (const event of events) if (event.session_id === sessionId && (min === null || event.seq < min)) min = event.seq;
  return min;
}

/** Short one-line rendering of a tool input for the collapsed row. */
export function toolInputSummary(input: unknown, paths: string[]): string {
  if (paths.length > 0) return paths.join(", ");
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input.split("\n")[0]!.slice(0, 160);
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    for (const key of ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.split("\n")[0]!.slice(0, 160);
    }
  }
  try {
    return JSON.stringify(input).slice(0, 160);
  } catch {
    return "";
  }
}

export function formatJson(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
