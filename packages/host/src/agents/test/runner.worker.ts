/**
 * Runs in a child with its own KONDUCTOR_HOME (see runner.test.ts): a task run from
 * inputs through a failed check, a retry, and success, against a fake supervisor.
 */
import { expect } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendEvents, createSession, getTaskRun, upsertProject } from "@konductor/store";
import { TaskRunner, TASK_REPORT_NUDGE, type TaskRunEvent } from "../runner.js";

const repo = process.env["TEST_REPO"]!;
await mkdir(join(repo, "konductor", "tasks"), { recursive: true });
await writeFile(join(repo, "konductor", "tasks", "notes.yaml"), `
id: notes
version: 1.2.0
owner: mira
instructions: Write the notes.
inputs:
  build: { type: string, required: true }
  audience: { type: enum, options: [players, testers], required: true }
tools: [Read]
outputs: [doc_page, chat_message]
checks: [every line is player-facing]
max_check_retries: 1
`);
const now = new Date().toISOString();
await upsertProject({ id: "p1", name: "P", repo_path: repo, last_sync: null, status_path: "", telemetry_path: "", history_dir: "", initialized_at: now, active_run_count: 0 });

const sent: string[] = [];
const launches: Array<{ body: Record<string, unknown>; extras: Record<string, unknown> }> = [];
let sessionId = "";
const supervisor = {
  async launch(projectId: string, body: Record<string, unknown>, extras: Record<string, unknown>) {
    launches.push({ body, extras });
    const session = await createSession({ project_id: projectId, profile_id: "default", adapter_id: "claude_code", transport: "claude_agent_sdk", title: String(body["title"]), owner_user_id: null, visibility: "project" } as never);
    sessionId = session.id;
    return { session, run: {} as never };
  },
  async send(_id: string, text: string) { sent.push(text); return {} as never; },
  async stop() { return {} as never; },
  liveBySession() { return null; },
};
const runner = new TaskRunner(supervisor as never);
const events: TaskRunEvent[] = [];
runner.onEvent((event) => { events.push(event); });

const channel = { kind: "telegram" as const, bot_id: "tg_1", chat_id: "42", thread_id: "7" };
let run = await runner.start({ projectId: "p1", templateId: "notes", inputs: { build: "b12" }, trigger: { kind: "command", label: "Ada" }, channel });
expect(run.status).toBe("collecting_inputs");
expect(events.at(-1)).toMatchObject({ kind: "needs_input", field: "audience", options: ["players", "testers"] });
expect((await runner.provideInputs(run.id, { audience: "everyone" }, null)).errors[0]).toContain("players, testers");
run = (await runner.provideInputs(run.id, { audience: "players" }, null)).run;
expect(run.status).toBe("running");
expect(launches[0]!.extras["permissionMode"]).toBe("ask");
expect(String(launches[0]!.extras["brief"])).toContain("audience: players");
const rules = launches[0]!.extras["autoPermission"] as (request: { tool_name: string }) => string | null;
expect(rules({ tool_name: "Read" })).toBe("allow");
expect(rules({ tool_name: "Bash" })).toBe("deny");

const settle = () => Bun.sleep(150);
// No report: nudged once.
await appendEvents(sessionId, null, [{ type: "turn.completed", stop_reason: null }]);
await settle();
expect(sent).toEqual([TASK_REPORT_NUDGE]);
// A report missing evidence: handed back.
await appendEvents(sessionId, null, [
  { type: "tool.started", tool_call_id: "t1", name: "mcp__konductor__task_report", input: { summary: "Draft", outputs: [{ kind: "doc_page", ref: "docs/releases/b12.md", text: "# b12" }], checks: [] } },
  { type: "turn.completed", stop_reason: null },
]);
await settle();
expect((await getTaskRun(run.id))!.attempts).toBe(1);
expect(sent.at(-1)).toContain("every line is player-facing");
// Fixed: succeeds and writes the doc page.
await appendEvents(sessionId, null, [
  { type: "tool.started", tool_call_id: "t2", name: "mcp__konductor__task_report", input: { summary: "Notes for b12.", outputs: [{ kind: "doc_page", ref: "docs/releases/b12.md", text: "# b12\\n- Faster loading" }, { kind: "chat_message", text: "b12 is out" }], checks: [{ name: "Every line is player-facing", ok: true, evidence: "One line, about loading." }] } },
  { type: "turn.completed", stop_reason: null },
]);
await settle();
const done = (await getTaskRun(run.id))!;
expect(done.status).toBe("succeeded");
expect(done.outputs.map((output) => output.kind)).toEqual(["doc_page", "chat_message"]);
expect(await readFile(join(repo, "docs", "releases", "b12.md"), "utf-8")).toContain("Faster loading");
expect(events.at(-1)).toMatchObject({ kind: "finished" });

// Missing required inputs without a chat to ask in is an error.
await expect(runner.start({ projectId: "p1", templateId: "notes", inputs: {}, trigger: { kind: "manual" } })).rejects.toThrow("Missing inputs");

// Pinned: editing the file afterwards leaves the finished run on the version it ran.
await writeFile(join(repo, "konductor", "tasks", "notes.yaml"), "id: notes\nversion: 2.0.0\nowner: mira\n");
expect((await getTaskRun(run.id))!.template_version).toBe("1.2.0");
process.exit(0);
