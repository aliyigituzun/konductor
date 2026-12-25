import { describe, expect, test } from "bun:test";
import { PersistentAgentSchema, TaskTemplateSchema, bareToolName, parseTaskTrigger, taskToolMatches, validateTaskInputs } from "./index.js";

const PLAYTEST = {
  id: "playtest-triage",
  version: "1.3.0",
  owner: "mira",
  inputs: {
    build: { type: "string", required: true },
    feedback: { type: "files", accept: ["csv", "txt", "md"] },
  },
  skills: ["playtest-triage", "game-design-glossary"],
  tools: ["konductor.todos.create", "konductor.features.read"],
  environment: "none",
  approvals: { "konductor.todos.create": "requester" },
  outputs: ["todo", "doc_page"],
  checks: ["every to-do links at least one feedback quote", "no duplicate of an open to-do", { command: "bun test", name: "tests" }],
  triggers: ["command:/triage", "upload:feedback", "schedule:0 9 * * 1"],
  budget: { usd: 2, minutes: 15 },
};

describe("task templates", () => {
  test("the brief's example parses", () => {
    const template = TaskTemplateSchema.parse(PLAYTEST);
    expect(template.checks[0]).toEqual({ kind: "criterion", name: PLAYTEST.checks[0] as string, criterion: PLAYTEST.checks[0] as string });
    expect(template.checks[2]).toEqual({ kind: "command", name: "tests", command: "bun test", timeout_seconds: 300 });
    expect(template.triggers.map((trigger) => trigger.kind)).toEqual(["command", "upload", "schedule"]);
    expect(template.mode).toBe("gated");
  });

  test("bad triggers and versions are refused", () => {
    expect(TaskTemplateSchema.safeParse({ ...PLAYTEST, triggers: ["sometimes"] }).success).toBe(false);
    expect(TaskTemplateSchema.safeParse({ ...PLAYTEST, version: "1.3" }).success).toBe(false);
    expect(parseTaskTrigger("schedule:0 9 * *")).toBeNull();
    expect(parseTaskTrigger("command:/Triage")).toBeNull();
  });

  test("inputs are coerced and missing ones reported", () => {
    const template = TaskTemplateSchema.parse(PLAYTEST);
    expect(validateTaskInputs(template, {})).toEqual({ values: {}, missing: ["build"], errors: [] });
    const result = validateTaskInputs(template, { build: 42, feedback: "notes.pdf" });
    expect(result.values).toEqual({ build: "42" });
    expect(result.errors[0]).toContain("csv, txt, md");
  });

  test("tool patterns match harness names and aliases", () => {
    expect(bareToolName("mcp__konductor__create_todo")).toBe("create_todo");
    expect(taskToolMatches("konductor.todos.create", "mcp__konductor__create_todo")).toBe(true);
    expect(taskToolMatches("mcp__konductor__*", "mcp__konductor__memory_write")).toBe(true);
    expect(taskToolMatches("Read", "Edit")).toBe(false);
  });
});

describe("persistent agents", () => {
  test("defaults", () => {
    const now = new Date().toISOString();
    const agent = PersistentAgentSchema.parse({ id: "mira-bot", project_id: "p1", name: "Mira", created_at: now, updated_at: now });
    expect(agent.status).toBe("draft");
    expect(agent.manners.group_mode).toBe("mention_only");
    expect(agent.people.talkers).toBe("linked_members");
    expect(PersistentAgentSchema.safeParse({ ...agent, id: "Mira Bot" }).success).toBe(false);
  });
});
