import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Smoke test of `konductor session|memory|env` against a stub host reached as a
 * remote, so no daemon or harness is needed. The stub records every request; the
 * checks cover paths, bearer auth, bodies, and the terse output.
 */

const CLI = fileURLToPath(new URL("./index.ts", import.meta.url));
const STORE = new URL("../../store/src/index.ts", import.meta.url).href;
let root: string;
let home: string;
let server: ReturnType<typeof Bun.serve>;
const seen: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];

const session = { id: "ses_1", title: "Fix login", status: "idle", transport: "claude_agent_sdk", updated_at: new Date().toISOString(), usage: { input_tokens: 12, output_tokens: 3, cost_usd: null }, active_run_id: null };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-cli-session-"));
  home = join(root, "home");
  await mkdir(home);
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      seen.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.get("authorization"), body: text ? JSON.parse(text) : null });
      const p = url.pathname;
      if (p === "/projects/demo/sessions") return Response.json([session]);
      if (p === "/sessions/ses_1") {
        return Response.json({
          session, runs: [{ id: "run-1", run_kind: "launch", transport: "claude_agent_sdk", status: "running" }],
          environment: { id: "env_1", kind: "local", state: "ready" }, capabilities: null,
          pending_permissions: [{ request_id: "r1", summary: "Run ls", seq: 4 }],
        });
      }
      if (p === "/sessions/ses_1/events") {
        return Response.json([
          { seq: 1, payload: { type: "message.user", text: "hello", author: "op" } },
          { seq: 2, payload: { type: "message.delta", message_id: "m", text: "hi" } },
          { seq: 3, payload: { type: "message.assistant", message_id: "m", text: "hi there" } },
        ]);
      }
      if (p.startsWith("/sessions/ses_1/")) return Response.json({ ...session, id: p.endsWith("/fork") ? "ses_2" : "ses_1" });
      if (p === "/sessions/ses_bad/messages") return Response.json({ error: "Session ses_bad not found.", code: "SESSION_NOT_FOUND" }, { status: 404 });
      if (p === "/projects/demo/memory") {
        if (req.method === "POST") return Response.json({ id: "mem_1" }, { status: 201 });
        return Response.json([{ id: "mem_1", kind: "gotcha", title: "Port", body: "5173", pinned: true, status: "active", tags: [] }]);
      }
      if (p === "/projects/demo/memory/mem_1") return Response.json({ id: "mem_1", pinned: false });
      if (p === "/projects/demo/memory/consolidate") return Response.json({ digest: { version: 2 }, archived: 1, merged: 0, session_id: null });
      if (p === "/environments/providers") return Response.json([{ kind: "local", available: true }, { kind: "e2b", available: false, reason: "No API key." }]);
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });
  const seed = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(STORE)};
    await store.addRemote({ name: "team", url: "http://127.0.0.1:${server.port}", token: "knd_ext_test", default_project_id: "demo" });
  `], { env: { ...process.env, KONDUCTOR_HOME: home }, stderr: "pipe" });
  if ((await seed.exited) !== 0) throw new Error(await new Response(seed.stderr).text());
});

afterAll(async () => {
  server.stop(true);
  await rm(root, { recursive: true, force: true });
});

async function konductor(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, "run", CLI, ...args, "--remote", "team"], {
    cwd: root,
    env: { ...process.env, KONDUCTOR_HOME: home, NO_COLOR: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
  return { code, out: strip(out), err: strip(err) };
}

test("session commands reach the remote with its bearer token", async () => {
  const list = await konductor("session", "list");
  expect(list.code, list.err).toBe(0);
  expect(list.out).toContain("ses_1");
  expect(list.out).toContain("Fix login");

  const show = await konductor("session", "show", "ses_1");
  expect(show.out).toContain("run-1 launch claude_agent_sdk running");
  expect(show.out).toContain("Run ls");

  const tail = await konductor("session", "tail", "ses_1");
  expect(tail.out).toContain("hello");
  expect(tail.out).toContain("hi there");
  // Deltas are not printed; the assembled message is.
  expect(tail.out.split("\n").filter((line) => line.includes("hi")).length).toBe(1);

  expect((await konductor("session", "send", "ses_1", "keep", "going")).out).toContain("sent");
  expect((await konductor("session", "resume", "ses_1", "--prompt", "next")).out).toContain("resumed");
  expect((await konductor("session", "fork", "ses_1", "--seq", "3", "--no-start")).out).toContain("forked ses_2");
  expect((await konductor("session", "handback", "ses_1")).out).toContain("handed back");
  expect((await konductor("session", "stop", "ses_1")).out).toContain("stopped");
  expect((await konductor("session", "archive", "ses_1")).out).toContain("archived");

  const bad = await konductor("session", "send", "ses_bad", "hi");
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("Session ses_bad not found.");

  const byPath = Object.fromEntries(seen.map((entry) => [`${entry.method} ${entry.path.split("?")[0]}`, entry]));
  expect(byPath["POST /sessions/ses_1/messages"]!.body).toEqual({ text: "keep going" });
  expect(byPath["POST /sessions/ses_1/resume"]!.body).toEqual({ prompt: "next" });
  expect(byPath["POST /sessions/ses_1/fork"]!.body).toMatchObject({ seq: 3, start: false });
  expect(seen.every((entry) => entry.auth === "Bearer knd_ext_test")).toBe(true);
}, 60_000);

test("memory and env commands", async () => {
  expect((await konductor("memory", "list")).out).toContain("pinned gotcha");
  expect((await konductor("memory", "add", "--kind", "fact", "--title", "Stack", "--body", "Bun", "--tags", "a,b")).out).toContain("mem_1");
  expect(seen.find((entry) => entry.method === "POST" && entry.path === "/projects/demo/memory")!.body).toEqual({ kind: "fact", title: "Stack", body: "Bun", tags: ["a", "b"] });
  expect((await konductor("memory", "pin", "mem_1", "--off")).code).toBe(0);
  expect(seen.find((entry) => entry.method === "PATCH")!.body).toEqual({ pinned: false });
  expect((await konductor("memory", "consolidate")).out).toContain("expired 1, merged 0; digest v2");
  const providers = await konductor("env", "providers");
  expect(providers.out).toContain("e2b");
  expect(providers.out).toContain("No API key.");
}, 60_000);
