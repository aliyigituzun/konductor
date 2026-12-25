import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { ApprovalRequest, Session } from "@konductor/schema";
import type { Decision, StatusSnapshot, UpdateEntry } from "../../lib/types.js";
import { NowPage } from "./NowPage.js";
import { FeaturesPanel } from "../FeaturesPanel.js";
import { TodosPanel } from "../TodosPanel.js";
import { PlanHeader } from "../PlanHeader.js";
import { approvalTitle, laneMarks, laneStatusLine, phaseSegments, scoreWindow, toolAction } from "./score.js";
import { currentPhaseTitle, severityLabel, stateLabel, syncTimeLabel } from "../../lib/labels.js";

// Server rendering skips layout effects; say so once instead of warning per component.
(React as unknown as { useLayoutEffect: typeof React.useEffect }).useLayoutEffect = React.useEffect;

const NOW = Date.parse("2026-12-09T14:30:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const snap: StatusSnapshot = {
  schema_version: "0.2.0",
  project: { id: "hollowmere", name: "Hollowmere" },
  agent: { kind: "claude_code", session_id: null },
  report: { reported_at: at(5) },
  status: { state: "in_progress", summary: "Combat loop is playable.", current_phase_id: "vertical_slice" },
  phases: [],
  feature_phases: [
    { id: "proto_type", title: "Prototype" },
    { id: "vertical_slice", title: "Vertical slice" },
    { id: "alpha_build", title: "Alpha" },
  ],
  features: [{
    id: "combat_core",
    title: "Combat",
    items: [
      { id: "parry_window", title: "Parry window", status: "done", phase_ids: ["proto_type"] },
      { id: "stamina_drain", title: "Stamina drain", status: "needs_revision", phase_ids: ["vertical_slice"] },
      { id: "boss_arena", title: "Boss arena", status: "todo", phase_ids: ["vertical_slice"] },
    ],
  }],
  todos: [{
    id: "tune_stamina", title: "Tune stamina drain", status: "needs_revision", related_feature_item_ids: ["stamina_drain"],
    related_phase_ids: [], related_asset_ids: [], creates_feature: true, imminent: false, kind: "work", requested_asset_id: null, git: null, requires_manual_check: false,
  }],
  issues: {
    blockers: [{ id: "marsh_palette", summary: "Marsh palette not approved", severity: "high", owner: "Mira", created_at: at(60 * 30) }],
    decisions_needed: [],
    external_dependencies: [{ id: "audio_vendor", type: "vendor", summary: "Audio vendor contract", owner: "Ops", status: "open" }],
    risks: [],
  },
  next_actions: [],
};

const session = (overrides: Partial<Session>): Session => ({
  schema_version: "1.0.0", id: "ses_1", project_id: "hollowmere", profile_id: "default_profile", adapter_id: "claude_code",
  title: "Tune stamina drain", transport: "claude_agent_sdk" as Session["transport"], environment_id: "env_1", harness_session_id: null,
  owner_user_id: "user_1", visibility: "project", waiting_approval: false, forked_from: null, status: "working", active_run_id: null,
  provider: null, model: null, reported_model: null, feature_item_ids: [], todo_ids: [], repository_id: null, decision_id: null, branch: "kd/12-stamina-drain", last_seq: 0,
  usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null }, context: null,
  created_at: at(90), updated_at: at(1), last_activity_at: at(1),
  ...overrides,
});

const approval: ApprovalRequest = {
  schema_version: "1.0.0", id: "apr_1", project_id: "hollowmere", session_id: "ses_1", run_id: null, class: "git.push.branch", tier: "T2",
  origin: "request_action", delivery: "deferred", requested_by: { kind: "agent", user_id: null, token_id: null, on_behalf_of_user_id: "user_1", label: "Mira" },
  on_behalf_of_user_id: "user_1", summary: "push_branch kd/12-stamina-drain", payload: { branch: "kd/12-stamina-drain", commits: 3, checks: "success" },
  payload_hash: "x", provenance: [], status: "pending", grant_scope: null, resolved_by_user_id: null, resolved_by_label: null, resolved_at: null,
  reason: null, self_approved: false, consumed_at: null, execution: null, supersedes: null, created_at: at(4), expires_at: at(-600),
};

const decision: Decision = {
  id: "boss_phases", title: "Boss phases", question: "Boss fight: one phase or two?", kind: "options", impact: "high", status: "open",
  options: [], feature_item_ids: ["stamina_drain"], source: "agent", created_at: at(120), updated_at: at(120), outcome: null,
} as Decision;

const updates: UpdateEntry[] = [
  { id: "u1", at: at(9), kind: "brief", subject: "feature", action: "success", message: "PR #41 merged, so Parry window is done", agent: "konductor" },
];

/**
 * Visible text, minus code, file names and branch names, which may legitimately
 * contain underscores.
 */
function visibleWords(html: string): string[] {
  const text = html
    .replace(/<code[\s\S]*?<\/code>/g, " ")
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ");
  return text.split(/\s+/).filter(Boolean).filter((word) => !/[./]/.test(word));
}

function rawValues(html: string): string[] {
  return visibleWords(html).filter((word) => /\b[a-z]+_[a-z_]+\b/.test(word));
}

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
}

const noop = async () => {};

describe("no raw enums, ids or placeholders on screen", () => {
  test("Now", () => {
    const html = render(
      <NowPage
        projectId="hollowmere"
        snap={snap}
        config={null}
        decisions={[decision]}
        updates={updates}
        sessions={[session({}), session({ id: "ses_2", title: "Export reed sprites", status: "done", adapter_id: "gemini_cli" })]}
        approvals={[approval]}
        environments={new Map([["env_1", "docker"]])}
        currentUser={{ id: "user_1", display_name: "Mira Holt" }}
        assetsEnabled={false}
        usageEnabled={false}
        onOpenSession={() => {}}
        onReviewApproval={() => {}}
        onStartAgent={() => {}}
        onChanged={noop}
        onApprovalsChanged={() => {}}
      />,
    );
    expect(rawValues(html)).toEqual([]);
    expect(html).not.toContain("—");
    expect(html).toContain("Vertical slice");
    expect(html).toContain("Push kd/12-stamina-drain");
    expect(html).toContain("Mira, Claude Code in Docker");
  });

  test("Plan: features and to-dos", () => {
    const header = (actions: React.ReactNode) => <PlanHeader view="features" onView={() => {}} actions={actions} />;
    const features = render(
      <FeaturesPanel
        projectId="hollowmere" snap={snap} config={null} runs={[]} decisions={[decision]} onDecisionsChanged={noop}
        onStartRun={async () => { throw new Error("unused"); }} onCreateFeature={async () => ({ category_id: "", feature_item_id: "" })}
        onCreateCategory={async () => ({ category_id: "" })} onSavePhases={noop} onReorderPhases={noop} onUpdateFeature={noop} onUpdateTodo={noop}
        renderHeader={header} onStartAgent={() => {}}
      />,
    );
    expect(rawValues(features)).toEqual([]);
    const todos = render(
      <TodosPanel
        projectId="hollowmere" snap={snap} config={null}
        onCreate={async () => ({ todo_id: "", feature_item_id: null })} onUpdate={noop}
        onStartRun={async () => { throw new Error("unused"); }}
        renderHeader={(controls) => <PlanHeader view="todos" onView={() => {}}>{controls}</PlanHeader>}
      />,
    );
    expect(rawValues(todos)).toEqual([]);
  });

  test("labels turn stored values into words", () => {
    expect(stateLabel("in_progress")).toBe("In progress");
    expect(stateLabel("todo")).toBe("Not started");
    expect(stateLabel("needs_revision")).toBe("Needs changes");
    expect(severityLabel("high")).toBe("High");
    expect(currentPhaseTitle(snap)).toBe("Vertical slice");
    expect(syncTimeLabel(null)).toBe("Not synced yet");
    expect(approvalTitle(approval)).toBe("Push kd/12-stamina-drain");
    expect(toolAction("Edit", ["src/arena_collision.gd"])).toBe("Editing arena_collision.gd");
  });
});

describe("the score", () => {
  test("phase bar reads phases in order with their progress", () => {
    const segments = phaseSegments(snap);
    expect(segments.map((segment) => [segment.title, segment.tone, segment.caption])).toEqual([
      ["Prototype", "done", "Done"],
      ["Vertical slice", "current", "0 of 2 features done"],
      ["Alpha", "later", "Not started"],
    ]);
  });

  test("window spans two hours, stretched to the oldest running session, capped at eight", () => {
    expect(scoreWindow([], NOW)).toEqual({ start: NOW - 2 * 3_600_000, end: NOW });
    expect(scoreWindow([session({ created_at: at(200) })], NOW).start).toBe(NOW - 200 * 60_000);
    expect(scoreWindow([session({ created_at: at(60 * 20) })], NOW).start).toBe(NOW - 8 * 3_600_000);
  });

  test("events become marks; an unanswered request shows as waiting", () => {
    const s = session({});
    const window = scoreWindow([s], NOW);
    const event = (seq: number, minutesAgo: number, payload: object) => ({ session_id: "ses_1", seq, run_id: "run_1", at: at(minutesAgo), actor: null, payload }) as never;
    const marks = laneMarks(s, [
      event(1, 80, { type: "run.started", kind: "launch", transport: "claude_agent_sdk", harness_session_id: null }),
      event(2, 60, { type: "tool.started", tool_call_id: "t1", name: "Edit", paths: ["arena.gd"] }),
      event(3, 50, { type: "git.commit", sha: "abc1234", message: "Tune drain", branch: "kd/12" }),
      event(4, 10, { type: "permission.requested", request_id: "r1", tool_name: null, summary: "Wants to push", options: [] }),
    ], window);
    expect(marks.ticks).toHaveLength(1);
    expect(marks.commits).toHaveLength(1);
    expect(marks.approvals).toHaveLength(1);
    expect(marks.segments[0]!.to).toBe(1);
    expect(laneStatusLine(s, marks)).toBe("Wants to push");
  });
});
