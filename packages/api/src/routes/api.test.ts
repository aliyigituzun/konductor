import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end coverage of the dashboard route table.
 *
 * The routes read the machine-level registry, so each scenario runs in a child
 * process with its own KONDUCTOR_HOME. The worker seeds one registered project,
 * points the host state at a closed port (so proxied routes fall back rather than
 * reaching a real daemon), and then drives `createApiRouter()` with plain Requests.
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
    const call = async (method, path, body, extraHeaders = {}) => {
      const headers = { ...(cookie ? { cookie } : {}), ...extraHeaders };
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

test("registry and project detail routes expose the seeded project with reachability", async () => {
  await worker(`
    const registry = await call("GET", "/api/registry");
    expect(registry.status).toBe(200);
    expect(registry.json.projects).toHaveLength(1);
    expect(registry.json.projects[0]).toMatchObject({ id: "demo", reachable: true });

    const project = await call("GET", "/api/project/demo");
    expect(project.status).toBe(200);
    expect(project.json.entry.id).toBe("demo");
    expect(project.json.status.project.name).toBe("Demo");
    expect(project.json.config.project_id).toBe("demo");
    expect(project.json.runs).toEqual([]);
    expect(project.json.important_paths.repo_root).toBe(repo);

    const info = await call("GET", "/api/project/demo/info");
    expect(info.json.config_path).toBe(join(repo, "konductor.config.json"));

    const missing = await call("GET", "/api/project/nope");
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("PROJECT_NOT_FOUND");
  `);
});

test("a registered project whose repo vanished is reported as unreachable, not crashed", async () => {
  await worker(`
    await store.upsertProject({
      id: "gone", name: "Gone", repo_path: join(repo, "does-not-exist"), last_sync: null,
      status_path: "", telemetry_path: "", history_dir: "", initialized_at: new Date().toISOString(),
    });
    const registry = await call("GET", "/api/registry");
    expect(registry.json.projects.find((p) => p.id === "gone").reachable).toBe(false);
    const detail = await call("GET", "/api/project/gone");
    expect(detail.status).toBe(410);
    expect(detail.json.code).toBe("PROJECT_UNREACHABLE");
  `);
});

test("managed docs list nested pages and only write Markdown inside docs", async () => {
  await worker(`
    await mkdir(join(repo, "docs", "guides"), { recursive: true });
    await writeFile(join(repo, "docs", "index.md"), "# Docs");
    const setup = ["# Setup", "", "See [[Advanced]]."].join(String.fromCharCode(10));
    await writeFile(join(repo, "docs", "guides", "setup.md"), setup);
    const docs = await call("GET", "/api/project/demo/docs");
    expect(docs.json.files).toEqual(["docs/guides/setup.md", "docs/index.md"]);

    const advanced = ["# Advanced", "", "See [[Setup]] and [[Unknown world]]."].join(String.fromCharCode(10));
    const saved = await call("PUT", "/api/project/demo/docs", { path: "docs/guides/advanced.md", content: advanced });
    expect(saved.status).toBe(200);
    expect(saved.json).toEqual({ path: "docs/guides/advanced.md", content: advanced });
    expect(await Bun.file(join(repo, "docs", "guides", "advanced.md")).text()).toBe(advanced);

    const links = await call("GET", "/api/project/demo/docs/links?path=docs%2Fguides%2Fadvanced.md");
    expect(links.json.outgoing).toEqual([
      { target: "Setup", label: "Setup", path: "docs/guides/setup.md" },
      { target: "Unknown world", label: "Unknown world", path: null },
    ]);
    expect(links.json.backlinks).toEqual([{ path: "docs/guides/setup.md", title: "Setup" }]);

    expect((await call("PUT", "/api/project/demo/docs", { path: "README.md", content: "no" })).json.code).toBe("DOC_PATH_INVALID");
    expect((await call("PUT", "/api/project/demo/docs", { path: "docs/../../outside.md", content: "no" })).json.code).toBe("DOC_PATH_INVALID");
    expect((await call("PUT", "/api/project/demo/docs", { path: "docs/file.txt", content: "no" })).json.code).toBe("DOC_PATH_INVALID");
    expect((await call("PUT", "/api/project/demo/docs", { path: "docs/large.md", content: "x".repeat(1024 * 1024 + 1) })).json.code).toBe("DOC_TOO_LARGE");

    const doc = await call("GET", "/api/project/demo/doc?file=README.md");
    expect(doc.json.content).toBe("# Demo");

    expect((await call("GET", "/api/project/demo/doc")).json.code).toBe("MISSING_FILE");
    expect((await call("GET", "/api/project/demo/doc?file=notes.txt")).status).toBe(404);
    expect((await call("GET", "/api/project/demo/doc?file=../outside.md")).status).toBe(404);
    expect((await call("GET", "/api/project/demo/doc?file=" + encodeURIComponent("/etc/passwd.md"))).status).toBe(404);
  `);
});

test("agents workspace updates validate profiles, persist config, and issue internal tokens", async () => {
  await worker(`
    // normalizeConfig no longer seeds a profile; give the project the one konductor init would write.
    const seeded = await store.readConfig(repo);
    await store.writeConfig(repo, { ...seeded, agents: { ...seeded.agents, default_profile: "claude-default", profiles: [{
      id: "claude-default", title: "Claude Code", adapter: "claude_code", provider: "anthropic", args: [], worktree: false,
      default_mcp: true, default_working_dir: "project_root", default_env: {},
    }] } });

    const before = await call("GET", "/api/project/demo/agents");
    expect(before.status).toBe(200);
    expect(before.json.config.agents.profiles.map((p) => p.id)).toEqual(["claude-default"]);
    expect(before.json.active_runs).toEqual([]);

    const empty = await call("PUT", "/api/project/demo/agents/workspace", { agents: { default_profile: "x", profiles: [], prompt_packs: [], skill_profiles: [] } });
    expect(empty.status).toBe(400);
    expect(empty.json.code).toBe("PROFILES_REQUIRED");

    const profiles = [
      ...before.json.config.agents.profiles,
      { ...before.json.config.agents.profiles[0], id: "reviewer", title: "Reviewer" },
    ];
    const badDefault = await call("PUT", "/api/project/demo/agents/workspace", {
      agents: { ...before.json.config.agents, default_profile: "missing", profiles },
    });
    expect(badDefault.json.code).toBe("DEFAULT_PROFILE_INVALID");

    const saved = await call("PUT", "/api/project/demo/agents/workspace", {
      agents: { ...before.json.config.agents, default_profile: "reviewer", profiles },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.config.agents.default_profile).toBe("reviewer");
    expect((await store.readConfig(repo)).agents.default_profile).toBe("reviewer");
    expect(existsSync(join(repo, ".mcp.json"))).toBe(true);

    const tokens = await store.listAccessTokens("demo");
    expect(tokens.filter((t) => t.kind === "internal" && !t.revoked_at).map((t) => t.agent_profile_id).sort())
      .toEqual(["claude-default", "reviewer"]);

    // Dropping a profile revokes its identity.
    await call("PUT", "/api/project/demo/agents/workspace", {
      agents: { ...before.json.config.agents, default_profile: "reviewer", profiles: [profiles[1]] },
    });
    const after = await store.listAccessTokens("demo");
    expect(after.find((t) => t.agent_profile_id === "claude-default").revoked_at).not.toBeNull();
    expect(after.find((t) => t.agent_profile_id === "reviewer").revoked_at).toBeNull();
  `);
});

test("feature routes create categories, phases, and items with collision-safe ids", async () => {
  await worker(`
    expect((await call("POST", "/api/project/demo/features/categories", { title: "  " })).json.code).toBe("TITLE_REQUIRED");

    const category = await call("POST", "/api/project/demo/features/categories", { title: "Core" });
    expect(category.json.category_id).toBe("core-2");

    const phase = await call("POST", "/api/project/demo/features/phases", { title: "Phase Two!" });
    expect(phase.json.phase_id).toBe("phase-two");
    expect((await call("POST", "/api/project/demo/features/phases", { title: " phase two! " })).json.code).toBe("DUPLICATE_FEATURE_PHASE_TITLE");

    expect((await call("POST", "/api/project/demo/features", { title: "Login" })).json.code).toBe("CATEGORY_REQUIRED");
    const unknownPhase = await call("POST", "/api/project/demo/features", { title: "Login", category_id: "core", phase_ids: ["nope"] });
    expect(unknownPhase.json.code).toBe("FEATURE_PHASE_NOT_FOUND");
    expect((await call("POST", "/api/project/demo/features", { title: "Login", category_id: "core", phase_ids: "mvp" })).json.code).toBe("INVALID_FEATURE_PHASES");

    const login = await call("POST", "/api/project/demo/features", {
      title: "Login", category_id: "core", description: "  SSO  ", phase_ids: ["mvp", "mvp", " phase-two "],
    });
    expect(login.json).toEqual({ category_id: "core", feature_item_id: "login" });
    const dupe = await call("POST", "/api/project/demo/features", { title: "Login", category_id: "core-2" });
    expect(dupe.json.feature_item_id).toBe("login-2");

    let status = await store.readStatus(repo);
    const item = status.features[0].items[0];
    expect(item).toMatchObject({ id: "login", status: "todo", description: "SSO", phase_ids: ["mvp", "phase-two"] });
    expect(status.todos.find((todo) => todo.feature_item_id === "login")).toMatchObject({ title: "Login", status: "todo", related_feature_item_ids: ["login"] });
    await call("POST", "/api/project/demo/features", { title: "No to-do", category_id: "core", status: "needs_revision", create_todo: false });
    status = await store.readStatus(repo);
    expect(status.todos.some((todo) => todo.feature_item_id === "no-to-do")).toBe(false);
    expect(status.feature_phases.map((p) => p.id)).toEqual(["mvp", "phase-two"]);

    expect((await call("PUT", "/api/project/demo/features/phases", { phase_ids: ["mvp"] })).json.code).toBe("INVALID_FEATURE_PHASE_ORDER");
    const reordered = await call("PUT", "/api/project/demo/features/phases", { phase_ids: ["phase-two", "mvp"] });
    expect(reordered.json).toEqual({ phase_ids: ["phase-two", "mvp"] });
    status = await store.readStatus(repo);
    expect(status.feature_phases.map((p) => p.id)).toEqual(["phase-two", "mvp"]);

    const managed = await call("PUT", "/api/project/demo/features/phases", {
      phases: [{ id: "phase-two", title: "Build" }, { title: "Polish" }],
    });
    expect(managed.json.phases).toEqual([{ id: "phase-two", title: "Build" }, { id: "polish", title: "Polish" }]);
    status = await store.readStatus(repo);
    expect(status.features[0].items[0].phase_ids).toEqual(["phase-two"]);
    expect((await call("PUT", "/api/project/demo/features/phases", {
      phases: [{ id: "phase-two", title: "Build" }, { id: "polish", title: " build " }],
    })).json.code).toBe("DUPLICATE_FEATURE_PHASE_TITLE");

    const rephased = await call("PUT", "/api/project/demo/features/login/phases", { phase_ids: ["phase-two"] });
    expect(rephased.json).toEqual({ feature_item_id: "login", phase_ids: ["phase-two"] });
    expect((await call("PUT", "/api/project/demo/features/ghost/phases", { phase_ids: [] })).status).toBe(404);
    const updated = await call("PUT", "/api/project/demo/features/login", { phase_ids: ["polish"] });
    expect(updated.json).toEqual({ feature_item_id: "login", category_id: "core" });
    status = await store.readStatus(repo);
    expect(status.features[0].items[0].phase_ids).toEqual(["polish"]);

    const updates = await store.readUpdates(repo);
    expect(updates.map((u) => u.kind + ":" + u.subject + ":" + u.action + ":" + u.message)).toEqual([
      'milestone:feature:created:Added feature category "Core".',
      'milestone:feature:created:Added feature phase "Phase Two!".',
      'milestone:feature:created:Feature added "Login" to Core → To-do added "Login"',
      'milestone:feature:created:Feature added "Login" to Core → To-do added "Login"',
      'milestone:feature:created:Feature added "No to-do" to Core',
      "brief:feature:edited:Reordered feature phases.",
      'brief:feature:edited:Renamed feature phase "Phase Two!" to "Build".',
      'brief:feature:created:Added feature phase "Polish".',
      'brief:feature:deleted:Removed feature phase "MVP".',
      'brief:feature:edited:Moved feature "Login" to Build.',
      'brief:feature:edited:Feature "Login" updated',
    ]);
    expect(updates.find((u) => u.feature_item_id === "login").message).toContain('"Login"');

    const agentTodo = await call("POST", "/api/project/demo/todos", {
      title: "Review logs", status: "needs_revision", related_feature_item_ids: ["login"], related_phase_ids: ["phase-two"], creates_feature: false,
    });
    expect(agentTodo.json).toEqual({ todo_id: "review-logs", feature_item_id: null });
    const assetBucket = await store.createAssetBucket(repo, { title: "Brand" });
    const asset = await store.createManagedAsset(repo, {
      bucket_id: assetBucket.id, name: "Logo", upload: { file_name: "logo.txt", content_base64: "eA==" },
    }, { kind: "user" });
    const assetTodo = await call("POST", "/api/project/demo/todos", {
      title: "Place logo", related_asset_ids: [asset.id], creates_feature: false,
    });
    expect(assetTodo.json).toEqual({ todo_id: "place-logo", feature_item_id: null });
    const pairedTodo = await call("POST", "/api/project/demo/todos", {
      title: "Harden login", status: "blocked", category_id: "core", related_feature_item_ids: ["login"],
    });
    expect(pairedTodo.json.feature_item_id).toBeNull();
    status = await store.readStatus(repo);
    expect(status.todos.find((todo) => todo.id === "review-logs")).toMatchObject({ status: "needs_revision", related_feature_item_ids: ["login"], related_phase_ids: ["phase-two"], creates_feature: false });
    expect(status.todos.find((todo) => todo.id === "place-logo")).toMatchObject({ related_asset_ids: [asset.id] });
    expect(status.todos.find((todo) => todo.id === "harden-login")).toMatchObject({ status: "blocked", feature_item_id: null, creates_feature: false });
    expect(status.features[0].items.find((item) => item.id === "login")).toMatchObject({ status: "needs_revision" });

    await call("PUT", "/api/project/demo/todos/review-logs", { title: "Review server logs", description: "Check before release", status: "blocked", related_phase_ids: ["polish"] });
    status = await store.readStatus(repo);
    expect(status.todos.find((todo) => todo.id === "review-logs")).toMatchObject({ title: "Review server logs", description: "Check before release", related_phase_ids: ["polish"] });
    await call("PUT", "/api/project/demo/todos/review-logs", { imminent: true });
    await call("PUT", "/api/project/demo/todos/review-logs", { status: "done" });
    const todoUpdates = (await store.readUpdates(repo)).filter((u) => u.subject === "todo").map((u) => u.action + ":" + u.message);
    expect(todoUpdates).toEqual([
      'created:To-do added "Review logs"',
      'created:To-do added "Place logo"',
      'created:To-do added "Harden login"',
      'failure:To-do "Review logs" marked blocked',
      'edited:To-do "Review server logs" updated',
      'success:To-do "Review server logs" marked done',
    ]);
  `);
});

test("decision routes create, patch, resolve with feature creation, and report a failed hand-off", async () => {
  await worker(`
    await call("POST", "/api/project/demo/features", { title: "Login", category_id: "core" });

    expect((await call("POST", "/api/project/demo/decisions", { title: " " })).json.code).toBe("TITLE_REQUIRED");
    expect((await call("POST", "/api/project/demo/decisions", { title: "X", impact: "huge" })).json.code).toBe("INVALID_IMPACT");
    expect((await call("POST", "/api/project/demo/decisions", { title: "X", feature_item_ids: ["ghost"] })).json.code).toBe("FEATURE_NOT_FOUND");
    expect((await call("POST", "/api/project/demo/decisions", { title: "X", options: [{ title: "" }] })).json.code).toBe("INVALID_OPTIONS");
    expect((await call("POST", "/api/project/demo/decisions", {
      title: "X", options: [{ title: "A", creates_features: [{ title: "F", category_id: "nope" }] }],
    })).json.code).toBe("CATEGORY_REQUIRED");

    const created = await call("POST", "/api/project/demo/decisions", {
      title: "Session storage",
      question: "Cookies or tokens?",
      impact: "high",
      owner: "ali",
      feature_item_ids: ["login"],
      options: [
        { title: "Cookies", description: "HttpOnly session cookie" },
        { id: "tokens", title: "Bearer tokens", creates_features: [{ title: "Token refresh", category_id: "core", phase_ids: ["mvp"] }] },
      ],
    });
    expect(created.status).toBe(200);
    const decision = created.json.decision;
    expect(decision.id).toBe("session-storage");
    expect(decision.status).toBe("open");
    expect(decision.options.map((o) => o.id)).toEqual(["cookies", "tokens"]);
    expect((await call("GET", "/api/project/demo/decisions")).json.decisions.map((d) => d.id)).toEqual(["session-storage"]);
    expect((await call("GET", "/api/project/demo")).json.decisions.length).toBe(1);

    const patched = await call("PUT", "/api/project/demo/decisions/session-storage", { owner: "sam", context: "  why  " });
    expect(patched.json.decision).toMatchObject({ owner: "sam", context: "why" });
    expect((await call("PUT", "/api/project/demo/decisions/ghost", { owner: "x" })).status).toBe(404);

    expect((await call("POST", "/api/project/demo/decisions/session-storage/resolve", { option_id: "nope" })).json.code).toBe("OPTION_REQUIRED");
    expect((await call("POST", "/api/project/demo/decisions/session-storage/resolve", {
      option_id: "tokens", handoff: { prompt: " " },
    })).json.code).toBe("PROMPT_REQUIRED");

    // Nothing listens on the host port, so the hand-off fails after the decision resolves.
    const resolved = await call("POST", "/api/project/demo/decisions/session-storage/resolve", {
      option_id: "tokens",
      rationale: "Mobile clients.",
      create_features: [{ title: "Token refresh", category_id: "core", phase_ids: ["mvp"] }],
      handoff: { prompt: "Implement it", feature_item_id: "login" },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.run).toBeNull();
    expect(typeof resolved.json.handoff_error).toBe("string");
    expect(resolved.json.decision.status).toBe("resolved");
    expect(resolved.json.decision.outcome).toMatchObject({
      option_id: "tokens", rationale: "Mobile clients.", resolved_by: "dashboard",
      handoff_run_id: null, created_feature_item_ids: ["token-refresh"],
    });
    expect(resolved.json.decision.feature_item_ids).toEqual(["login", "token-refresh"]);

    const status = await store.readStatus(repo);
    expect(status.features[0].items.map((i) => i.id)).toEqual(["login", "token-refresh"]);
    expect(status.features[0].items[1].phase_ids).toEqual(["mvp"]);

    expect((await call("POST", "/api/project/demo/decisions/session-storage/resolve", { option_id: "cookies" })).status).toBe(409);

    const messages = (await store.readUpdates(repo)).map((u) => u.message);
    expect(messages.some((m) => m.includes('Recorded decision "Session storage"'))).toBe(true);
    expect(messages.some((m) => m.includes('from decision "Session storage"'))).toBe(true);
    expect(messages.some((m) => m.includes('Decided "Session storage": Bearer tokens.'))).toBe(true);
  `);
});

test("skill install rejects links that are not real npm or GitHub packages before touching npm", async () => {
  await worker(`
    const cases = [
      [{ source: "pip", url: "https://pypi.org/x" }, "INVALID_SKILL_LINK"],
      [{ source: "npm", url: "https://www.npmjs.com/package/--registry=evil" }, "INVALID_SKILL_LINK"],
      [{ source: "npm", url: "https://example.com/package/left-pad" }, "INVALID_SKILL_LINK"],
      [{ source: "github", url: "https://github.com/only-owner" }, "INVALID_SKILL_LINK"],
      [{ source: "github", url: "https://gitlab.com/a/b" }, "INVALID_SKILL_LINK"],
    ];
    for (const [body, code] of cases) {
      const res = await call("POST", "/api/project/demo/skills/install", body);
      expect(res.status).toBe(400);
      expect(res.json.code).toBe(code);
    }
  `);
});

test("asset routes manage settings, categories, items, variations, and serve managed content", async () => {
  await worker(`
    const initial = await call("GET", "/api/project/demo/assets");
    expect(initial.json.settings.enabled).toBe(false);
    expect(initial.json.library.assets).toEqual([]);

    const badSettings = await call("PUT", "/api/project/demo/assets/settings", { enabled: "yes" });
    expect(badSettings.json.code).toBe("ASSET_SETTINGS_INVALID");
    expect(badSettings.json.details[0]).toContain("enabled");
    const settings = await call("PUT", "/api/project/demo/assets/settings", { enabled: true, selected_profile_ids: ["claude-default"] });
    expect(settings.json.settings).toMatchObject({ enabled: true, selected_profile_ids: ["claude-default"], preset: "no_relation" });
    expect((await store.readConfig(repo)).assets.enabled).toBe(true);

    const bucket = await call("POST", "/api/project/demo/assets/buckets", { title: "Icons", instruction: "Use in the sidebar." });
    expect(bucket.status).toBe(201);
    const bucketId = bucket.json.id;
    expect((await call("POST", "/api/project/demo/assets/buckets", { title: "" })).json.code).toBe("ASSET_REQUEST_INVALID");

    expect((await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/settings", { prevent_agent_uploads: "no" })).status).toBe(400);
    const locked = await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/settings", { prevent_agent_uploads: true });
    expect(locked.json.prevent_agent_uploads).toBe(true);
    expect((await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/settings", { color: "teal" })).status).toBe(400);
    const colored = await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/settings", { color: "purple" });
    expect(colored.json).toMatchObject({ color: "purple", prevent_agent_uploads: true });
    const meta = await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/metadata", { description: "Sidebar icons", tags: ["ui"], expose_to_agents: true });
    expect(meta.json.metadata).toMatchObject({ description: "Sidebar icons", tags: ["ui"], expose_to_agents: true });

    expect((await call("POST", "/api/project/demo/assets/items", { name: "x" })).json.code).toBe("ASSET_FIELDS_REQUIRED");
    const content = Buffer.from("PNGDATA").toString("base64");
    const item = await call("POST", "/api/project/demo/assets/items", {
      bucket_id: bucketId, name: "Home", metadata: { description: "Home icon" },
      upload: { file_name: "home.png", media_type: "image/png", content_base64: content, used: true },
    });
    expect(item.status).toBe(201);
    expect(item.json.variations).toHaveLength(1);
    expect(item.json.variations[0].approval).toBe("approved");
    const assetId = item.json.id;
    const variationId = item.json.variations[0].id;

    const served = await call("GET", "/api/project/demo/assets/items/" + assetId + "/variations/" + variationId + "/content");
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("image/png");
    expect(served.text).toBe("PNGDATA");
    expect(served.headers.get("Accept-Ranges")).toBe("bytes");
    const contentPath = "/api/project/demo/assets/items/" + assetId + "/variations/" + variationId + "/content";
    const partial = await call("GET", contentPath, undefined, { Range: "bytes=2-4" });
    expect(partial.status).toBe(206);
    expect(partial.text).toBe("GDA");
    expect(partial.headers.get("Content-Range")).toBe("bytes 2-4/7");
    expect((await call("GET", contentPath, undefined, { Range: "bytes=-2" })).text).toBe("TA");
    expect((await call("GET", contentPath, undefined, { Range: "bytes=9-" })).status).toBe(416);
    expect((await call("GET", contentPath, undefined, { "If-None-Match": served.headers.get("ETag") })).status).toBe(304);
    expect((await call("GET", "/api/project/demo/assets/items/" + assetId + "/variations/nope/content")).status).toBe(404);

    const second = await call("POST", "/api/project/demo/assets/items/" + assetId + "/variations", {
      file_name: "home-dark.png", content_base64: Buffer.from("DARK").toString("base64"), variation_name: "Dark",
    });
    expect(second.status).toBe(201);
    expect(second.json.used).toBe(false);
    expect((await call("PUT", "/api/project/demo/assets/items/" + assetId + "/variations/" + second.json.id, { used: "yes" })).json.code).toBe("ASSET_USED_REQUIRED");
    const used = await call("PUT", "/api/project/demo/assets/items/" + assetId + "/variations/" + second.json.id, { used: true });
    expect(used.json.used).toBe(true);
    expect((await call("PUT", "/api/project/demo/assets/items/" + assetId + "/variations/" + second.json.id, { approval: "maybe" })).json.code).toBe("ASSET_APPROVAL_INVALID");
    const refused = await call("PUT", "/api/project/demo/assets/items/" + assetId + "/variations/" + second.json.id, { approval: "refused" });
    expect(refused.json.approval).toBe("refused");
    expect(refused.json.used).toBe(true);
    const approved = await call("PUT", "/api/project/demo/assets/items/" + assetId + "/variations/" + second.json.id, { approval: "approved", used: false });
    expect(approved.json).toMatchObject({ approval: "approved", used: false });

    const renamed = await call("PUT", "/api/project/demo/assets/items/" + assetId + "/metadata", { description: "Updated", expose_to_agents: true });
    expect(renamed.json.metadata.description).toBe("Updated");

    expect((await call("DELETE", "/api/project/demo/assets/items/" + assetId + "/variations/" + second.json.id)).json).toEqual({ deleted: second.json.id });
    let library = (await call("GET", "/api/project/demo/assets")).json.library;
    expect(library.assets[0].variations).toHaveLength(1);

    const child = await call("POST", "/api/project/demo/assets/buckets", { title: "Small", parent_id: bucketId });
    expect(child.status).toBe(201);
    expect(child.json.parent_id).toBe(bucketId);
    expect((await call("POST", "/api/project/demo/assets/buckets", { title: "Orphan", parent_id: "nope" })).status).toBe(400);
    expect((await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/parent", { parent_id: child.json.id })).status).toBe(400);
    expect((await call("PUT", "/api/project/demo/assets/buckets/" + bucketId + "/parent", { parent_id: 5 })).status).toBe(400);
    expect((await call("PUT", "/api/project/demo/assets/buckets/" + child.json.id + "/parent", { parent_id: null })).json.parent_id).toBe(null);
    expect((await call("PUT", "/api/project/demo/assets/buckets/" + child.json.id + "/parent", { parent_id: bucketId })).json.parent_id).toBe(bucketId);
    expect((await call("PUT", "/api/project/demo/assets/items/" + assetId + "/bucket", { bucket_id: "" })).status).toBe(400);
    expect((await call("PUT", "/api/project/demo/assets/items/" + assetId + "/bucket", { bucket_id: child.json.id })).json.bucket_id).toBe(child.json.id);

    const moved = await call("DELETE", "/api/project/demo/assets/buckets/" + bucketId);
    expect(moved.json).toEqual({ moved_assets: 1, deleted_folders: 2 });
    library = (await call("GET", "/api/project/demo/assets")).json.library;
    expect(library.assets[0].bucket_id).toBe("uncategorized");
    expect(library.buckets.map((item) => item.id)).toEqual(["uncategorized"]);

    expect((await call("DELETE", "/api/project/demo/assets/items/" + assetId)).json).toEqual({ deleted: assetId });
    expect((await call("DELETE", "/api/project/demo/assets/items/" + assetId)).status).toBe(400);
    expect((await call("GET", "/api/project/demo/assets")).json.library.assets).toEqual([]);
  `);
});

test("asset requests create placeholder assets backed by hidden to-dos with phases", async () => {
  await worker(`
    expect((await call("POST", "/api/project/demo/assets/items", { name: "x" })).json.code).toBe("ASSET_FIELDS_REQUIRED");
    expect((await call("POST", "/api/project/demo/assets/items", { bucket_id: "uncategorized", name: "Ghost", request: { phase_ids: ["nope"] } })).json.code).toBe("PHASE_NOT_FOUND");
    expect((await call("GET", "/api/project/demo/assets")).json.library.assets).toEqual([]);

    const requested = await call("POST", "/api/project/demo/assets/items", {
      bucket_id: "uncategorized", name: "Launch banner", request: { note: "1200x630, dark variant", phase_ids: ["mvp"] },
    });
    expect(requested.status).toBe(201);
    expect(requested.json.variations).toEqual([]);
    expect(requested.json.request).toMatchObject({ kind: "asset_request", requested_asset_id: requested.json.id, related_phase_ids: ["mvp"], description: "1200x630, dark variant", status: "todo" });
    const assetId = requested.json.id;

    let workspace = (await call("GET", "/api/project/demo/assets")).json;
    expect(workspace.requests.map((todo) => todo.requested_asset_id)).toEqual([assetId]);
    let status = await store.readStatus(repo);
    expect(status.todos.find((todo) => todo.requested_asset_id === assetId)).toMatchObject({ kind: "asset_request", title: "Asset request: Launch banner", related_asset_ids: [assetId] });
    expect((await call("POST", "/api/project/demo/assets/items/" + assetId + "/request", {})).status).toBe(400);
    expect((await call("POST", "/api/project/demo/assets/items/missing/request", {})).status).toBe(404);

    // An operator upload answers the request; an agent upload would not.
    const upload = await call("POST", "/api/project/demo/assets/items/" + assetId + "/variations", {
      file_name: "banner.png", media_type: "image/png", content_base64: Buffer.from("PNG").toString("base64"),
    });
    expect(upload.status).toBe(201);
    workspace = (await call("GET", "/api/project/demo/assets")).json;
    expect(workspace.requests).toEqual([]);
    status = await store.readStatus(repo);
    expect(status.todos.find((todo) => todo.requested_asset_id === assetId).status).toBe("done");
    expect((await call("POST", "/api/project/demo/assets/items/" + assetId + "/request/resolve")).status).toBe(404);

    // Existing assets with files can be requested again and resolved explicitly.
    const again = await call("POST", "/api/project/demo/assets/items/" + assetId + "/request", { note: "Needs a light variant" });
    expect(again.status).toBe(201);
    expect(again.json).toMatchObject({ kind: "asset_request", requested_asset_id: assetId, description: "Needs a light variant" });
    expect((await call("GET", "/api/project/demo/assets")).json.requests).toHaveLength(1);
    const resolved = await call("POST", "/api/project/demo/assets/items/" + assetId + "/request/resolve");
    expect(resolved.json).toMatchObject({ id: again.json.id, status: "done" });
    expect((await call("GET", "/api/project/demo/assets")).json.requests).toEqual([]);

    const todoUpdates = (await store.readUpdates(repo)).filter((u) => u.subject === "todo").map((u) => u.action + ":" + u.message);
    expect(todoUpdates).toEqual([
      'created:Asset requested "Launch banner"',
      'success:Asset request: Launch banner resolved by upload',
      'created:Asset requested "Launch banner"',
      'success:Asset request "Launch banner" resolved',
    ]);

    await call("POST", "/api/project/demo/assets/items/" + assetId + "/request", {});
    expect((await call("DELETE", "/api/project/demo/assets/items/" + assetId)).json).toEqual({ deleted: assetId });
    expect((await store.readStatus(repo)).todos.filter((todo) => todo.kind === "asset_request")).toEqual([]);
  `);
});

test("configuration routes validate scopes and drive theme, users, auth, and remote settings", async () => {
  await worker(`
    expect((await call("GET", "/api/config/team/demo")).json.code).toBe("CONFIG_SCOPE_INVALID");
    expect((await call("GET", "/api/config/project/unknown")).json.code).toBe("PROJECT_NOT_FOUND");
    expect((await call("GET", "/api/config/project_space/Bad_Id")).json.code).toBe("PROJECT_SPACE_INVALID");

    const state = await call("GET", "/api/config/project/demo");
    expect(state.status).toBe(200);
    expect(state.json.settings).toMatchObject({ scope_type: "project", scope_id: "demo", general: { theme: "system" } });
    expect(state.json.users).toEqual([]);

    expect((await call("PUT", "/api/config/project/demo/general", { theme: "blue" })).json.code).toBe("THEME_INVALID");
    expect((await call("PUT", "/api/config/project/demo/general", { theme: "dark" })).json.settings.general.theme).toBe("dark");

    expect((await call("PUT", "/api/config/project/demo/auth", { enabled: true })).json.code).toBe("SCOPE_PROJECT_SPACE_REQUIRED");
    expect((await call("POST", "/api/config/project/demo/auth/users", { display_name: "A", email: "a@example.test", password: "correct horse battery staple" })).json.code).toBe("SCOPE_PROJECT_SPACE_REQUIRED");
    expect((await call("PUT", "/api/config/project_space/demo-space/auth", { enabled: "true" })).json.code).toBe("AUTH_SETTINGS_INVALID");
    const noAdmin = await call("PUT", "/api/config/project_space/demo-space/auth", { enabled: true });
    expect(noAdmin.status).toBe(409);
    expect(noAdmin.json.code).toBe("AUTH_ADMIN_REQUIRED");

    expect((await call("POST", "/api/config/project_space/demo-space/auth/users", { display_name: "A", email: "a@example.test" })).json.code).toBe("AUTH_USER_FIELDS_REQUIRED");
    const shortPassword = await call("POST", "/api/config/project_space/demo-space/auth/users", { display_name: "A", email: "a@example.test", password: "short" });
    expect(shortPassword.json.code).toBe("AUTH_USER_INVALID");
    expect(shortPassword.json.error).toContain("12 characters");

    const created = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: " Owner ", email: "Owner@Example.test", password: "correct horse battery staple", role: "member",
    });
    expect(created.status).toBe(201);
    expect(created.json.users[0]).toMatchObject({ display_name: "Owner", email: "owner@example.test", role: "admin" });
    expect(created.text).not.toContain("credential_hash");
    const pins = await call("PUT", "/api/config/project_space/demo-space/auth/users/" + created.json.users[0].id + "/todo-pins", { pinned_todo_phase_ids: ["build", "build", "release"] });
    expect(pins.status).toBe(200);
    expect(pins.json.users[0].pinned_todo_phase_ids).toEqual(["build", "release"]);
    const duplicate = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: "Again", email: "owner@example.test", password: "correct horse battery staple",
    });
    expect(duplicate.json.error).toContain("already exists");

    // Member permission sets: validated per set, across sets, and against the registry.
    const overlap = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: "Member", email: "member@example.test", password: "correct horse battery staple", role: "member",
      permission_sets: [
        { name: "Build", permissions: ["features.add"], project_ids: ["demo"] },
        { name: "Review", permissions: ["reviews.launch_instance"], project_ids: ["demo"] },
      ],
    });
    expect(overlap.json.code).toBe("PERMISSION_SETS_INVALID");
    expect(overlap.json.details).toEqual(expect.arrayContaining([expect.stringContaining("Build and Review")]));
    const emptySet = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: "Member", email: "member@example.test", password: "correct horse battery staple", role: "member",
      permission_sets: [{ name: "Build", permissions: [], project_ids: ["demo"] }],
    });
    expect(emptySet.json.code).toBe("PERMISSION_SETS_INVALID");
    const unknownProject = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: "Member", email: "member@example.test", password: "correct horse battery staple", role: "member",
      permission_sets: [{ name: "Build", permissions: ["features.add"], project_ids: ["nope"] }],
    });
    expect(unknownProject.json.code).toBe("PERMISSION_SET_PROJECT_INVALID");
    expect(unknownProject.json.details).toEqual(["nope"]);
    const member = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: "Member", email: "member@example.test", password: "correct horse battery staple", role: "member",
      permission_sets: [{ name: "Build", permissions: ["features.add", "todos.add"], project_ids: ["demo"] }],
    });
    expect(member.status).toBe(201);
    const memberUser = member.json.users.find((user: { email: string }) => user.email === "member@example.test");
    expect(memberUser.permission_sets).toHaveLength(1);
    expect(memberUser.permission_sets[0]).toMatchObject({ name: "Build", permissions: ["features.add", "todos.add"], project_ids: ["demo"] });
    expect(typeof memberUser.permission_sets[0].id).toBe("string");
    const replaced = await call("PUT", "/api/config/project_space/demo-space/auth/users/" + memberUser.id + "/permission-sets", {
      permission_sets: [{ id: memberUser.permission_sets[0].id, name: "Review", permissions: ["reviews.reserve_port"], project_ids: ["demo"] }],
    });
    expect(replaced.status).toBe(200);
    expect(replaced.json.users.find((user: { id: string }) => user.id === memberUser.id).permission_sets[0].name).toBe("Review");
    expect((await call("PUT", "/api/config/project_space/demo-space/auth/users/missing/permission-sets", { permission_sets: [] })).status).toBe(404);
    // Administrators never carry sets, even when the form sends them.
    const admin = await call("POST", "/api/config/project_space/demo-space/auth/users", {
      display_name: "Second admin", email: "admin2@example.test", password: "correct horse battery staple", role: "admin",
      permission_sets: [{ name: "Build", permissions: ["features.add"], project_ids: ["demo"] }],
    });
    expect(admin.json.users.find((user: { email: string }) => user.email === "admin2@example.test").permission_sets).toEqual([]);

    const badRemote = await call("PUT", "/api/config/project_space/demo-space/remote", { enabled: true, remote_port: 70000, local_host: "0.0.0.0" });
    expect(badRemote.json.code).toBe("REMOTE_SETTINGS_INVALID");
    expect(badRemote.json.details).toEqual(expect.arrayContaining([expect.stringContaining("remote_port"), expect.stringContaining("local_host")]));
    const remote = { enabled: true, transport: "ssh_reverse_tunnel", ssh_host: "example.test", ssh_user: "ops", local_host: "127.0.0.1", local_port: 4096, remote_port: 44096 };
    const authRequired = await call("PUT", "/api/config/project_space/demo-space/remote", remote);
    expect(authRequired.status).toBe(409);
    expect(authRequired.json.code).toBe("REMOTE_AUTH_REQUIRED");

    expect((await call("PUT", "/api/config/project_space/demo-space/auth", { enabled: true })).json.settings.auth.enabled).toBe(true);
    // Enabling authentication in any scope closes the dashboard until sign-in.
    expect((await call("PUT", "/api/config/project_space/demo-space/remote", remote)).status).toBe(401);
    expect((await call("POST", "/api/auth/login", { email: "owner@example.test", password: "correct horse battery staple" })).status).toBe(200);
    const enabled = await call("PUT", "/api/config/project_space/demo-space/remote", remote);
    expect(enabled.json.settings.remote).toMatchObject({ enabled: true, remote_port: 44096 });

    const originalFetch = globalThis.fetch;
    let githubAuthorization = null;
    globalThis.fetch = async (_url, options) => {
      githubAuthorization = options.headers.Authorization;
      return new Response(JSON.stringify({ login: "octo", name: "Octo Cat", avatar_url: "https://avatars.example.test/octo" }), { status: 200 });
    };
    const github = await call("POST", "/api/config/project/demo/integrations/github", { token: "github_pat_secret" });
    globalThis.fetch = originalFetch;
    expect(github.status).toBe(201);
    expect(github.json.settings.integrations.github).toMatchObject({ login: "octo", name: "Octo Cat" });
    expect(github.text).not.toContain("github_pat_secret");
    expect(githubAuthorization).toBe("Bearer github_pat_secret");
    expect(await store.readProviderSecret("integration-project-demo", "github")).toBe("github_pat_secret");
    const githubDisconnected = await call("DELETE", "/api/config/project/demo/integrations/github");
    expect(githubDisconnected.json.settings.integrations.github).toBeNull();
    expect(await store.readProviderSecret("integration-project-demo", "github")).toBeNull();

    // A project space is a separate scope with its own defaults.
    const space = await call("GET", "/api/config/project_space/team-a");
    expect(space.json.settings.general.theme).toBe("system");
  `);
});

test("account permissions decide what a member may change on their own profile", async () => {
  await worker(`
    const base = "/api/config/project_space/team";
    const password = "correct horse battery staple";
    const add = async (name, extra = {}) => (await call("POST", base + "/auth/users", { display_name: name, email: name + "@example.test", password, ...extra }));
    const find = (state, name) => state.json.users.find((user) => user.email === name + "@example.test");
    await add("owner");
    const all = ["account.name.edit", "account.details.edit", "account.avatar.edit"];
    const sets = (...permissions) => ({ permission_sets: [{ name: "Set", permissions, project_ids: ["demo"] }] });
    await add("free", sets(...all));
    await add("none");
    const bound = find(await add("bound", sets("account.details.edit")), "bound");
    expect((await call("PUT", base + "/auth", { enabled: true })).status).toBe(200);
    const login = (name) => call("POST", "/api/auth/login", { email: name + "@example.test", password });
    const picture = async (method) => (await router.handle(new Request("http://localhost/api/auth/me/avatar", {
      method, headers: { cookie }, ...(method === "PUT" ? { body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]) } : {}),
    }))).status;

    await login("bound");
    const rename = await call("PATCH", "/api/auth/me/profile", { display_name: "New name", profile: { bio: "Hi" } });
    expect(rename.status).toBe(403);
    expect(rename.json.code).toBe("ACCOUNT_PERMISSION_DENIED");
    expect((await call("PATCH", "/api/auth/me/profile", { profile: { username: "sneaky" } })).status).toBe(403);
    // The dashboard sends the whole form; unchanged names need no permission.
    const details = await call("PATCH", "/api/auth/me/profile", { display_name: "bound", profile: { full_name: "", username: "", bio: "Hi" } });
    expect(details.status).toBe(200);
    expect(details.json.user).toMatchObject({ display_name: "bound", profile: { bio: "Hi" } });
    expect(await picture("PUT")).toBe(403);
    expect(await picture("DELETE")).toBe(403);
    expect((await call("PUT", base + "/auth/users/" + bound.id + "/permission-sets", sets(...all))).status).toBe(403);

    await login("none");
    expect((await call("PATCH", "/api/auth/me/profile", { display_name: "Nope" })).status).toBe(403);
    await login("free");
    expect((await call("PATCH", "/api/auth/me/profile", { display_name: "Freya" })).status).toBe(200);
    expect(await picture("PUT")).toBe(200);

    // Administrators rename anyone and change what a member may do.
    await login("owner");
    expect((await call("PATCH", base + "/auth/users/" + bound.id + "/profile", { display_name: "Renamed" })).status).toBe(200);
    await call("PUT", base + "/auth/users/" + bound.id + "/permission-sets", sets("account.name.edit"));
    await login("bound");
    expect((await call("PATCH", "/api/auth/me/profile", { display_name: "Mine" })).status).toBe(200);
    expect((await call("PATCH", "/api/auth/me/profile", { profile: { bio: "No" } })).status).toBe(403);
  `);
});

test("users carry names, profile details, a profile picture, and their own GitHub account", async () => {
  await worker(`
    const base = "/api/config/project_space/team";
    const owner = await call("POST", base + "/auth/users", {
      display_name: "Ada", email: "ada@example.test", password: "correct horse battery staple",
      profile: { full_name: "Ada Lovelace", username: "Ada" },
    });
    expect(owner.status).toBe(201);
    expect(owner.json.users[0]).toMatchObject({ profile: { full_name: "Ada Lovelace", username: "ada", bio: null }, avatar: null, github: null });
    const clash = await call("POST", base + "/auth/users", {
      display_name: "Other", email: "other@example.test", password: "correct horse battery staple", profile: { username: "ada" },
    });
    expect(clash.json.code).toBe("AUTH_USER_INVALID");
    const member = await call("POST", base + "/auth/users", {
      display_name: "Grace", email: "grace@example.test", password: "correct horse battery staple",
    });
    const graceId = member.json.users.find((user) => user.email === "grace@example.test").id;

    // "me" routes need a session even while the dashboard is open.
    expect((await call("PATCH", "/api/auth/me/profile", { display_name: "x" })).status).toBe(401);

    // Administrators edit a member's profile within their space only.
    const edited = await call("PATCH", base + "/auth/users/" + graceId + "/profile", { profile: { job_title: "Rear Admiral", username: "ada" } });
    expect(edited.json.code).toBe("USERNAME_TAKEN");
    const okEdit = await call("PATCH", base + "/auth/users/" + graceId + "/profile", { display_name: "Grace H.", profile: { job_title: "Rear Admiral" } });
    expect(okEdit.json.users.find((user) => user.id === graceId)).toMatchObject({ display_name: "Grace H.", profile: { job_title: "Rear Admiral" } });
    expect((await call("PATCH", "/api/config/project_space/elsewhere/auth/users/" + graceId + "/profile", { display_name: "Nope" })).status).toBe(404);

    expect((await call("PUT", base + "/auth", { enabled: true })).status).toBe(200);
    expect((await call("POST", "/api/auth/login", { email: "ada@example.test", password: "correct horse battery staple" })).status).toBe(200);

    const badZone = await call("PATCH", "/api/auth/me/profile", { profile: { timezone: "Mars/Olympus" } });
    expect(badZone.json.code).toBe("PROFILE_INVALID");
    const unknown = await call("PATCH", "/api/auth/me/profile", { profile: { shoe_size: "9" } });
    expect(unknown.json.code).toBe("PROFILE_INVALID");
    const me = await call("PATCH", "/api/auth/me/profile", {
      display_name: "Ada L.", profile: { pronouns: "she/her", timezone: "Europe/London", bio: "  Notes on the engine.  ", full_name: "" },
    });
    expect(me.status).toBe(200);
    expect(me.json.user).toMatchObject({ display_name: "Ada L.", profile: { pronouns: "she/her", timezone: "Europe/London", bio: "Notes on the engine.", full_name: null, username: "ada" } });

    const upload = async (bytes, type = "image/png") => {
      const res = await router.handle(new Request("http://localhost/api/auth/me/avatar", { method: "PUT", body: bytes, headers: { cookie, "Content-Type": type } }));
      return { status: res.status, json: await res.json() };
    };
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    expect((await upload(svg, "image/svg+xml")).json.code).toBe("AVATAR_TYPE_UNSUPPORTED");
    expect((await upload(new Uint8Array(2 * 1024 * 1024 + 1))).status).toBe(413);
    const uploaded = await upload(png);
    expect(uploaded.status).toBe(200);
    expect(uploaded.json.user.avatar).toMatchObject({ storage: "local", content_type: "image/png", size_bytes: 12 });
    const firstKey = uploaded.json.user.avatar.key;
    expect(existsSync(join(process.env.KONDUCTOR_HOME, "media", ...firstKey.split("/")))).toBe(true);

    const adaId = uploaded.json.user.id;
    const served = await router.handle(new Request("http://localhost/api/auth/users/" + adaId + "/avatar", { headers: { cookie } }));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(png);

    // Replacing removes the old object; removing clears the pointer and the file.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const replaced = await upload(jpeg);
    expect(replaced.json.user.avatar.content_type).toBe("image/jpeg");
    expect(existsSync(join(process.env.KONDUCTOR_HOME, "media", ...firstKey.split("/")))).toBe(false);
    const removed = await call("DELETE", "/api/auth/me/avatar");
    expect(removed.json.user.avatar).toBeNull();
    expect((await call("GET", "/api/auth/users/" + adaId + "/avatar")).status).toBe(404);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, options) => options.headers.Authorization === "Bearer bad"
      ? new Response("{}", { status: 401 })
      : new Response(JSON.stringify({ login: "ada", id: 42, name: "Ada", avatar_url: "https://avatars.example.test/ada", html_url: "https://github.com/ada" }), { status: 200 });
    expect((await call("POST", "/api/auth/me/github", { token: "bad" })).json.code).toBe("GITHUB_TOKEN_INVALID");
    const linked = await call("POST", "/api/auth/me/github", { token: "github_pat_user" });
    globalThis.fetch = originalFetch;
    expect(linked.status).toBe(201);
    expect(linked.json.user.github).toMatchObject({ login: "ada", id: 42, html_url: "https://github.com/ada" });
    expect(linked.text).not.toContain("github_pat_user");
    expect(await store.readProviderSecret("user-" + adaId, "github")).toBe("github_pat_user");
    const session = await call("GET", "/api/auth/session");
    expect(session.json.principal.user.github.login).toBe("ada");
    const unlinked = await call("DELETE", "/api/auth/me/github");
    expect(unlinked.json.user.github).toBeNull();
    expect(await store.readProviderSecret("user-" + adaId, "github")).toBeNull();
  `);
});

test("token routes issue, list per scope, validate grants, and revoke external tokens", async () => {
  await worker(`
    expect((await call("POST", "/api/config/project/demo/tokens", { name: "x" })).json.code).toBe("TOKEN_FIELDS_REQUIRED");
    expect((await call("POST", "/api/config/project/demo/tokens", { name: "x", project_ids: ["demo"], role: "root" })).json.code).toBe("TOKEN_GRANT_INVALID");
    expect((await call("POST", "/api/config/project/demo/tokens", { name: "x", project_ids: ["demo"], role: "custom" })).json.code).toBe("TOKEN_PERMISSIONS_REQUIRED");
    expect((await call("POST", "/api/config/project/demo/tokens", { name: "x", project_ids: ["demo"], role: "observer", permissions: ["status.read"] })).json.code).toBe("TOKEN_ROLE_INVALID");
    const unknownProject = await call("POST", "/api/config/project/demo/tokens", { name: "x", project_ids: ["demo", "ghost"] });
    expect(unknownProject.json.code).toBe("TOKEN_PROJECT_INVALID");
    expect(unknownProject.json.details).toEqual(["ghost"]);
    expect((await call("POST", "/api/config/project/demo/tokens", { name: "x", project_ids: ["demo"], expires_at: "2000-01-01T00:00:00.000Z" })).json.code).toBe("TOKEN_EXPIRY_INVALID");
    expect((await call("POST", "/api/config/project/demo/tokens", { name: "x", project_ids: ["demo"], expires_at: "soon" })).json.code).toBe("TOKEN_EXPIRY_INVALID");

    const issued = await call("POST", "/api/config/project/demo/tokens", {
      name: " Review bot ", project_ids: ["demo", "demo"], role: "custom", permissions: ["status.read", "status.read", "files.read"],
    });
    expect(issued.status).toBe(201);
    expect(issued.json.token.startsWith("knd_ext_")).toBe(true);
    expect(issued.json.record.name).toBe("Review bot");
    expect(issued.json.record.grants).toEqual([{ project_id: "demo", project_profile_id: null, role: "custom", permissions: ["status.read", "files.read"] }]);
    expect(issued.text).not.toContain("token_hash");

    const identity = await store.authenticateAccessToken(issued.json.token, "demo", "files.read");
    expect(identity.kind).toBe("external");
    await expect(store.authenticateAccessToken(issued.json.token, "demo", "status.write")).rejects.toThrow("status.write");

    const listed = await call("GET", "/api/config/project/demo/tokens");
    expect(listed.json.tokens.map((t) => t.id)).toEqual([issued.json.record.id]);
    expect((await call("GET", "/api/config/project_space/team-a/tokens")).json.tokens).toEqual([]);
    expect((await call("GET", "/api/config/project_space/team-a/tokens?projects=demo,other")).json.tokens).toHaveLength(1);

    expect((await call("DELETE", "/api/access-tokens/missing")).status).toBe(404);
    const revoked = await call("DELETE", "/api/access-tokens/" + issued.json.record.id);
    expect(revoked.json.token.revoked_by).toBe("local-dashboard");
    await expect(store.authenticateAccessToken(issued.json.token, "demo")).rejects.toThrow("revoked");
  `);
});

test("a provider connection lists its models with its saved key, which never leaves the host", async () => {
  await worker(`
    let auth = null;
    const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      auth = request.headers.get("authorization");
      return new URL(request.url).pathname === "/v1/models" ? Response.json({ data: [{ id: "local-1" }] }) : new Response("no", { status: 404 });
    } });
    const connection = (id, endpoint) => ({ id, title: id, kind: "local_endpoint", endpoint, provider: "ollama", compatible_adapters: ["opencode"], models: [], enabled: true, auth_env: "HOME" });
    const base = "http://127.0.0.1:" + upstream.port;
    await store.writeConfig(repo, { ...config, agents: { ...config.agents, provider_connections: [connection("local", base), connection("broken", base + "/nope")] } });

    // The connection's variable name is not read from the host's environment.
    const open = await call("GET", "/api/project/demo/provider-connections/local/models");
    expect(open.json.models).toEqual([{ id: "local-1" }]);
    expect(auth).toBeNull();

    await store.writeProviderSecret("demo", "local", "sk-local");
    const listed = await call("GET", "/api/project/demo/provider-connections/local/models");
    expect(listed.status).toBe(200);
    expect(auth).toBe("Bearer sk-local");
    expect(JSON.stringify(listed.json)).not.toContain("sk-local");

    const broken = await call("GET", "/api/project/demo/provider-connections/broken/models");
    expect([broken.status, broken.json.code]).toEqual([503, "PROVIDER_MODELS_UNAVAILABLE"]);
    const missing = await call("GET", "/api/project/demo/provider-connections/nope/models");
    expect([missing.status, missing.json.code]).toEqual([404, "PROVIDER_CONNECTION_NOT_FOUND"]);
    upstream.stop(true);
  `);
});

test("run routes fall back to stored history when the host is unreachable", async () => {
  await worker(`
    const health = await call("GET", "/api/host/health");
    expect(health.json.running).toBe(false);
    expect(health.json.code).toBe("HOST_UNREACHABLE");

    // Profile creation is configuration, not live process state. The complete
    // harness catalog must remain available while the host is stopped.
    process.env.KONDUCTOR_MODEL_CATALOG_URL = "off";
    const adapters = await call("GET", "/api/project/demo/adapters");
    expect(adapters.status).toBe(200);
    expect(adapters.json.adapters.map((item) => item.id)).toEqual([
      "claude_code", "codex", "gemini_cli", "opencode", "pi",
    ]);
    expect(adapters.json.adapters.find((item) => item.id === "pi").providers.length).toBeGreaterThan(1);
    expect(adapters.json.adapters.find((item) => item.id === "claude_code").subagents).toEqual({ model_env: "CLAUDE_CODE_SUBAGENT_MODEL" });
    expect(adapters.json.adapters.find((item) => item.id === "codex").subagents).toBeNull();

    const run = {
      schema_version: "0.3.0", id: "run-1", project_id: "demo", repo_path: repo,
      profile_id: "claude-default", profile_title: "Claude Code", adapter_id: "claude_code", slug: "fix-login",
      feature_item_id: null, prompt_excerpt: "fix login", prompt_packs: [], source: "cli", command: "claude",
      env_summary: {}, status: "succeeded", started_at: "2026-09-17T10:00:00.000Z",
      ended_at: "2026-09-17T10:05:00.000Z", exit_code: 0, log_path: "run-1.log", repo_log_path: null,
    };
    await store.writeRunSummary(repo, run);
    await store.writeRunLog(repo, "run-1", "hello from the agent");

    const listed = await call("GET", "/api/project/demo/runs");
    expect(listed.json.runs.map((r) => r.id)).toEqual(["run-1"]);
    const agents = await call("GET", "/api/project/demo/agents");
    expect(agents.json.past_runs).toHaveLength(1);
    expect(agents.json.active_runs).toHaveLength(0);

    const detail = await call("GET", "/api/run/run-1");
    expect(detail.status).toBe(200);
    expect(detail.json.slug).toBe("fix-login");
    const terminal = await call("GET", "/api/run/run-1/terminal");
    expect(terminal.json.log).toBe("hello from the agent");
    expect((await call("GET", "/api/run/nope")).json.code).toBe("RUN_NOT_FOUND");

    // Live-only operations report why the host is missing instead of a bare fetch error.
    const stop = await call("POST", "/api/run/run-1/stop");
    expect(stop.status).toBe(503);
    expect(stop.json.code).toBe("HOST_UNREACHABLE");
    expect((await call("GET", "/api/agents")).status).toBe(503);
    expect((await call("POST", "/api/agent/fix-login/send", { text: "  " })).json.code).toBe("MESSAGE_REQUIRED");
    expect((await call("POST", "/api/agent/fix-login/send", { text: "hi" })).status).toBe(503);
    expect((await call("POST", "/api/project/demo/adapters/unknown/setup", {})).json.code).toBe("ADAPTER_NOT_FOUND");
  `);
});

test("telemetry reset zeroes counters and project deletion removes only Konductor files", async () => {
  await worker(`
    expect((await call("POST", "/api/project/demo/telemetry/reset")).json.telemetry).toBeNull();
    await store.writeTelemetry(repo, {
      schema_version: "0.2.0", project_id: "demo", captured_at: new Date().toISOString(), session_id: "s1",
      input_tokens: 10, output_tokens: 5, cache_read_tokens: null, cache_write_tokens: null,
      request_count: 2, cost_usd: 0.5, top_tools: [{ name: "Read", count: 3, signal_status: "best_effort" }],
      top_files: [], context_window: null, peak_context_tokens: null, peak_context_percent: null,
      compact_count: null, signal_availability: {},
    });
    const reset = await call("POST", "/api/project/demo/telemetry/reset");
    expect(reset.json.telemetry).toMatchObject({ input_tokens: 0, output_tokens: 0, cache_read_tokens: null, request_count: 0, cost_usd: 0 });
    // Activity is kept; only the counters reset.
    expect(reset.json.telemetry.top_tools).toEqual([{ name: "Read", count: 3, signal_status: "best_effort" }]);

    await mkdir(join(repo, ".claude"), { recursive: true });
    await writeFile(join(repo, ".claude", "settings.local.json"), JSON.stringify({
      env: { ...store.DEFAULT_OTEL_ENV, MY_VAR: "keep" }, permissions: { allow: ["Bash"] },
    }));
    await writeFile(join(repo, ".mcp.json"), "{}");

    const deleted = await call("DELETE", "/api/project/demo");
    expect(deleted.json.deleted).toBe("demo");
    expect(deleted.json.removed.sort()).toEqual([
      join(repo, ".konductor"), join(repo, ".mcp.json"), join(repo, "konductor.config.json"),
    ].sort());
    expect(existsSync(join(repo, "README.md"))).toBe(true);
    expect(existsSync(join(repo, ".konductor"))).toBe(false);
    const settings = JSON.parse(await Bun.file(join(repo, ".claude", "settings.local.json")).text());
    expect(settings.env).toEqual({ MY_VAR: "keep" });
    expect(settings.permissions).toEqual({ allow: ["Bash"] });
    expect(await store.getProject("demo")).toBeUndefined();
    expect((await call("GET", "/api/project/demo")).status).toBe(404);
    // Deleting an unknown project is a no-op rather than an error.
    expect((await call("DELETE", "/api/project/demo")).json).toEqual({ deleted: "demo", removed: [] });
  `);
});

test("review links, customer submissions, and previews when the host is down", async () => {
  await worker(`
    // A preview record the host wrote earlier; the host itself is unreachable here.
    await store.putPreview({
      id: "prev-1", project_id: "demo", repo_path: repo, branch: "feature/hero", worktree_path: repo + "-preview-feature-hero",
      worktree_created: true, port: 4200, command: "bun run dev", status: "ready", transport: "tmux", session_name: "konductor",
      window_id: "@1", pane_id: "%1", exit_code: null, last_error: null, created_at: new Date().toISOString(),
      ready_at: new Date().toISOString(), stopped_at: null,
    });
    const previews = await call("GET", "/api/project/demo/previews");
    expect(previews.status).toBe(200);
    expect(previews.json.previews.map((p) => p.id)).toEqual(["prev-1"]);
    // Starting a preview needs the daemon; with none reachable the route reports the host problem.
    expect((await call("POST", "/api/project/demo/previews", { branch: "main" })).status).toBe(503);

    const invalid = await call("POST", "/api/project/demo/reviews", { title: "", pages: [] });
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe("REVIEW_INVALID");
    expect((await call("POST", "/api/project/demo/reviews", {
      title: "x", preview_instance_id: "ghost", pages: [{ label: "Home", path: "/" }],
    })).json.code).toBe("PREVIEW_NOT_FOUND");

    const created = await call("POST", "/api/project/demo/reviews", {
      title: "Website refresh", preview_instance_id: "prev-1", access: "proxied",
      pages: [{ label: "Home", path: "/" }, { label: "Pricing", path: "/pricing" }], expires_in_days: 7,
    });
    expect(created.status).toBe(201);
    expect(created.json.token.startsWith("krv_")).toBe(true);
    expect(created.json.session.token_hash).toBeUndefined();
    expect(created.json.session.pages.map((p) => p.id)).toEqual(["page-1", "page-2"]);
    const token = created.json.token;

    const customer = await call("GET", "/api/review/" + token);
    expect(customer.status).toBe(200);
    expect(customer.json.project_name).toBe("Demo");
    expect(customer.json.preview).toMatchObject({ status: "ready", port: 4200, url: "/preview/prev-1/", access: "proxied" });
    expect((await call("GET", "/api/review/krv_definitely-not-a-token-value")).status).toBe(404);

    expect((await call("POST", "/api/review/" + token + "/requests", { page_id: "nope", summary: "x" })).json.code).toBe("REVIEW_PAGE_INVALID");
    const submitted = await call("POST", "/api/review/" + token + "/requests", {
      page_id: "page-2", summary: "Compare annual savings", submitted_by: "Ada",
      pointers: [{ id: "p1", page_id: "page-2", index: 1, x_ratio: 0.4, y_document_ratio: 0.3, viewport_width: 1280, viewport_height: 720, scroll_y: 0, note: "here" }],
    });
    expect(submitted.status).toBe(201);
    expect(submitted.json.request.status).toBe("open");

    const overview = await call("GET", "/api/project/demo/reviews");
    expect(overview.json.sessions).toHaveLength(1);
    expect(overview.json.requests).toHaveLength(1);
    expect(overview.json.previews).toHaveLength(1);
    const requestId = overview.json.requests[0].id;
    expect((await call("PATCH", "/api/project/demo/reviews/requests/" + requestId, { status: "bogus" })).json.code).toBe("CHANGE_REQUEST_STATUS_INVALID");
    expect((await call("PATCH", "/api/project/demo/reviews/requests/" + requestId, { status: "acknowledged" })).json.request.status).toBe("acknowledged");

    const revoked = await call("POST", "/api/project/demo/reviews/" + created.json.session.id + "/revoke");
    expect(revoked.json.session.state).toBe("revoked");
    expect((await call("GET", "/api/review/" + token)).status).toBe(404);
    expect((await call("POST", "/api/review/" + token + "/requests", { page_id: "page-1", summary: "late" })).status).toBe(404);

    expect((await call("PATCH", "/api/project/demo/reviews/requests/" + requestId, { status: "resolved" })).json.request.status).toBe("resolved");

    const updates = await call("GET", "/api/project/demo");
    expect(updates.json.updates.some((u) => u.agent === "customer-review")).toBe(true);
    expect(updates.json.updates.filter((u) => u.subject === "review").map((u) => u.action + ":" + u.message)).toEqual([
      'created:Review link "Website refresh" created with 2 pages.',
      "created:Customer change request on Website refresh: Compare annual savings",
      'edited:Change request "Compare annual savings" marked acknowledged.',
      'deleted:Review link "Website refresh" revoked.',
      'success:Change request "Compare annual savings" marked resolved.',
    ]);
  `);
});

test("port reservations are host-scoped and refuse ports a live preview holds", async () => {
  await worker(`
    expect((await call("PUT", "/api/config/project/demo/ports", { reserved: [], preview_range: { start: 4200, end: 4210 } })).json.code).toBe("PORTS_SCOPE_INVALID");
    expect((await call("PUT", "/api/config/host/other/ports", {})).json.code).toBe("HOST_SCOPE_INVALID");
    expect((await call("PUT", "/api/config/host/local/ports", { reserved: [{ start: 4200, end: 4210 }], preview_range: { start: 4200, end: 4210 } })).json.code).toBe("PORT_SETTINGS_INVALID");

    await store.putPreview({
      id: "prev-live", project_id: "demo", repo_path: repo, branch: "main", worktree_path: repo, worktree_created: false,
      port: 4205, command: "x", status: "starting", transport: "tmux", session_name: "konductor", window_id: null, pane_id: null,
      exit_code: null, last_error: null, created_at: new Date().toISOString(), ready_at: null, stopped_at: null,
    });
    const clash = await call("PUT", "/api/config/host/local/ports", { reserved: [{ start: 4205, end: 4205, label: "x" }], preview_range: { start: 4200, end: 4299 } });
    expect(clash.status).toBe(409);
    expect(clash.json.code).toBe("PORT_IN_USE");

    const saved = await call("PUT", "/api/config/host/local/ports", { reserved: [{ start: 3000, end: 3010, label: "next dev" }], preview_range: { start: 4300, end: 4310 } });
    expect(saved.status).toBe(200);
    expect(saved.json.settings.scope_type).toBe("host");
    expect(saved.json.settings.ports.reserved).toEqual([{ start: 3000, end: 3010, label: "next dev" }]);
    expect((await call("GET", "/api/config/host/local")).json.settings.ports.preview_range).toEqual({ start: 4300, end: 4310 });
  `);
});

test("modules are listed, switched, and their routes answer only while on", async () => {
  await worker(`
    const listed = await call("GET", "/api/projects/demo/modules");
    expect(listed.status).toBe(200);
    expect(listed.json.modules.map((m) => m.id)).toEqual(["assets", "wiki", "previews", "memory", "github", "usage"]);
    expect(listed.json.modules.find((m) => m.id === "usage").enabled).toBe(true);

    const report = await call("GET", "/api/projects/demo/m/usage/report?period=2026-12");
    expect(report.status).toBe(200);
    expect(report.json).toMatchObject({ project_id: "demo", period: "2026-12", budget: { state: "none" } });
    expect((await call("GET", "/api/projects/demo/m/usage/report?period=dec")).status).toBe(400);

    const off = await call("PUT", "/api/projects/demo/modules/usage", { enabled: false });
    expect(off.status).toBe(200);
    expect(off.json.enabled).toBe(false);
    const hidden = await call("GET", "/api/projects/demo/m/usage/report");
    expect(hidden.status).toBe(404);
    expect(hidden.json.code).toBe("MODULE_DISABLED");

    const on = await call("PUT", "/api/projects/demo/modules/usage", { enabled: true, settings: { note: "x" } });
    expect(on.json).toMatchObject({ enabled: true, settings: { note: "x" }, schema_version: 1 });
    expect((await store.readConfig(repo)).modules.usage).toEqual({ enabled: true, settings: { note: "x" } });

    expect((await call("PUT", "/api/projects/demo/modules/nope", { enabled: true })).json.code).toBe("MODULE_NOT_FOUND");
    expect((await call("PUT", "/api/projects/demo/modules/usage", { enabled: "yes" })).status).toBe(400);

    // The old per-project toggles still work: they switch the matching modules.
    const legacy = await call("PUT", "/api/project/demo/config/features", { wiki_enabled: false, assets_enabled: true, reviews_enabled: true });
    expect(legacy.json.features).toEqual({ wiki_enabled: false, assets_enabled: true, reviews_enabled: true });
    expect((await store.readConfig(repo)).modules.wiki.enabled).toBe(false);
  `);
});

test("repositories are listed, added and removed", async () => {
  await worker(`
    const sibling = join(repo, "backend");
    await mkdir(sibling, { recursive: true });

    const initial = await call("GET", "/api/projects/demo/repositories");
    expect(initial.json.repositories.map((r) => r.id)).toEqual(["primary"]);

    const added = await call("PUT", "/api/projects/demo/repositories/api", { path: "backend", description: "Backend" });
    expect(added.status).toBe(200);
    expect(added.json.repositories[1]).toMatchObject({ id: "api", path: "backend", resolved_path: sibling, exists: true, primary: false });

    expect((await call("PUT", "/api/projects/demo/repositories/gone", { path: "nowhere" })).json.code).toBe("REPOSITORY_INVALID");
    expect((await call("PUT", "/api/projects/demo/repositories/Bad", { path: "backend" })).json.code).toBe("REPOSITORY_INVALID");
    expect((await call("PUT", "/api/projects/demo/repositories/self", { path: "." })).json.code).toBe("REPOSITORY_INVALID");

    const removed = await call("DELETE", "/api/projects/demo/repositories/api");
    expect(removed.json.repositories.map((r) => r.id)).toEqual(["primary"]);
    expect((await call("DELETE", "/api/projects/demo/repositories/api")).status).toBe(404);
  `);
});
