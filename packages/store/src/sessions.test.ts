import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-sessions-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

// Sessions live in the global database: every test runs in a child process with an
// isolated KONDUCTOR_HOME so the developer's state is never touched.
async function worker(code: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    import { expect } from "bun:test";
    const repo = ${JSON.stringify(dir)};
    const base = { project_id: "p1", profile_id: "claude", adapter_id: "claude_code", title: "Work", transport: "claude_agent_sdk" };
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

function legacyRun(id: string, extra: Record<string, unknown>) {
  return {
    schema_version: "0.3.0", id, project_id: "p1", repo_path: dir, profile_id: "claude",
    profile_title: "Claude", adapter_id: "claude_code", slug: `slug-${id}`, transport: "tmux",
    feature_item_id: "f1", prompt_excerpt: "x", prompt_packs: [], source: "cli", command: "claude",
    env_summary: {}, status: "running", started_at: "2026-09-17T10:00:00.000Z", ended_at: null,
    exit_code: null, log_path: "x.log", repo_log_path: null, ...extra,
  };
}

test("v10 database migrates every run to one session with mapped status", async () => {
  await mkdir(join(dir, "home"), { recursive: true });
  const db = new Database(join(dir, "home", "state.sqlite"), { create: true });
  db.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, repo_path TEXT NOT NULL, started_at INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE run_feature_items (run_id TEXT NOT NULL, feature_item_id TEXT NOT NULL, PRIMARY KEY(run_id, feature_item_id));
    CREATE TABLE imports (source TEXT PRIMARY KEY);
    CREATE TABLE auth_users (id TEXT PRIMARY KEY, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, email TEXT NOT NULL, credential_hash TEXT NOT NULL, body TEXT NOT NULL);
    PRAGMA user_version = 10;
  `);
  const runs = [
    legacyRun("orphan", {}),
    legacyRun("live", { pane_id: "%1", window_id: "@1", agent_status: "idle" }),
    legacyRun("ok", { status: "succeeded", ended_at: "2026-09-17T11:00:00.000Z", exit_code: 0 }),
    legacyRun("bad", { status: "failed", ended_at: "2026-09-17T11:00:00.000Z" }),
    legacyRun("halt", { status: "stopped" }),
    legacyRun("wait", { status: "queued" }),
  ];
  for (const run of runs) {
    db.query("INSERT INTO runs VALUES (?, ?, ?, ?)").run(run.id, dir, Date.parse(run.started_at), JSON.stringify(run));
  }
  db.close();
  await worker(`
    const runs = await store.listGlobalRuns();
    expect(runs).toHaveLength(6);
    const expected = { orphan: "suspended", live: "idle", ok: "done", bad: "failed", halt: "done", wait: "suspended" };
    for (const run of runs) {
      expect(run.session_id).toBe(store.legacySessionId(run.id));
      const session = await store.getSession(run.session_id);
      expect(session.status).toBe(expected[run.id]);
      expect(session.transport).toBe("tmux");
      expect(session.feature_item_ids).toEqual(["f1"]);
      expect(session.harness_session_id).toBeNull();
      expect(await store.listEvents(session.id)).toEqual([]);
      expect((await store.listRunsForSession(session.id)).map((r) => r.id)).toEqual([run.id]);
    }
    expect((await store.getSession(store.legacySessionId("live"))).active_run_id).toBe("live");
    expect(await store.listSessions("p1")).toHaveLength(6);
  `);
});

test("sessions: create, filter, patch, archive", async () => {
  await worker(`
    const a = await store.createSession({ ...base, owner_user_id: "u1", visibility: "private" });
    const b = await store.createSession({ ...base, title: "Other" });
    expect(a.last_seq).toBe(1);
    expect((await store.listEvents(a.id))[0].payload).toEqual({ type: "session.created", title: "Work" });
    expect((await store.listSessions("p1", { owner: "u1" })).map((s) => s.id)).toEqual([a.id]);
    expect((await store.listSessions("p1", { owner: null })).map((s) => s.id)).toEqual([b.id]);
    expect((await store.listSessions("p1", { visibility: "project" })).map((s) => s.id)).toEqual([b.id]);
    const patched = await store.updateSession(a.id, { status: "idle", harness_session_id: "h1" });
    expect(patched.harness_session_id).toBe("h1");
    expect(patched.updated_at >= a.updated_at).toBe(true);
    await expect(store.updateSession(a.id, { last_seq: 9 })).rejects.toThrow();
    await store.archiveSession(b.id);
    expect((await store.listSessions("p1", { status: ["idle", "archived"] }))).toHaveLength(2);
    expect(await store.listSessions("p1", { status: "working" })).toEqual([]);
    expect(await store.updateSession("missing", { title: "x" })).toBeNull();
  `);
});

test("events: seq, validation, usage rollup into session and run, blobs, pub-sub", async () => {
  await worker(`
    await store.writeRunSummary(repo, store.migrateRunSummary(${JSON.stringify(legacyRun("r1", {}))}));
    const session = await store.createSession(base);
    await store.patchRunSummary(repo, "r1", { session_id: session.id });
    const seen = [];
    const off = store.subscribe(session.id, (events) => seen.push(...events.map((e) => e.seq)));
    const big = "x".repeat(20 * 1024);
    const events = await store.appendEvents(session.id, "r1", [
      { type: "run.started", kind: "launch", transport: "claude_agent_sdk" },
      { type: "usage", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.5 } },
      { type: "tool.completed", tool_call_id: "t1", name: "Bash", ok: true, output: big },
      { type: "usage", usage: { input_tokens: 1, cache_read_tokens: 3 } },
    ]);
    expect((await store.getSession(session.id)).reported_model).toBeNull();
    expect(events.map((e) => e.seq)).toEqual([2, 3, 4, 5]);
    expect(seen).toEqual([2, 3, 4, 5]);
    off();
    await store.appendEvents(session.id, "r1", [{ type: "model.reported", model: "m-1" }]);
    await store.appendEvents(session.id, "r1", [{ type: "turn.completed" }]);
    expect((await store.getSession(session.id)).reported_model).toBe("m-1");
    expect(seen).toHaveLength(4);
    await expect(store.appendEvents(session.id, "r1", [{ type: "nope" }])).rejects.toThrow();
    await expect(store.appendEvents("missing", null, [{ type: "turn.completed" }])).rejects.toThrow();

    const tool = (await store.listEvents(session.id, { types: ["tool.completed"] }))[0];
    expect(tool.seq).toBe(4);
    expect(tool.payload.output.length).toBe(16 * 1024);
    expect(tool.payload.blob_ref).toBe(session.id + "/blobs/4.txt");
    expect(await store.readBlob(tool.payload.blob_ref)).toBe(big);
    await expect(store.readBlob("../state.sqlite")).rejects.toThrow();

    const saved = await store.getSession(session.id);
    expect(saved.last_seq).toBe(7);
    expect(saved.last_activity_at).not.toBeNull();
    expect(saved.usage).toEqual({ input_tokens: 11, output_tokens: 5, cache_read_tokens: 3, cache_write_tokens: 0, cost_usd: 0.5 });
    expect((await store.readGlobalRunSummary("r1")).usage).toEqual(saved.usage);
    expect((await store.listEvents(session.id, { after: 3, limit: 2 })).map((e) => e.seq)).toEqual([4, 5]);
  `);
});

test("concurrent appends from separate processes keep seq gapless and unique", async () => {
  await worker(`await store.createSession({ ...base, id: "shared" });`);
  await Promise.all(Array.from({ length: 3 }, (_, i) => worker(`
    for (let n = 0; n < 20; n++) {
      await store.appendEvents("shared", null, [
        { type: "terminal.output", text: "w${i}-" + n + "a" },
        { type: "terminal.output", text: "w${i}-" + n + "b" },
      ]);
    }
  `)));
  await worker(`
    const events = await store.listEvents("shared");
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 121 }, (_, i) => i + 1));
    // Each batch is contiguous: an "a" event is always followed by its own "b".
    for (const event of events.slice(1)) {
      if (event.payload.text.endsWith("a")) {
        expect(events[event.seq].payload.text).toBe(event.payload.text.slice(0, -1) + "b");
      }
    }
    expect((await store.getSession("shared")).last_seq).toBe(121);
  `);
});

test("forks start with session.forked and read their ancestry recursively", async () => {
  await worker(`
    const root = await store.createSession({ ...base, id: "root", harness_session_id: "h" });
    await store.appendEvents("root", null, [1, 2, 3, 4].map((n) => ({ type: "terminal.output", text: "root" + n })));
    const child = await store.forkSession("root", 3, { id: "child", title: "Child" });
    expect(child.forked_from).toEqual({ session_id: "root", seq: 3 });
    expect(child.status).toBe("suspended");
    expect(child.harness_session_id).toBeNull();
    expect(child.title).toBe("Child");
    expect((await store.listEvents("child"))[0]).toMatchObject({ seq: 1, payload: { type: "session.forked", from: { session_id: "root", seq: 3 } } });
    await store.appendEvents("child", null, [{ type: "terminal.output", text: "child2" }, { type: "terminal.output", text: "child3" }]);
    await store.forkSession("child", 2, { id: "grand" });
    await store.appendEvents("grand", null, [{ type: "terminal.output", text: "grand2" }]);
    const view = (await store.listEventsWithAncestry("grand")).map((e) => e.session_id + ":" + e.seq);
    expect(view).toEqual(["root:1", "root:2", "root:3", "child:1", "child:2", "grand:1", "grand:2"]);
    await expect(store.forkSession("root", 99)).rejects.toThrow();
  `);
});

test("environments: create, update, list, destroy", async () => {
  await worker(`
    const env = await store.createEnvironment({ project_id: "p1", kind: "docker", spec: { kind: "docker", project_id: "p1" } });
    expect(env.state).toBe("provisioning");
    expect(env.spec.idle_suspend_minutes).toBe(30);
    const ready = await store.updateEnvironment(env.id, { state: "ready", external_id: "c1", workdir: "/work" });
    expect(ready).toMatchObject({ state: "ready", external_id: "c1", workdir: "/work" });
    await store.createEnvironment({ project_id: "p2", kind: "local", spec: { kind: "local", project_id: "p2" } });
    expect(await store.listEnvironmentsByProject("p1")).toHaveLength(1);
    const gone = await store.markEnvironmentDestroyed(env.id, "boom");
    expect(gone).toMatchObject({ state: "destroyed", last_error: "boom" });
    expect(await store.listEnvironmentsByProject("p1", { includeDestroyed: false })).toEqual([]);
    expect((await store.getEnvironment(env.id)).state).toBe("destroyed");
  `);
});

test("every event carries a trace context, derived or relayed", async () => {
  await worker(`
    const session = await store.createSession(base);
    const [first, second] = await store.appendEvents(session.id, "run-1", [
      { type: "message.assistant", message_id: "m1", text: "a" },
      { type: "message.assistant", message_id: "m2", text: "b" },
    ]);
    // One trace per session, one span per event, the run's span as parent.
    expect(first.trace.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(first.trace.trace_id).toBe(store.sessionTraceId(session.id));
    expect(second.trace.trace_id).toBe(first.trace.trace_id);
    expect(first.trace.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(first.trace.span_id).not.toBe(second.trace.span_id);
    expect(first.trace.parent_span_id).toBe(store.runSpanId("run-1"));

    // Read back the same as written.
    const listed = await store.listEvents(session.id);
    expect(listed.find((e) => e.seq === first.seq).trace).toEqual(first.trace);
    expect(listed[0].trace.parent_span_id).toBeNull();

    // An event relayed from the fleet keeps the ids it came with.
    const relayed = { trace_id: "ab".repeat(16), span_id: "cd".repeat(8), parent_span_id: null };
    const [kept] = await store.appendEvents(session.id, null, [{ type: "message.assistant", message_id: "m3", text: "from a node" }], null, [relayed]);
    expect(kept.trace).toEqual(relayed);
    expect((await store.listEvents(session.id)).at(-1).trace).toEqual(relayed);
    await expect(store.appendEvents(session.id, null, [{ type: "message.assistant", message_id: "m4", text: "x" }], null, [{ trace_id: "nope", span_id: "x" }])).rejects.toThrow();
  `);
});
