import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAssetBucket, createAssetRequest, createDecision, createManagedAsset, createTodo, resolveDecision, writeStatus } from "@konductor/store";
import type { AgentProfile } from "@konductor/schema";
import { composePrompt, preamble, memoryBlock, repositoriesBlock, resolveDecisionContext, resolveFeatureContext, resolveTodoContext } from "./prompt.js";
import type { MemoryDigest, MemoryEntry } from "@konductor/schema";

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "konductor-prompt-"));
  await writeStatus(repo, {
    schema_version: "0.2.0",
    project: { id: "demo", name: "Demo" },
    agent: { kind: "claude_code", session_id: null },
    report: { reported_at: new Date().toISOString() },
    status: { state: "todo", summary: "seed", current_phase_id: null },
    phases: [],
    issues: { blockers: [], decisions_needed: [], external_dependencies: [], risks: [] },
    next_actions: [],
    features: [{ id: "core", title: "Core", items: [
      { id: "login", title: "Login", status: "todo", description: "SSO" },
      { id: "refresh", title: "Token refresh", status: "todo" },
    ] }],
  });
  await createDecision(repo, {
    id: "session",
    title: "Session storage",
    question: "Cookies or tokens?",
    context: "Mobile clients exist.",
    impact: "high",
    options: [
      { id: "cookies", title: "Cookies", creates_features: [] },
      { id: "tokens", title: "Bearer tokens", description: "Short-lived JWTs", consequences: "Needs refresh flow", creates_features: [] },
    ],
    feature_item_ids: ["login"],
    source: "dashboard",
    run_id: null,
  });
  await createDecision(repo, {
    id: "later",
    title: "Rate limiting",
    question: "Per user or per token?",
    impact: "low",
    options: [{ id: "user", title: "Per user", creates_features: [] }],
    feature_item_ids: ["login"],
    source: "agent",
    run_id: null,
  });
});
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

const profile: AgentProfile = {
  id: "p", title: "P", adapter: "claude-code", args: [], worktree: false,
  default_mcp: true, default_working_dir: "project_root", default_env: {},
} as AgentProfile;

test("a feature brief lists its related decisions with outcomes", async () => {
  await resolveDecision(repo, "session", { option_id: "tokens", rationale: "Mobile.", resolved_by: "dashboard", created_feature_item_ids: ["refresh"] });
  const context = await resolveFeatureContext(repo, "login");
  expect(context.feature_item_title).toBe("Login");
  expect(context.feature_block).toContain("### Login");
  expect(context.feature_block).toContain("Related decisions:");
  expect(context.feature_block).toContain("- [resolved] Session storage → Bearer tokens (Mobile.)");
  expect(context.feature_block).toContain("- [open] Rate limiting: Per user or per token?");
});

test("a decision hand-off block names the chosen option, rejected options, and features", async () => {
  await resolveDecision(repo, "session", { option_id: "tokens", rationale: "Mobile.", resolved_by: "dashboard", created_feature_item_ids: ["refresh"] });
  const block = await resolveDecisionContext(repo, "session");
  expect(block).toContain("## Decision Hand-off");
  expect(block).toContain("Chosen option: Bearer tokens — Short-lived JWTs");
  expect(block).toContain("Consequences: Needs refresh flow");
  expect(block).toContain("Rationale: Mobile.");
  expect(block).toContain("Rejected options: Cookies");
  expect(block).toContain("Linked features: Login (Core); Token refresh (Core)");
  expect(block).toContain("Features created by this decision: Token refresh (Core)");
  expect(await resolveDecisionContext(repo, "ghost")).toContain("was not found");
  expect(await resolveDecisionContext(repo, null)).toBe("");
});

test("the composed brief carries feature, decision, and run metadata", async () => {
  await resolveDecision(repo, "session", { option_id: "cookies", resolved_by: "dashboard" });
  const { text, feature_item_title } = await composePrompt(repo, "Do it", [], ["login"], [], "session", "run-1", "demo", profile, "Claude Code", "dashboard", true);
  expect(feature_item_title).toBe("Login");
  const order = ["You are working inside Konductor", "## Feature Context", "### Login", "## Decision Hand-off", "## Task", "Do it", "feature_item_ids: login", "decision_id: session"]
    .map((marker) => text.indexOf(marker));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

test("an orchestrator brief states its limits before the task; a single brief has none", async () => {
  const { text } = await composePrompt(repo, "Split it", [], [], [], null, "run-o", "demo", profile, "Claude Code", "dashboard", true, { max_subagents: 3, subagent_model: "claude-sonnet-5" });
  expect(text.indexOf("## Orchestration")).toBeLessThan(text.indexOf("## Task"));
  expect(text).toContain("at most 3 running at once");
  expect(text).toContain("`claude-sonnet-5`");
  expect(text).toContain("Subagents must not write to Konductor");
  expect(text).toContain("mode: orchestrator");
  expect(text).toContain("max_subagents: 3");

  const single = await composePrompt(repo, "Do it", [], [], [], null, "run-s", "demo", profile, "Claude Code", "dashboard", true);
  expect(single.text).not.toContain("## Orchestration");
  expect(single.text).toContain("mode: single");
});

test("a multi-feature brief includes each selected feature", async () => {
  const { text } = await composePrompt(repo, "Do both", [], ["login", "refresh"], [], null, "run-2", "demo", profile, "Claude Code", "dashboard", true);
  expect(text).toContain("### Login");
  expect(text).toContain("### Token refresh");
  expect(text).toContain("feature_item_ids: login, refresh");
});

test("to-dos lead the brief and features are framed as context", async () => {
  await createTodo(repo, { id: "review", title: "Review", status: "todo", related_feature_item_ids: ["login"], related_asset_ids: [], creates_feature: false, imminent: false });
  await createTodo(repo, { id: "refresh-flow", title: "Refresh flow", status: "needs_revision", related_feature_item_ids: ["refresh"], related_asset_ids: [], creates_feature: false, imminent: false, requires_manual_check: true });
  const { text } = await composePrompt(repo, "Ship it", [], ["login", "refresh"], ["review", "refresh-flow"], null, "run-3", "demo", profile, "Claude Code", "dashboard", true);
  const order = ["## Selected To-dos", "### Review", "### Refresh flow", "## Feature Context", "context for the selected to-dos, not a task list", "### Login", "## Task", "todo_ids: review, refresh-flow", "feature_item_ids: login, refresh"]
    .map((marker) => text.indexOf(marker));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(text).toContain("Close each finished to-do with update_todo: status done, or awaiting_check");
  // Only the flagged to-do carries the manual-check line.
  expect(text.split("Requires manual check").length - 1).toBe(1);
  expect(text.indexOf("Requires manual check")).toBeGreaterThan(text.indexOf("### Refresh flow"));
});

test("the brief opens with the short preamble and asks for no startup calls or progress reports", async () => {
  const { text } = await composePrompt(repo, "Do it", [], [], [], null, "run-p", "demo", profile, "Claude Code", "dashboard", true);
  expect(text.startsWith(preamble("Claude Code", true))).toBe(true);
  expect(text).toContain("Use Konductor tools only when you need something that is not here.");
  expect(text).toContain("record it (update_todo or write_status)");
  for (const removed of ["## Required Workflow", "get_run_context", "get_project_context", "get_current_status", "write_update"]) {
    expect(text).not.toContain(removed);
  }
  const offline = await composePrompt(repo, "Do it", [], [], [], null, "run-q", "demo", profile, "Claude Code", "dashboard", false);
  expect(offline.text).toContain("Konductor tools are not available in this session");
  expect(offline.text).not.toContain("update_todo");
});

test("applied packs are inlined without their MCP reminder; the rest are listed on demand", async () => {
  const design = { id: "design", title: "Design", description: "UI and visual design work", instructions: "Use the design tokens.", file_refs: [], mcp_reminder: "Call write_update often." };
  const review = { id: "review", title: "Review", instructions: "Be strict.", file_refs: [] };
  const { text } = await composePrompt(repo, "Do it", [review], [], [], null, "run-k", "demo", profile, "Claude Code", "dashboard", true, null, null, {}, null, [design, review]);
  expect(text).toContain("## Prompt Pack: Review");
  expect(text).toContain("Be strict.");
  expect(text).toContain("## Prompt Packs On Demand");
  expect(text).toContain("- design: UI and visual design work");
  expect(text).not.toContain("- review:");
  expect(text).not.toContain("Use the design tokens.");
  expect(text).not.toContain("Call write_update often.");
  const offline = await composePrompt(repo, "Do it", [], [], [], null, "run-l", "demo", profile, "Claude Code", "dashboard", false, null, null, {}, null, [design]);
  expect(offline.text).not.toContain("## Prompt Packs On Demand");
});

test("a to-do brief includes its related feature and managed asset content routes", async () => {
  await createTodo(repo, { id: "review", title: "Review", status: "todo", related_feature_item_ids: ["login"], related_asset_ids: ["logo"], creates_feature: false, imminent: false });
  const bucket = await createAssetBucket(repo, { title: "Brand" });
  await createManagedAsset(repo, { bucket_id: bucket.id, name: "Logo", upload: { file_name: "logo.txt", content_base64: "eA==" } }, { kind: "user" });
  const block = await resolveTodoContext(repo, "demo", ["review"]);
  expect(block).toContain("## Selected To-do");
  expect(block).toContain("### Review");
  expect(block).toContain("Login (Core)");
  expect(block).toContain("Logo [logo]");
  expect(await resolveTodoContext(repo, "demo", ["ghost"])).toContain("was not found");
  expect(await resolveTodoContext(repo, "demo", [])).toBe("");
});

test("an asset-request to-do brief tells the agent to upload a variation and close the to-do", async () => {
  const bucket = await createAssetBucket(repo, { title: "Brand" });
  const asset = await createManagedAsset(repo, { bucket_id: bucket.id, name: "Favicon" }, { kind: "user" });
  const request = await createAssetRequest(repo, { asset_id: asset.id, asset_name: asset.name, note: "32px, transparent" });
  const block = await resolveTodoContext(repo, "demo", [request.id]);
  expect(block).toContain("### Asset request: Favicon");
  expect(block).toContain("Kind: asset request");
  expect(block).toContain("add_asset_variation");
  expect(block).toContain("Description: 32px, transparent");
  expect(block).toContain(`Favicon [${asset.id}]`);
  expect(block).toContain("No variations uploaded yet.");
});

function memoryEntry(id: string, overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const now = new Date().toISOString();
  return {
    id, project_id: "demo", scope: "project", kind: "convention", title: `Title ${id}`, body: `Body ${id}`, tags: [],
    confidence: 0.7, pinned: true, status: "active", supersedes: [], expires_at: null,
    source: { session_id: null, run_id: null, author: "op" }, created_at: now, updated_at: now, ...overrides,
  } as MemoryEntry;
}

test("the memory block puts pinned entries before the digest and stays under the cap", () => {
  const digest = { id: "dig", project_id: "demo", version: 3, body: "### Facts\n- The API lives in packages/api.", entry_ids: ["covered"], session_id: null, created_at: new Date().toISOString() } as MemoryDigest;
  const block = memoryBlock(digest, [memoryEntry("pin"), memoryEntry("covered")], 6000);
  expect(block.startsWith("## Project Memory")).toBe(true);
  expect(block).toContain("memory_search");
  expect(block.indexOf("Title pin")).toBeLessThan(block.indexOf("### Digest (v3)"));
  // An entry the digest already covers is not repeated.
  expect(block).not.toContain("Title covered");
  expect(memoryBlock(digest, [memoryEntry("pin", { body: "x".repeat(10_000) })], 500).length).toBeLessThanOrEqual(500);
  expect(memoryBlock(null, [], 6000)).toBe("");
});

test("a brief carries the project memory block before the task", async () => {
  const { text } = await composePrompt(repo, "Do it", [], [], [], null, "run-m", "demo", profile, "Claude Code", "dashboard", true, null, "## Project Memory\n- remember this");
  expect(text).toContain("## Project Memory\n- remember this");
  expect(text.indexOf("## Project Memory")).toBeLessThan(text.indexOf("## Task"));
});

test("file references are deduplicated, capped per file, budgeted, and every omission is reported", async () => {
  const { writeFile: write } = await import("node:fs/promises");
  await write(join(repo, "small.md"), "small file\n");
  await write(join(repo, "big.md"), `${"line of text\n".repeat(4000)}`);
  await write(join(repo, "big2.md"), `${"more text\n".repeat(4000)}`);
  await write(join(repo, "late.md"), `${"x".repeat(3000)}\n`);
  const pack = (id: string, refs: string[]) => ({ id, title: id, instructions: "Follow.", file_refs: refs, mcp_reminder: null });
  const { text, kickoff } = await composePrompt(
    repo, "Do it", [pack("a", ["small.md", "big.md", "missing.md", "../outside.md"]), pack("b", ["./small.md", "big2.md", "late.md"])],
    [], [], null, "run-b", "demo", profile, "Claude Code", "dashboard", true, null, null,
    { max_brief_tokens: 2150, max_file_ref_tokens: 1000 },
  );
  expect(text).toContain("## File Reference: small.md\nsmall file");
  expect(text).toContain("[… truncated by Konductor:");
  expect(text).not.toContain("line of text\n".repeat(1100));
  const reasons = Object.fromEntries(kickoff.omitted.map((item) => [item.ref, item.reason]));
  expect(reasons).toMatchObject({ "big.md": "truncated", "missing.md": "missing", "../outside.md": "outside_repo", "small.md": "duplicate", "late.md": "over_budget" });
  expect(text).toContain("## Files to read\nThese references did not fit the kickoff budget");
  expect(text).toContain("- late.md");
  expect(kickoff.budget_tokens).toBe(2150);
  expect(kickoff.estimated_tokens).toBeLessThanOrEqual(2250);
});

test("the profile's context budget applies when the launch gives none", async () => {
  const { kickoff } = await composePrompt(repo, "Do it", [], [], [], null, "run-c", "demo", { ...profile, context: { max_brief_tokens: 9000 } }, "Claude Code", "dashboard", true);
  expect(kickoff).toMatchObject({ budget_tokens: 9000, file_ref_budget_tokens: 8000, omitted: [] });
});

test("the brief lists every repository and marks the one the session works in", () => {
  expect(repositoriesBlock("/work/game", { default_branch: "main", repositories: [] }, null)).toBeNull();
  const block = repositoriesBlock("/work/game", {
    default_branch: "main",
    repositories: [{ id: "api", path: "../api", default_branch: "dev", description: "Game backend" }],
  }, "api")!;
  expect(block).toContain("## Repositories");
  expect(block).toContain("- primary, branch main, at /work/game");
  expect(block).toContain("- api (you are working here), branch dev, at /work/api: Game backend");
});
