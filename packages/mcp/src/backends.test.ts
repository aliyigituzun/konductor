import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { RemoteBackend } from "./backend-remote.js";
import { TokenBucketLimiter } from "./rate-limit.js";
import { mcpConfigBlocks, mcpEndpoint } from "./config-blocks.js";
import { runBackendContract } from "./test/contract.js";

/**
 * Backend contract and host agent surfaces.
 *
 * The store binds KONDUCTOR_HOME at import time, so everything touching it runs in
 * child processes against one throwaway home: seeding, the LocalBackend contract run,
 * revocation, and a real host daemon. RemoteBackend and the MCP HTTP client run here,
 * since they only speak HTTP.
 */

const SEED = fileURLToPath(new URL("./test/seed.worker.ts", import.meta.url));
const REVOKE = fileURLToPath(new URL("./test/revoke.worker.ts", import.meta.url));
const LOCAL = fileURLToPath(new URL("./test/local-contract.worker.ts", import.meta.url));
const HOST = fileURLToPath(new URL("../../host/src/server.ts", import.meta.url));

let root: string;
let home: string;
let base: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let seeded: Json;
let host: Bun.Subprocess<"ignore", "pipe", "pipe">;

async function child(script: string, args: string[]): Promise<string> {
  const proc = Bun.spawn([process.execPath, "run", script, ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, KONDUCTOR_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`${script} failed: ${err}`);
  return out.trim().split("\n").at(-1)!;
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = server.port!;
  server.stop(true);
  return port;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-mcp-"));
  home = join(root, "home");
  seeded = JSON.parse(await child(SEED, [root]));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  host = Bun.spawn([process.execPath, "run", HOST], {
    env: { ...process.env, KONDUCTOR_HOME: home, KONDUCTOR_HOST_PORT: String(port), KONDUCTOR_HOST_ID: "mcp-test" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(200) })).ok) return;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error("host did not start: " + await new Response(host.stderr).text());
}, 30_000);

afterAll(async () => {
  host?.kill();
  await host?.exited;
  await rm(root, { recursive: true, force: true });
});

describe("backend contract", () => {
  test("LocalBackend and RemoteBackend answer the same tool calls the same way", async () => {
    const local = JSON.parse(await child(LOCAL, [seeded.alpha_repo, "alpha", seeded.alpha]));
    const remoteBackend = await RemoteBackend.connect({ url: base, token: seeded.beta, projectId: null });
    expect(remoteBackend.projectId()).toBe("beta");
    const remote = await runBackendContract(remoteBackend, "beta");
    expect(remote).toEqual(local);
    // Spot-check the summary itself, so equal-but-broken cannot pass.
    expect(local.tools).toContain("write_status");
    expect(local.tools).toContain("memory_search");
    expect(local.update).toEqual({ error: false, success: true, has_id: true });
    expect(local.missing_message).toBe('{"error":"Missing message field"}');
    expect(local.todo).toEqual([false, "ship-remote", "todo"]);
    expect(local.closed).toEqual([false, "done"]);
    // A to-do that needs a manual check stops at awaiting_check, with notes, and keeps its flag.
    expect(local.manual_check).toEqual([true, true, true, false, "awaiting_check", "Look at the login page on mobile."]);
    expect(local.decision).toEqual([false, ["alpha", "beta"]]);
    expect(local.resolved).toEqual([false, "resolved", "beta"]);
    expect(local.written).toEqual([false, true, true]);
    expect(local.invalid).toEqual([true, "Validation failed"]);
    expect(local.assets).toEqual([true, "Asset management is not enabled for this project."]);
    // Contributors write and search memory; forgetting needs memory.manage (operators).
    expect(local.memory).toEqual([false, "Remote works", 1, true]);
    expect(local.unknown).toEqual([true, '{"error":"Unknown tool: no_such_tool"}']);
    // Only what a brief lacks: no config, no pack text, no selected work.
    expect(local.context_keys).toEqual(["asset_context", "important_paths", "open_decisions", "project", "prompt_packs", "run_context"]);
    expect(local.tools).toContain("get_prompt_pack");
    expect(local.pack).toEqual([true, "Prompt pack no-such-pack not found"]);
    expect(local.run_context).toMatchObject({ run_id: null, profile_id: null, source: "cli" });
  }, 30_000);
});

describe("agent API", () => {
  const auth = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

  test("requires a bearer token and the project grant", async () => {
    expect((await fetch(`${base}/agent/v1/projects/beta/status`)).status).toBe(401);
    expect((await fetch(`${base}/agent/v1/projects/alpha/status`, { headers: auth(seeded.beta) })).status).toBe(403);
    const observerWrite = await fetch(`${base}/agent/v1/projects/beta/updates`, {
      method: "POST", headers: auth(seeded.observer), body: JSON.stringify({ message: "nope" }),
    });
    expect(observerWrite.status).toBe(403);
  });

  test("a multi-project token must name its project", async () => {
    const response = await fetch(`${base}/agent/v1/session`, { headers: auth(seeded.multi) });
    expect(response.status).toBe(400);
    expect(((await response.json()) as Json).code).toBe("PROJECT_REQUIRED");
    const named = await fetch(`${base}/agent/v1/session?project=alpha`, { headers: auth(seeded.multi) });
    expect(((await named.json()) as Json).project_id).toBe("alpha");
  });

  test("run context comes from the token, never from request headers", async () => {
    const response = await fetch(`${base}/agent/v1/projects/beta/updates`, {
      method: "POST",
      headers: { ...auth(seeded.second), "X-Konductor-Run-Id": "spoofed-run", "KONDUCTOR_RUN_ID": "spoofed-run" },
      body: JSON.stringify({ message: "header spoof", run_id: "spoofed-run", profile_id: "spoofed" }),
    });
    expect(response.status).toBe(201);
    const status = await (await fetch(`${base}/agent/v1/projects/beta/status`, { headers: auth(seeded.second) })).json() as Json;
    const entry = status.current.recent_updates.find((update: { message: string }) => update.message === "header spoof");
    expect(entry).toMatchObject({ run_id: null, profile_id: null, agent: "Second agent" });
  });

  test("a revoked token is denied mid-session", async () => {
    const backend = await RemoteBackend.connect({ url: base, token: seeded.revocable, projectId: "beta" });
    const ctx = await backend.authorize({ name: "get_run_context", permission: "project.read", assets: false, local: true });
    await backend.writeUpdate({ message: "before revoke" }, ctx);
    await child(REVOKE, [seeded.ids["Revocable agent"]]);
    await expect(backend.writeUpdate({ message: "after revoke" }, ctx)).rejects.toThrow("revoked");
    await expect(backend.authorize({ name: "get_run_context", permission: "project.read", assets: false, local: true }))
      .rejects.toThrow("revoked");
  }, 15_000);

  test("caps request bodies", async () => {
    const response = await fetch(`${base}/agent/v1/projects/beta/updates`, {
      method: "POST", headers: auth(seeded.second), body: JSON.stringify({ message: "x".repeat(1024 * 1024 + 10) }),
    });
    expect(response.status).toBe(413);
  });
});

describe("Streamable HTTP /mcp", () => {
  test("lists tools and writes an update; another bearer cannot reuse the session; revocation ends it", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${seeded.mcp}` } },
    });
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await client.connect(transport as unknown as Transport);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain("write_update");
    const written = await client.callTool({ name: "write_update", arguments: { message: "over http" } });
    expect(written.isError ?? false).toBe(false);
    const sessionId = transport.sessionId!;
    expect(sessionId).toBeTruthy();

    const hijack = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${seeded.mcp_other}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
    });
    expect(hijack.status).toBe(403);

    await child(REVOKE, [seeded.ids["MCP agent"]]);
    const after = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${seeded.mcp}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/list", params: {} }),
    });
    expect(after.status).toBe(401);
    await client.close().catch(() => {});
  }, 20_000);
});

describe("rate limit", () => {
  test("token bucket refills over time and separates reads from writes", () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(2, () => now);
    expect(limiter.take("t", "status.write").allowed).toBe(true);
    expect(limiter.take("t", "status.write").allowed).toBe(true);
    const denied = limiter.take("t", "status.write");
    expect(denied.allowed).toBe(false);
    expect(limiter.take("t", "status.read").allowed).toBe(true);
    expect(limiter.take("other", "status.write").allowed).toBe(true);
    now += 30_000;
    expect(limiter.take("t", "status.write").allowed).toBe(true);
  });
});

describe("mcp config blocks", () => {
  test("prints one block per adapter with the token referenced from the environment", () => {
    const endpoint = mcpEndpoint("https://k.example.com/", "beta");
    expect(endpoint).toBe("https://k.example.com/mcp?project=beta");
    const blocks = mcpConfigBlocks({ endpoint, stdioArgs: ["--remote", "team"] });
    expect(blocks.map((block) => block.adapter)).toEqual(["claude_code", "codex", "gemini", "opencode", "stdio"]);
    expect(JSON.parse(blocks[0]!.text).mcpServers.konductor).toEqual({
      type: "http", url: endpoint, headers: { Authorization: "Bearer ${KONDUCTOR_ACCESS_TOKEN}" },
    });
    expect(blocks[1]!.text).toContain('bearer_token_env_var = "KONDUCTOR_ACCESS_TOKEN"');
    expect(blocks.every((block) => !block.text.includes("knd_"))).toBe(true);
    expect(blocks[4]!.text).toBe("konductor mcp serve --remote team");
  });
});
