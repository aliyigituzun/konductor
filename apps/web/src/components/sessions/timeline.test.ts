import { describe, expect, test } from "bun:test";
import type { Session, SessionEvent, SessionEventPayload } from "@konductor/schema";
import {
  canResume,
  exactSessionUsage,
  forkAncestry,
  forkLabel,
  formatTokenCount,
  isLiveSession,
  lastOwnSeq,
  mergeEvents,
  reduceTimeline,
  runDurationLabel,
  sessionDisplayTitle,
  sessionStatusLabel,
  sessionUsageLabel,
  sessionUsageDetail,
  formatUsd,
  cacheLikelyExpired,
  CACHE_TTL_MS,
  splitSessions,
  toolInputSummary,
  transportLabel,
  unresolvedPermissions,
} from "./timeline.js";

let clock = 0;
const ev = (seq: number, payload: SessionEventPayload, sessionId = "s1"): SessionEvent => ({
  session_id: sessionId,
  seq,
  run_id: "r1",
  at: new Date(Date.UTC(2026, 11, 1, 10, 0, clock++)).toISOString(),
  payload,
  actor: null,
});

const session = (id: string, patch: Partial<Session> = {}): Session => ({
  schema_version: "1.0.0",
  id,
  project_id: "p",
  profile_id: "claude",
  adapter_id: "claude_code",
  title: id,
  transport: "claude_agent_sdk",
  environment_id: null,
  harness_session_id: null,
  owner_user_id: null,
  waiting_approval: false,
  visibility: "project",
  forked_from: null,
  status: "idle",
  active_run_id: null,
  provider: null,
  model: null, reported_model: null,
  feature_item_ids: [],
  todo_ids: [],
  repository_id: null,
  decision_id: null,
  branch: null,
  last_seq: 0,
  usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null }, context: null,
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  last_activity_at: null,
  ...patch,
});

describe("reduceTimeline", () => {
  test("deltas stream into one assistant item that the final message replaces", () => {
    const items = reduceTimeline([
      ev(1, { type: "message.user", text: "hi", author: null }),
      ev(2, { type: "message.delta", message_id: "m", text: "Hel" }),
      ev(3, { type: "message.delta", message_id: "m", text: "lo" }),
    ], "s1");
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant"]);
    expect(items[1]).toMatchObject({ text: "Hello", streaming: true });

    const done = reduceTimeline([
      ev(2, { type: "message.delta", message_id: "m", text: "Hel" }),
      ev(4, { type: "message.assistant", message_id: "m", text: "Hello there" }),
      ev(5, { type: "message.delta", message_id: "m", text: " late" }),
    ], "s1");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ kind: "assistant", text: "Hello there", streaming: false, seq: 2 });
  });

  test("tool completion and permission resolution update the item they belong to", () => {
    const items = reduceTimeline([
      ev(1, { type: "tool.started", tool_call_id: "t", name: "Edit", input: { file_path: "a.ts" }, paths: ["a.ts"] }),
      ev(2, { type: "permission.requested", request_id: "q", tool_name: "Bash", summary: "rm -rf build", options: [] }),
      ev(3, { type: "tool.completed", tool_call_id: "t", name: "Edit", ok: false, output: "nope", blob_ref: "b1" }),
      ev(4, { type: "permission.requested", request_id: "q2", tool_name: null, summary: "fetch", options: [] }),
      ev(5, { type: "permission.resolved", request_id: "q", decision: "allow", option_id: null, by: "ali" }),
    ], "s1");
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: "tool", state: "error", output: "nope", blob_ref: "b1", paths: ["a.ts"] });
    expect(items[1]).toMatchObject({ kind: "permission", resolution: { decision: "allow", by: "ali" } });
    expect(unresolvedPermissions(items).map((item) => item.request_id)).toEqual(["q2"]);
  });

  test("usage sums into the next turn; trailing usage joins the last turn", () => {
    const usage = (input: number) => ({ type: "usage" as const, model: null, usage: { input_tokens: input, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null } });
    const items = reduceTimeline([
      ev(1, usage(10)),
      ev(2, usage(5)),
      ev(3, { type: "turn.completed", stop_reason: "end_turn" }),
      ev(4, usage(7)),
    ], "s1");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "turn", usage: { input_tokens: 22, output_tokens: 3 } });
  });

  test("a turn that waited past the cache lifetime and then rewrote its context is flagged", () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 2, 10, minutes)).toISOString();
    const usage = (read: number, write: number) => ({ type: "usage" as const, model: null, usage: { input_tokens: 4, output_tokens: 400, cache_read_tokens: read, cache_write_tokens: write, cost_usd: 0.5 } });
    const items = reduceTimeline([
      { ...ev(1, { type: "permission.requested", request_id: "q", tool_name: "Bash", summary: "git log", options: [] }), at: at(0) },
      { ...ev(2, { type: "permission.resolved", request_id: "q", decision: "allow", option_id: null, by: "ali" }), at: at(9) },
      { ...ev(3, usage(0, 72_725)), at: at(9) },
      { ...ev(4, { type: "turn.completed", stop_reason: "end_turn" }), at: at(9) },
      { ...ev(5, { type: "message.user", text: "next", author: "ali" }), at: at(10) },
      { ...ev(6, usage(146_015, 981)), at: at(10) },
      { ...ev(7, { type: "turn.completed", stop_reason: "end_turn" }), at: at(10) },
    ], "s1");
    const turns = items.filter((item) => item.kind === "turn");
    expect(turns.map((turn) => turn.kind === "turn" && turn.cache_expired)).toEqual([true, false]);
    const big = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 50_000, cost_usd: null };
    expect(cacheLikelyExpired(big, CACHE_TTL_MS - 1)).toBe(false);
    expect(cacheLikelyExpired({ ...big, cache_read_tokens: 60_000 }, CACHE_TTL_MS + 1)).toBe(false);
    expect(cacheLikelyExpired(big, CACHE_TTL_MS + 1)).toBe(true);
  });

  test("repeated statuses, raw records, and split terminal output are folded", () => {
    const items = reduceTimeline([
      ev(1, { type: "status.changed", status: "working", reason: null }),
      ev(2, { type: "status.changed", status: "working", reason: null }),
      ev(3, { type: "raw", transport: "acp", data: {} }),
      ev(4, { type: "terminal.output", text: "a" }),
      ev(5, { type: "terminal.output", text: "b" }),
      ev(6, { type: "thinking", text: "x" }),
      ev(7, { type: "thinking", text: "y" }),
    ], "s1");
    expect(items.map((item) => item.kind)).toEqual(["status", "terminal", "thinking"]);
    expect(items[1]).toMatchObject({ text: "ab" });
    expect(items[2]).toMatchObject({ text: "xy" });
  });

  test("parent events are marked inherited and keyed apart from the fork's own", () => {
    const items = reduceTimeline([
      ev(1, { type: "message.user", text: "parent", author: null }, "parent"),
      ev(1, { type: "session.forked", from: { session_id: "parent", seq: 1 } }, "child"),
      ev(2, { type: "message.user", text: "child", author: null }, "child"),
    ], "child");
    expect(items.map((item) => [item.key, item.inherited])).toEqual([["parent:1", true], ["child:1", false], ["child:2", false]]);
  });
});

describe("mergeEvents", () => {
  test("drops replays, keeps inherited events first and own events in seq order", () => {
    const parent = ev(3, { type: "message.user", text: "p", author: null }, "parent");
    const a = ev(1, { type: "message.user", text: "a", author: null }, "child");
    const b = ev(2, { type: "message.user", text: "b", author: null }, "child");
    const c = ev(3, { type: "message.user", text: "c", author: null }, "child");
    const merged = mergeEvents([parent, a], [c, b, a], "child");
    expect(merged.map((event) => `${event.session_id}:${event.seq}`)).toEqual(["parent:3", "child:1", "child:2", "child:3"]);
    expect(mergeEvents(merged, [a], "child")).toBe(merged);
    expect(lastOwnSeq(merged, "child")).toBe(3);
  });
});

describe("fork ancestry", () => {
  test("walks parents outwards and survives unknown parents and cycles", () => {
    const root = session("root", { title: "Root" });
    const mid = session("mid", { title: "Mid", forked_from: { session_id: "root", seq: 4 } });
    const leaf = session("leaf", { forked_from: { session_id: "mid", seq: 9 } });
    const known = new Map([root, mid, leaf].map((item) => [item.id, item]));
    const chain = forkAncestry(leaf, known);
    expect(chain).toEqual([{ session_id: "mid", title: "Mid", seq: 9 }, { session_id: "root", title: "Root", seq: 4 }]);
    expect(forkLabel(chain[0]!)).toBe("Forked from Mid at #9");

    expect(forkAncestry(session("x", { forked_from: { session_id: "missing-session-id", seq: 2 } }), new Map())).toEqual([
      { session_id: "missing-session-id", title: "missing-", seq: 2 },
    ]);
    const loopA = session("a", { forked_from: { session_id: "b", seq: 1 } });
    const loopB = session("b", { forked_from: { session_id: "a", seq: 1 } });
    expect(forkAncestry(loopA, new Map([["a", loopA], ["b", loopB]]))).toHaveLength(1);
  });
});

describe("labels and lifecycle", () => {
  test("status and transport labels are operator words", () => {
    expect(sessionStatusLabel("idle")).toBe("Waiting for input");
    expect(sessionStatusLabel("blocked")).toBe("Needs approval");
    expect(transportLabel("codex_app_server")).toBe("Codex app-server");
  });

  test("live, resumable, and the active/completed split", () => {
    expect(isLiveSession("blocked")).toBe(true);
    expect(isLiveSession("suspended")).toBe(false);
    expect(canResume("suspended")).toBe(true);
    expect(canResume("archived")).toBe(false);
    const { active, completed } = splitSessions([
      session("old", { status: "working", last_activity_at: "2026-12-01T09:00:00.000Z" }),
      session("new", { status: "idle", last_activity_at: "2026-12-01T11:00:00.000Z" }),
      session("gone", { status: "done" }),
    ]);
    expect(active.map((item) => item.id)).toEqual(["new", "old"]);
    expect(completed.map((item) => item.id)).toEqual(["gone"]);
  });

  test("usage labels lead with cost, split tokens when cost is unknown, and mark tmux numbers as estimates", () => {
    const usage = { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.5 };
    expect(sessionUsageLabel({ usage, transport: "claude_agent_sdk" })).toBe("~$0.50");
    const tokensOnly = { ...usage, cache_read_tokens: 600_000, cost_usd: null };
    expect(sessionUsageLabel({ usage: tokensOnly, transport: "claude_agent_sdk" })).toBe("1.5k uncached · 600k cached");
    expect(sessionUsageLabel({ usage: tokensOnly, transport: "tmux" })).toBe("~1.5k uncached · ~600k cached");
    // Cost-only transports (ACP) report no tokens but still show their cost.
    expect(sessionUsageLabel({ usage: { ...usage, input_tokens: 0, output_tokens: 0 }, transport: "acp" })).toBe("~$0.50");
    expect(sessionUsageLabel({ usage: { ...usage, input_tokens: 0, output_tokens: 0, cost_usd: null }, transport: "acp" })).toBe("");
    expect(sessionUsageDetail({ usage: { input_tokens: 1967, output_tokens: 3873, cache_read_tokens: 618_607, cache_write_tokens: 145_762, cost_usd: 1.367 }, transport: "claude_agent_sdk" }))
      .toBe("~$1.37 · 2.0k fresh · 619k cache read · 146k cache write · 3.9k out");
    expect(sessionUsageDetail({ usage: { ...usage, cost_usd: null }, transport: "claude_agent_sdk" }).startsWith("n/a · ")).toBe(true);
    expect(formatUsd(null)).toBe("n/a");
    expect(formatUsd(0.001)).toBe("~<$0.01");
    expect(formatTokenCount(2_500_000)).toBe("2.5M");
    const totals = exactSessionUsage([session("a", { usage }), session("b", { usage, transport: "tmux" })]);
    expect(totals.sessions).toBe(1);
    expect(totals.usage).toMatchObject({ input_tokens: 1200, cost_usd: 0.5 });
  });

  test("tool input summaries prefer paths, then well-known fields", () => {
    expect(toolInputSummary({ command: "ls -la\nmore" }, [])).toBe("ls -la");
    expect(toolInputSummary({ x: 1 }, ["a.ts", "b.ts"])).toBe("a.ts, b.ts");
    expect(toolInputSummary({ x: 1 }, [])).toBe('{"x":1}');
  });
});

describe("session rows", () => {
  test("only id-shaped titles give way to the task", () => {
    expect(sessionDisplayTitle({ title: "run-50847a82" }, "Test yourself\nmore")).toBe("Test yourself");
    expect(sessionDisplayTitle({ title: "run-50847a82" }, null)).toBe("run-50847a82");
    expect(sessionDisplayTitle({ title: "run-tests" }, "Run the tests")).toBe("run-tests");
  });

  test("run durations", () => {
    const start = "2026-01-01T00:00:00.000Z";
    expect(runDurationLabel(start, null)).toBe("");
    expect(runDurationLabel(start, "2026-01-01T00:00:04.000Z")).toBe("4s");
    expect(runDurationLabel(start, "2026-01-01T00:12:00.000Z")).toBe("12m");
    expect(runDurationLabel(start, "2026-01-01T03:20:00.000Z")).toBe("3h 20m");
    expect(runDurationLabel(start, "2025-12-31T00:00:00.000Z")).toBe("");
  });
});
