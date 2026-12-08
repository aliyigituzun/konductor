import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBind } from "./start.js";

/**
 * `konductor start` / `stop` as an operator runs them: each invocation is a child
 * process against a throwaway KONDUCTOR_HOME, with a fake dashboard app whose `dev`
 * script just stays alive, so dev mode is exercised without Vite.
 */

const CLI = fileURLToPath(new URL("../index.ts", import.meta.url));

let root: string;
let home: string;
let web: string;

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = server.port!;
  server.stop(true);
  return port;
}

async function konductor(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "run", CLI, ...args], {
    cwd: root,
    env: { ...process.env, KONDUCTOR_HOME: home, KONDUCTOR_WEB_DIR: web, NO_COLOR: "1", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "konductor-start-"));
  home = join(root, "home");
  web = join(root, "web");
  await mkdir(join(web, "src"), { recursive: true });
  await writeFile(join(web, "package.json"), JSON.stringify({
    name: "fake-web", private: true, scripts: { dev: "bun -e \"setInterval(() => {}, 1000)\"" },
  }));
  await writeFile(join(web, "src", "main.ts"), "export {};\n");
});

afterEach(async () => {
  await konductor(["stop"]).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const pidAlive = async (file: string) => {
  if (!existsSync(file)) return false;
  const pid = Number.parseInt(await readFile(file, "utf-8"), 10);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("konductor start", () => {
  test("--headless starts only the host, and stop clears it", async () => {
    const port = await freePort();
    const started = await konductor(["start", "--headless", "--no-open", "--port", String(port)]);
    expect(started.code, started.err).toBe(0);
    expect(started.out).toContain(`/mcp`);
    expect(await pidAlive(join(home, "host", "host.pid"))).toBe(true);
    expect(existsSync(join(home, "dashboard.pid"))).toBe(false);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);

    const status = await konductor(["start", "--status"]);
    expect(status.out).toContain("running");

    const stopped = await konductor(["stop"]);
    expect(stopped.code, stopped.err).toBe(0);
    expect(existsSync(join(home, "host", "host.pid"))).toBe(false);
  }, 30_000);

  test("dev mode writes both pid files; stop clears both", async () => {
    const port = await freePort();
    const started = await konductor(["start", "--no-open", "--port", String(port)]);
    expect(started.code, started.err).toBe(0);
    expect(started.out).toContain("Dashboard dev server started");
    expect(await pidAlive(join(home, "host", "host.pid"))).toBe(true);
    expect(await pidAlive(join(home, "dashboard.pid"))).toBe(true);

    const stopped = await konductor(["stop"]);
    expect(stopped.code, stopped.err).toBe(0);
    expect(existsSync(join(home, "host", "host.pid"))).toBe(false);
    expect(existsSync(join(home, "dashboard.pid"))).toBe(false);
  }, 30_000);

  test("refuses a non-loopback bind while authentication is off, and says why", async () => {
    const result = await konductor(["start", "--headless", "--no-open", "--bind", "0.0.0.0", "--port", String(await freePort())]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("Authentication is not enabled");
    expect(existsSync(join(home, "host", "host.pid"))).toBe(false);
  }, 30_000);

  test("old commands still work and print a deprecation line", async () => {
    const result = await konductor(["host", "status"]);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toContain("deprecated");
    expect(result.out).toContain("stopped");
  });
});

describe("checkBind", () => {
  const base = { authenticationEnabled: false, guardAvailable: true, tls: "none" as const, tlsEnv: undefined };

  test("loopback needs nothing", () => {
    expect(checkBind({ ...base, bindHost: "127.0.0.1" })).toEqual({ ok: true, problems: [], warnings: [] });
  });

  test("non-loopback needs authentication and warns without TLS termination", () => {
    const refused = checkBind({ ...base, bindHost: "0.0.0.0" });
    expect(refused.ok).toBe(false);
    expect(refused.problems[0]).toContain("Authentication");
    const allowed = checkBind({ ...base, bindHost: "0.0.0.0", authenticationEnabled: true });
    expect(allowed.ok).toBe(true);
    expect(allowed.warnings.join(" ")).toContain("TLS");
    expect(checkBind({ ...base, bindHost: "0.0.0.0", authenticationEnabled: true, tlsEnv: "1" }).warnings).toEqual([]);
  });
});

describe("konductor mcp config", () => {
  test("prints per-adapter blocks for a host URL without any token", async () => {
    const result = await konductor(["mcp", "config", "--host", "https://k.example.com", "--project", "demo"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("MCP endpoint: https://k.example.com/mcp?project=demo");
    expect(result.out).toContain('"type": "http"');
    expect(result.out).toContain("[mcp_servers.konductor]");
    expect(result.out).toContain("konductor mcp serve --host https://k.example.com --project demo");
  });
});
