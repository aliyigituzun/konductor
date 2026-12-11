/**
 * Webhook and sync scenarios in an isolated KONDUCTOR_HOME (the parent sets it).
 * argv[2] is a scratch directory. Prints one JSON line.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as store from "@konductor/store";
import { signWebhook } from "../app.js";
import { GitHubClient } from "../client.js";
import { resyncProject } from "../sync.js";
import { handleWebhook } from "../webhook.js";

const out: Record<string, unknown> = {};
const repo = join(process.argv[2]!, "repo");
await mkdir(repo, { recursive: true });
const config = store.normalizeConfig({ project_id: "p1", project_name: "p1", github: { repo: "acme/app", link_features: true } });
await store.writeConfig(repo, config);
const snapshot = {
  schema_version: "0.2.0" as const, project: { id: "p1", name: "p1" }, agent: { kind: "test", session_id: null },
  report: { reported_at: "2026-12-01T10:00:00.000Z" }, status: { state: "in_progress" as const, summary: "seed", current_phase_id: null },
  phases: [], issues: { blockers: [], decisions_needed: [], external_dependencies: [], risks: [] }, next_actions: [],
  features: [{ id: "auth", title: "Auth", items: [{ id: "sso", title: "SSO", status: "todo" as const }] }],
};
await store.writeStatus(repo, snapshot);
const paths = store.repoLocal(repo);
await store.upsertProject({
  id: "p1", name: "p1", repo_path: repo, last_sync: null, active_run_count: 0, status_path: paths.currentStatus,
  telemetry_path: paths.latestTelemetry, history_dir: paths.historyDir, initialized_at: new Date().toISOString(),
});
await store.writeGitHubApp({ app_id: 1, slug: "konductor-test", client_id: "Iv1", html_url: "https://github.com/apps/konductor-test", owner: "acme", created_at: new Date().toISOString(), private_key: "unused", client_secret: "cs", webhook_secret: "whsec" });
await store.setFeatureIssueLink(repo, "sso", { repo: "acme/app", number: 12, node_id: "I_12", url: "https://github.com/acme/app/issues/12", title: "SSO", state: "open", state_reason: null, synced_at: new Date().toISOString() });
await store.createTodo(repo, { title: "Login form", status: "todo", related_feature_item_ids: ["sso"], related_asset_ids: [], feature_item_id: "sso", creates_feature: false, imminent: false });
const todoId = (await store.listTodos(repo))[0]!.id;
await store.setTodoGit(repo, todoId, () => ({ git: { repo: "acme/app", branch: "kd/12-login-form", base: "main", linked_issue_number: 12, pr: null, checks: null, branch_exists: true, closes_issue: false, created_by_user_id: null, session_ids: [] } }));

let deliveries = 0;
const send = (event: string, payload: unknown, opts: { secret?: string; delivery?: string } = {}) => {
  const body = JSON.stringify({ repository: { full_name: "acme/app" }, ...(payload as object) });
  return handleWebhook({ body, event, delivery: opts.delivery ?? `d-${++deliveries}`, signature: signWebhook(opts.secret ?? "whsec", body) });
};
const issue = (extra: object) => ({ number: 12, node_id: "I_12", html_url: "https://github.com/acme/app/issues/12", title: "SSO", body: null, ...extra });
const feature = async () => (await store.readStatus(repo))!.features![0]!.items[0]!;
const todo = async () => (await store.readTodo(repo, todoId))!;

out["bad_signature"] = (await send("issues", { action: "closed", issue: issue({ state: "closed", state_reason: "completed" }) }, { secret: "wrong" })).status;
out["first"] = await send("issues", { action: "closed", issue: issue({ state: "closed", state_reason: "completed" }) }, { delivery: "fixed" });
out["replay"] = await send("issues", { action: "closed", issue: issue({ state: "closed", state_reason: "completed" }) }, { delivery: "fixed" });
out["deliveries"] = (await store.listGitHubDeliveries()).filter((entry) => entry.id === "fixed").length;

// A whole-snapshot writer (MCP write_status) without the link must not drop it.
await store.writeStatus(repo, snapshot);
out["after_rewrite"] = (await feature()).github_issue;
out["feature_status_after_close"] = (await feature()).status;

const status = (await store.readStatus(repo))!;
await store.writeStatus(repo, { ...status, features: [{ ...status.features![0]!, items: [{ ...status.features![0]!.items[0]!, status: "done" }] }] });
await send("issues", { action: "reopened", issue: issue({ state: "open", state_reason: "reopened" }) });
out["reopened"] = await feature();
await send("issues", { action: "edited", issue: issue({ state: "open", state_reason: "reopened", title: "Sign in with SSO" }) });
out["renamed"] = (await feature()).title;

const pull = (extra: object) => ({ number: 5, html_url: "https://github.com/acme/app/pull/5", state: "open", merged_at: null, draft: false, head: { ref: "kd/12-login-form", sha: "abc" }, base: { ref: "main" }, ...extra });
await send("pull_request", { action: "opened", pull_request: pull({}) });
out["pr_opened"] = await todo();
await send("check_suite", { action: "completed", check_suite: { head_branch: "kd/12-login-form", head_sha: "abc", conclusion: "failure" } });
out["ci_failing"] = await todo();
await send("check_suite", { action: "completed", check_suite: { head_branch: "kd/12-login-form", head_sha: "abd", conclusion: "success" } });
await send("pull_request", { action: "closed", pull_request: pull({ state: "closed", merged: true, merged_at: "2026-12-08T10:00:00Z" }) });
out["merged"] = await todo();

// Second to-do for push trailers and branch deletion.
await store.createTodo(repo, { title: "Docs", status: "todo", related_feature_item_ids: [], related_asset_ids: [], feature_item_id: null, creates_feature: false, imminent: false });
const docsId = (await store.listTodos(repo)).find((entry) => entry.title === "Docs")!.id;
await store.setTodoGit(repo, docsId, () => ({ git: { repo: "acme/app", branch: "kd/docs-x", base: "main", linked_issue_number: null, pr: null, checks: null, branch_exists: true, closes_issue: false, created_by_user_id: null, session_ids: [] } }));
await send("push", { ref: "refs/heads/kd/docs-x", commits: [{ message: `Docs\n\nKonductor-Session: sess-1\nKonductor-Todo: ${docsId}` }, { message: "unrelated" }] });
out["sessions"] = (await store.readTodo(repo, docsId))!.git!.session_ids;
await send("delete", { ref_type: "branch", ref: "kd/docs-x" });
out["branch_removed"] = await store.readTodo(repo, docsId);

// Resync with conditional requests.
let etagSent = false;
const fake = new GitHubClient("t", {
  fetch: async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (url.endsWith("/issues/12")) {
      if (headers["If-None-Match"] === '"v1"') { etagSent = true; return new Response(null, { status: 304, headers: { etag: '"v1"' } }); }
      return Response.json(issue({ state: "closed", state_reason: "completed", title: "Sign in with SSO" }), { headers: { etag: '"v1"' } });
    }
    if (url.includes("/pulls?")) return Response.json([]);
    if (url.includes("/git/ref/heads/")) return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json({ message: `unexpected ${url}` }, { status: 500 });
  },
});
out["resync"] = await resyncProject(repo, "acme/app", fake);
out["resync_again"] = await resyncProject(repo, "acme/app", fake);
out["resync_etag_sent"] = etagSent;
out["feed"] = (await store.readUpdates(repo)).map((entry) => entry.message);

console.log(JSON.stringify(out));
