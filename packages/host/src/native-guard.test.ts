import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeGuardRequired } from "./guard-policy.js";
import { nativeRoute } from "./native-guard.js";

/**
 * The native CLI routes on a guarded host. `KONDUCTOR_HOST_GUARD=1` turns the guard
 * on for a loopback test daemon, standing in for server mode or a non-loopback bind.
 * Seeding runs in a child against the daemon's KONDUCTOR_HOME.
 */

const SERVER = fileURLToPath(new URL("./server.ts", import.meta.url));

let root: string;
let home: string;
let base: string;
let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
let seeded: { reader: string; other: string; hostLocal: string };

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = server.port!;
  server.stop(true);
  return port;
}

async function inHome(code: string): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(new URL("../../store/src/index.ts", import.meta.url).href)};
    const root = ${JSON.stringify(root)};
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const [code_, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code_ !== 0) throw new Error(err);
  return out.trim();
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-guard-"));
  home = join(root, "home");
  for (const id of ["demo", "other"]) await mkdir(join(root, id), { recursive: true });
  const out = await inHome(`
    for (const id of ["demo", "other"]) {
      const repo = root + "/" + id;
      await store.writeConfig(repo, store.normalizeConfig({ project_id: id, project_name: id }));
      const paths = store.repoLocal(repo);
      await store.upsertProject({ id, name: id, repo_path: repo, last_sync: null, active_run_count: 0, status_path: paths.currentStatus,
        telemetry_path: paths.latestTelemetry, history_dir: paths.historyDir, initialized_at: new Date().toISOString() });
    }
    const reader = await store.createAccessToken({ kind: "external", name: "Reader", created_by: "t", grants: [{ project_id: "demo", role: "observer" }] });
    const other = await store.createAccessToken({ kind: "external", name: "Other", created_by: "t", grants: [{ project_id: "other", role: "operator" }] });
    console.log(JSON.stringify({ reader: reader.token, other: other.token }));
  `);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  proc = Bun.spawn([process.execPath, "run", SERVER], {
    env: { ...process.env, KONDUCTOR_HOME: home, KONDUCTOR_HOST_PORT: String(port), KONDUCTOR_HOST_GUARD: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(200) })).ok) break;
    } catch {
      await Bun.sleep(100);
    }
  }
  const hostLocal = await inHome(`console.log(await store.readSecret("host/host-local.key"));`);
  seeded = { ...JSON.parse(out), hostLocal };
}, 30_000);

afterAll(async () => {
  proc?.kill();
  await proc?.exited;
  await rm(root, { recursive: true, force: true });
});

describe("guard policy", () => {
  test("a loopback local host stays open; non-loopback and server mode with auth are guarded", () => {
    expect(nativeGuardRequired({ bindHost: "127.0.0.1", mode: "local", authenticationEnabled: true })).toBe(false);
    expect(nativeGuardRequired({ bindHost: "127.0.0.1", mode: "server", authenticationEnabled: false })).toBe(false);
    expect(nativeGuardRequired({ bindHost: "127.0.0.1", mode: "server", authenticationEnabled: true })).toBe(true);
    expect(nativeGuardRequired({ bindHost: "0.0.0.0", mode: "local", authenticationEnabled: false })).toBe(true);
    expect(nativeGuardRequired({ bindHost: "0.0.0.0", mode: "local", authenticationEnabled: false, force: "0" })).toBe(true);
  });

  test("classifies native routes and leaves other surfaces alone", () => {
    expect(nativeRoute("POST", "/projects/demo/runs")).toMatchObject({ target: { kind: "project", id: "demo" }, permission: "runs.launch" });
    expect(nativeRoute("POST", "/agents/fix/send")?.permission).toBe("runs.message");
    expect(nativeRoute("POST", "/runs/r1/stop")?.permission).toBe("runs.stop");
    expect(nativeRoute("GET", "/api/projects")).toBeNull();
    expect(nativeRoute("POST", "/mcp")).toBeNull();
    expect(nativeRoute("GET", "/assets/index.js")).toBeNull();
  });
});

describe("guarded native routes", () => {
  test("refuse an anonymous caller, but health still answers liveness", async () => {
    const agents = await fetch(`${base}/agents`);
    expect(agents.status).toBe(401);
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
  });

  test("accept the host-local key that same-machine processes read", async () => {
    const response = await fetch(`${base}/agents`, { headers: { "x-konductor-host-local": seeded.hostLocal } });
    expect(response.status).toBe(200);
    const health = await (await fetch(`${base}/health`, { headers: { "x-konductor-host-local": seeded.hostLocal } })).json() as { host_id?: string };
    expect(health.host_id).toBeTruthy();
    const wrong = await fetch(`${base}/agents`, { headers: { "x-konductor-host-local": "nope" } });
    expect(wrong.status).toBe(401);
  });

  test("accept a token only for its own project and capability", async () => {
    const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
    expect((await fetch(`${base}/projects/demo/agents`, { headers: bearer(seeded.reader) })).status).toBe(200);
    expect((await fetch(`${base}/projects/demo/agents`, { headers: bearer(seeded.other) })).status).toBe(403);
    const launch = await fetch(`${base}/projects/demo/runs`, { method: "POST", headers: bearer(seeded.reader), body: "{}" });
    expect(launch.status).toBe(403);
  });

  test("a client-supplied peer address is replaced by the socket's", async () => {
    // Setup is loopback-only; a spoofed public peer header must not be what decides.
    const response = await fetch(`${base}/api/instance/setup`, {
      method: "POST",
      headers: { "x-konductor-peer-address": "203.0.113.9", "Content-Type": "application/json" },
      body: JSON.stringify({ public_url: 5 }),
    });
    expect(response.status).not.toBe(403);
  });
});
