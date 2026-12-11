import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthPrincipal, Session } from "@konductor/schema";
import { canSeeSession, canSteerSession } from "../sessions-shared.js";

/**
 * Session, memory, and environment routes of the dashboard API. Reads come from
 * the store; nothing here reaches a host (mutations that drive harnesses are
 * covered by the host's supervisor tests).
 */

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-api-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function worker(code: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(new URL("../../../store/src/index.ts", import.meta.url).href)};
    import { createApiRouter } from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    import { expect } from "bun:test";
    import { mkdir, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { existsSync } from "node:fs";

    const repo = ${JSON.stringify(dir)};
    const router = createApiRouter();

    // Nothing listens on port 1, so every proxied call fails fast.
    await store.writeHostState({
      schema_version: "0.3.0", host_id: "test", started_at: new Date().toISOString(), port: 1, pid: null,
    });

    const config = store.normalizeConfig({ project_id: "demo", project_name: "Demo" });
    await store.writeConfig(repo, config);
    await store.writeStatus(repo, {
      schema_version: "0.2.0",
      project: { id: "demo", name: "Demo" },
      agent: { kind: "claude_code", session_id: null },
      report: { reported_at: new Date().toISOString() },
      status: { state: "todo", summary: "seed", current_phase_id: null },
      phases: [],
      issues: { blockers: [], decisions_needed: [], external_dependencies: [], risks: [] },
      next_actions: [],
      feature_phases: [{ id: "mvp", title: "MVP" }],
      features: [{ id: "core", title: "Core", items: [] }],
    });
    await writeFile(join(repo, "README.md"), "# Demo");
    await writeFile(join(repo, "notes.txt"), "not a doc");
    const paths = store.repoLocal(repo);
    await store.upsertProject({
      id: "demo", name: "Demo", repo_path: repo, last_sync: null,
      status_path: paths.currentStatus, telemetry_path: paths.latestTelemetry,
      history_dir: paths.historyDir, initialized_at: new Date().toISOString(),
    });

    // A one-cookie jar, so a scenario that enables authentication can sign in.
    let cookie = "";
    const call = async (method, path, body) => {
      const headers = cookie ? { cookie } : {};
      const res = await router.handle(new Request("http://localhost" + path, {
        method,
        ...(body === undefined ? { headers } : { body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } }),
      }));
      if (!res) throw new Error("No route for " + method + " " + path);
      const setCookie = res.headers.getSetCookie();
      if (setCookie.length) cookie = setCookie[0].split(";")[0];
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, json, text, headers: res.headers };
    };

    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("session reads: list with filters, detail with runs and open permissions, events, blobs", async () => {
  await worker(`
    const a = await store.createSession({ project_id: "demo", profile_id: "p", adapter_id: "claude_code", title: "First", transport: "claude_agent_sdk", status: "working", active_run_id: "run-a" });
    await store.createSession({ project_id: "demo", profile_id: "p", adapter_id: "claude_code", title: "Second", transport: "claude_agent_sdk", status: "done", visibility: "private", owner_user_id: "u1" });
    await store.writeRunSummary(repo, {
      schema_version: "0.3.0", id: "run-a", project_id: "demo", repo_path: repo, profile_id: "p", profile_title: "P",
      adapter_id: "claude_code", slug: "a", feature_item_id: null, prompt_excerpt: "x", prompt_packs: [], source: "dashboard",
      command: "claude", env_summary: {}, status: "running", started_at: new Date().toISOString(), ended_at: null, exit_code: null,
      log_path: "a.log", repo_log_path: null, session_id: a.id, run_kind: "launch", transport: "claude_agent_sdk",
    });
    await store.appendEvents(a.id, "run-a", [
      { type: "message.user", text: "hi", author: "op" },
      { type: "permission.requested", request_id: "r1", tool_name: "Bash", summary: "ls", options: [] },
      { type: "permission.requested", request_id: "r2", tool_name: "Bash", summary: "pwd", options: [] },
      { type: "permission.resolved", request_id: "r1", decision: "allow", option_id: null, by: "op" },
      { type: "tool.completed", tool_call_id: "t1", name: "Bash", ok: true, output: "x".repeat(20000) },
    ]);

    const all = await call("GET", "/api/projects/demo/sessions");
    expect(all.status).toBe(200);
    expect(all.json.map((s) => s.title).sort()).toEqual(["First", "Second"]);
    expect((await call("GET", "/api/projects/demo/sessions?status=done")).json.map((s) => s.title)).toEqual(["Second"]);
    expect((await call("GET", "/api/projects/demo/sessions?visibility=private&owner=u1")).json.map((s) => s.title)).toEqual(["Second"]);
    expect((await call("GET", "/api/projects/nope/sessions")).status).toBe(404);

    const detail = await call("GET", "/api/sessions/" + a.id);
    expect(detail.json.session.id).toBe(a.id);
    expect(detail.json.runs.map((r) => [r.id, r.run_kind])).toEqual([["run-a", "launch"]]);
    expect(detail.json.capabilities.permission_prompts).toBe(true);
    expect(detail.json.pending_permissions.map((p) => p.request_id)).toEqual(["r2"]);
    expect(typeof detail.json.pending_permissions[0].seq).toBe("number");
    expect((await call("GET", "/api/sessions/ses_missing")).status).toBe(404);

    const events = await call("GET", "/api/sessions/" + a.id + "/events?after=1&types=permission.requested");
    expect(events.json.map((e) => e.payload.request_id)).toEqual(["r1", "r2"]);
    expect((await call("GET", "/api/sessions/" + a.id + "/events?limit=2")).json).toHaveLength(2);

    const tool = (await call("GET", "/api/sessions/" + a.id + "/events?types=tool.completed")).json[0].payload;
    expect(tool.blob_ref).toBeTruthy();
    const blob = await call("GET", "/api/sessions/" + a.id + "/blobs?ref=" + encodeURIComponent(tool.blob_ref));
    expect(blob.status).toBe(200);
    expect(blob.text).toHaveLength(20000);
    expect((await call("GET", "/api/sessions/" + a.id + "/blobs?ref=other/blob")).status).toBe(404);
  `);
});

test("session logs: each run returns its redacted host log", async () => {
  await worker(`
    const old = await store.createSession({ project_id: "demo", profile_id: "p", adapter_id: "claude_code", title: "Old", transport: "tmux", status: "done" });
    await store.writeRunSummary(repo, {
      schema_version: "0.3.0", id: "run-old", project_id: "demo", repo_path: repo, profile_id: "p", profile_title: "P",
      adapter_id: "claude_code", slug: "old", feature_item_id: null, prompt_excerpt: "x", prompt_packs: [], source: "dashboard",
      command: "claude", env_summary: {}, status: "succeeded", started_at: new Date().toISOString(), ended_at: new Date().toISOString(), exit_code: 0,
      log_path: "old.log", repo_log_path: null, session_id: old.id, run_kind: "launch", transport: "tmux",
    });
    await store.writeRunLog(repo, "run-old", "finished with API_TOKEN=hunter2");
    const logs = await call("GET", "/api/sessions/" + old.id + "/logs");
    expect(logs.status).toBe(200);
    expect(logs.json).toEqual([{ run_id: "run-old", log: "finished with API_TOKEN=[redacted]" }]);
    expect((await call("GET", "/api/sessions/ses_missing/logs")).status).toBe(404);
  `);
});

test("memory routes: create, list with status=all, search, pin, archive, digest", async () => {
  await worker(`
    const created = await call("POST", "/api/projects/demo/memory", { kind: "gotcha", title: "Port", body: "Dev server is on 5173." });
    expect(created.status).toBe(201);
    expect(created.json.source.author).toBeTruthy();
    expect((await call("POST", "/api/projects/demo/memory", { kind: "nope", title: "x", body: "y" })).json.code).toBe("MEMORY_INVALID");
    await call("POST", "/api/projects/demo/memory", { kind: "fact", title: "Stack", body: "Bun workspaces." });

    const pinned = await call("PATCH", "/api/projects/demo/memory/" + created.json.id, { pinned: true, body: "Dev server is on port 5173." });
    expect(pinned.json).toMatchObject({ pinned: true, body: "Dev server is on port 5173." });
    const list = await call("GET", "/api/projects/demo/memory");
    expect(list.json[0].id).toBe(created.json.id);
    expect((await call("GET", "/api/projects/demo/memory?kinds=fact")).json.map((e) => e.title)).toEqual(["Stack"]);
    expect((await call("GET", "/api/projects/demo/memory?q=5173")).json.map((e) => e.title)).toEqual(["Port"]);

    const stack = list.json.find((e) => e.title === "Stack");
    expect((await call("POST", "/api/projects/demo/memory/" + stack.id + "/archive")).json.status).toBe("archived");
    expect((await call("GET", "/api/projects/demo/memory")).json).toHaveLength(1);
    expect((await call("GET", "/api/projects/demo/memory?status=all")).json).toHaveLength(2);
    expect((await call("POST", "/api/projects/demo/memory/missing/archive")).status).toBe(404);
    expect((await call("GET", "/api/projects/demo/memory/digest")).json).toBeNull();
  `);
});

test("environment routes: list, providers, and host environment settings", async () => {
  await worker(`
    expect((await call("GET", "/api/projects/demo/environments")).json).toEqual([]);
    const providers = (await call("GET", "/api/environments/providers")).json;
    const byKind = Object.fromEntries(providers.map((p) => [p.kind, p]));
    expect(byKind.local.available).toBe(true);
    expect(byKind.e2b.available).toBe(false);
    expect(typeof byKind.e2b.reason).toBe("string");

    const saved = await call("PUT", "/api/config/host/local/environments", {
      settings: { default_kind: "worktree", e2b: { enabled: true, api_key_secret_ref: "host/forged" } },
      credentials: { e2b: "e2b-secret" },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.settings.environments.e2b).toMatchObject({ enabled: true, api_key_secret_ref: "host/e2b-api-key" });
    expect(saved.json.settings.instance).toBeTruthy();
    expect(await store.readSecret("host/e2b-api-key")).toBe("e2b-secret");
    const forged = await call("PUT", "/api/config/host/local/environments", { settings: { modal: { api_key: 1, token_secret_ref: "host/forged" } } });
    expect(forged.json.settings.environments.modal.token_secret_ref).toBeNull();
    expect((await call("PUT", "/api/config/project/demo/environments", { settings: {} })).json.code).toBe("ENVIRONMENTS_SCOPE_INVALID");
    expect((await call("GET", "/api/config/host/local")).json.settings.environments.default_kind).toBe("worktree");
  `);
});

test("private sessions are visible to their steerers once authentication is on", () => {
  const session = { visibility: "private", owner_user_id: "u1", project_id: "demo" } as Session;
  const principal = (id: string, role: "admin" | "member", permissions: string[] = []) => ({
    user: { id, role, status: "active", permission_sets: permissions.length ? [{ permissions, project_ids: ["demo"] }] : [] },
  } as unknown as AuthPrincipal);
  expect(canSeeSession(session, null, false)).toBe(true);
  expect(canSeeSession(session, null, true)).toBe(false);
  expect(canSeeSession(session, principal("u2", "member"), true)).toBe(false);
  expect(canSeeSession(session, principal("u1", "member"), true)).toBe(true);
  expect(canSeeSession(session, principal("u9", "admin"), true)).toBe(true);
  expect(canSeeSession({ ...session, visibility: "project" }, principal("u2", "member"), true)).toBe(true);
  // Steering (R4): requester, admins, and agents.remote.steer holders on the project.
  expect(canSteerSession({ ...session, visibility: "project" }, principal("u2", "member"), true)).toBe(false);
  expect(canSteerSession(session, principal("u2", "member", ["agents.remote.steer"]), true)).toBe(true);
  expect(canSeeSession(session, principal("u2", "member", ["agents.remote.steer"]), true)).toBe(true);
  expect(canSteerSession(session, principal("u1", "member"), true)).toBe(true);
  expect(canSteerSession(session, null, false)).toBe(true);
});
