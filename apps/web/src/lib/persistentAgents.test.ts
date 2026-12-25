import { describe, expect, test } from "bun:test";
import { PersistentAgentSchema, TaskRunSchema, type TaskRun } from "@konductor/schema";
import {
  agentActions,
  agentIdFromName,
  agentRunStats,
  agentToForm,
  canDeleteAgent,
  formChanged,
  formProblems,
  formToPatch,
  nextScheduleId,
  parseList,
  parseUsd,
  runsSummary,
  taskInputValues,
} from "./persistentAgents.js";
import { linkSteps } from "../components/chat-agents/ChatLinkSection.js";
import { runDuration } from "../components/tasks/RunReportDialog.js";

const NOW = "2026-12-20T10:00:00.000Z";
const agent = (overrides: Record<string, unknown> = {}) => PersistentAgentSchema.parse({ id: "mira", project_id: "p1", name: "Mira", created_at: NOW, updated_at: NOW, ...overrides });
const run = (overrides: Partial<TaskRun>): TaskRun => TaskRunSchema.parse({
  id: "run_1", project_id: "p1", template_id: "triage", template_version: "1.0.0", template_hash: "h",
  trigger: { kind: "manual" }, mode: "gated", status: "succeeded", created_at: NOW, ...overrides,
});

describe("agentActions", () => {
  const actions = (status: string, published_version: number | null = null) => agentActions({ status: status as never, published_version }).map((item) => item.action);

  test("each status offers only the moves the host allows", () => {
    expect(actions("draft")).toEqual(["test", "publish", "suspend", "retire"]);
    expect(actions("testing")).toEqual(["publish", "pause", "suspend", "retire"]);
    expect(actions("published", 2)).toEqual(["publish", "test", "pause", "suspend", "retire"]);
    expect(actions("suspended", 2)).toEqual(["publish", "retire"]);
    expect(actions("retired", 2)).toEqual([]);
  });

  test("resume needs a published version", () => {
    expect(actions("paused", 3)).toContain("resume");
    expect(actions("paused", null)).not.toContain("resume");
  });

  test("only drafts and retired agents can be deleted", () => {
    expect(canDeleteAgent("draft")).toBe(true);
    expect(canDeleteAgent("retired")).toBe(true);
    expect(canDeleteAgent("published")).toBe(false);
  });
});

describe("the agent editor", () => {
  test("an untouched form is unchanged and saves the agent's own values", () => {
    const saved = agent({ budget: { per_day_usd: 5 }, access: { tools: ["Read", "konductor.todos.create"], approvals: { "konductor.todos.create": "requester" } } });
    const form = agentToForm(saved);
    expect(formChanged(saved, form)).toBe(false);
    const patch = formToPatch(saved, form);
    expect(patch.budget).toEqual({ per_run_usd: null, per_day_usd: 5, per_month_usd: null });
    expect(patch.access?.tools).toEqual(["Read", "konductor.todos.create"]);
    expect(patch.access?.approvals).toEqual({ "konductor.todos.create": "requester" });
    expect(patch.profile_id).toBeNull();
  });

  test("text fields become values on save", () => {
    const saved = agent();
    const form = { ...agentToForm(saved), tools: "Read\n Grep , Read\n\n", profile_id: "qa", budget: { per_run_usd: "$1.50", per_day_usd: "0", per_month_usd: "lots" } };
    const patch = formToPatch(saved, form);
    expect(patch.access?.tools).toEqual(["Read", "Grep"]);
    expect(patch.profile_id).toBe("qa");
    expect(patch.budget).toEqual({ per_run_usd: 1.5, per_day_usd: null, per_month_usd: null });
    expect(formChanged(saved, form)).toBe(true);
  });

  test("a schedule needs a task and five cron fields", () => {
    const form = agentToForm(agent());
    form.schedules = [{ id: "a", template_id: "", cron: "0 9 * *", time_zone: null, inputs: {}, chat: null, enabled: true }];
    expect(formProblems(form)).toEqual(["Choose a task for every schedule.", "The schedule \"0 9 * *\" needs five fields, like 0 9 * * 1."]);
    form.schedules[0] = { ...form.schedules[0]!, template_id: "triage", cron: " 0  9 * * 1 " };
    expect(formProblems(form)).toEqual([]);
    expect(formToPatch(agent(), form).schedules?.[0]?.cron).toBe("0 9 * * 1");
  });

  test("schedule ids stay unique", () => {
    expect(nextScheduleId("triage", [])).toBe("triage");
    expect(nextScheduleId("triage", ["triage", "triage-2"])).toBe("triage-3");
    expect(nextScheduleId("", [])).toBe("schedule");
  });
});

describe("words and inputs", () => {
  test("agent handles come from names", () => {
    expect(agentIdFromName("Mira the QA lead!")).toBe("mira-the-qa-lead");
    expect(agentIdFromName("  ")).toBe("");
  });

  test("lists and amounts", () => {
    expect(parseList("a, b\nb,,c")).toEqual(["a", "b", "c"]);
    expect(parseUsd("2.5")).toBe(2.5);
    expect(parseUsd("")).toBeNull();
  });

  test("run inputs keep their types and name what is missing", () => {
    const fields = {
      build: { type: "url" as const, required: true },
      count: { type: "number" as const, required: false },
      urgent: { type: "boolean" as const, required: false },
      files: { type: "files" as const, required: false },
      notes: { type: "text" as const, required: true, default: "none" },
    };
    expect(taskInputValues(fields, { build: "", count: "3", urgent: "false", files: "a.png, b.png" })).toEqual({
      values: { count: 3, urgent: false, files: ["a.png", "b.png"] },
      missing: ["build"],
    });
  });

  test("run summaries and stats per agent", () => {
    expect(runsSummary(null)).toBe("No runs yet");
    expect(runsSummary({ runs: 1, success_rate: null })).toBe("1 run");
    const stats = agentRunStats([
      run({ id: "1", agent_id: "mira", status: "succeeded" }),
      run({ id: "2", agent_id: "mira", status: "failed" }),
      run({ id: "3", agent_id: "mira", status: "running" }),
      run({ id: "4", agent_id: null, status: "failed" }),
    ]);
    expect(stats.get("mira")).toEqual({ runs: 3, success_rate: 0.5 });
    expect(runsSummary(stats.get("mira"))).toBe("3 runs · 50% succeeded");
    expect(stats.size).toBe(1);
  });

  test("run durations", () => {
    expect(runDuration({ started_at: NOW, ended_at: "2026-12-20T10:00:38.000Z" })).toBe("38 s");
    expect(runDuration({ started_at: NOW, ended_at: "2026-12-20T11:12:00.000Z" })).toBe("1 h 12 min");
    expect(runDuration({ started_at: null, ended_at: null })).toBe("");
  });
});

describe("chat account links", () => {
  test("Telegram offers the link and the code for chats that already exist", () => {
    expect(linkSteps({ bot_id: "tg_1", kind: "telegram", username: "mira_bot", url: "https://t.me/mira_bot?start=lnk_x", instructions: "" })).toEqual({
      open: "https://t.me/mira_bot?start=lnk_x",
      paste: "Already chatting with the bot? Paste the code into your chat with @mira_bot.",
    });
  });

  test("Slack has no link, only the code", () => {
    expect(linkSteps({ bot_id: "slack_t", kind: "slack", url: null, instructions: "" })).toEqual({ open: null, paste: "Send the code in a direct message to the Slack app." });
  });
});
