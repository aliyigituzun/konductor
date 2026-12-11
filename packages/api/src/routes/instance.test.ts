import { afterEach, beforeEach, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Instance info, server setup, and CLI token minting. Each scenario runs in a child
 * with its own KONDUCTOR_HOME; `call` keeps a one-cookie jar and lets a scenario
 * set request headers (Host, forwarding, peer) to simulate where a request came from.
 */

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-instance-api-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const STORE = fileURLToPath(new URL("../../../store/src/index.ts", import.meta.url));
const API = fileURLToPath(new URL("../index.ts", import.meta.url));

async function worker(code: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(STORE)};
    import { createApiRouter } from ${JSON.stringify(API)};
    import { expect } from "bun:test";
    const router = createApiRouter();
    let cookie = "";
    const call = async (method, url, body, extra = {}) => {
      const headers = { ...(cookie ? { cookie } : {}), ...extra };
      const res = await router.handle(new Request(url, {
        method,
        ...(body === undefined ? { headers } : { body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } }),
      }));
      if (!res) throw new Error("No route for " + method + " " + url);
      const setCookie = res.headers.getSetCookie();
      if (setCookie.length) cookie = setCookie[0].split(";")[0];
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, json };
    };
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("instance info is public and starts local and unconfigured", async () => {
  await worker(`
    const info = await call("GET", "http://localhost/api/instance");
    expect(info.status).toBe(200);
    expect(info.json).toMatchObject({ mode: "local", public_url: null, configured: false, authentication_enabled: false, mcp_url: null });
  `);
});

test("setup is refused from a non-loopback or proxied request before configuration", async () => {
  await worker(`
    const remote = await call("POST", "http://k.example.com/api/instance/setup", { public_url: "https://k.example.com" });
    expect(remote.status).toBe(403);
    const proxied = await call("POST", "http://localhost/api/instance/setup", {}, { "x-forwarded-for": "203.0.113.4" });
    expect(proxied.status).toBe(403);
    const peer = await call("POST", "http://localhost/api/instance/setup", {}, { "x-konductor-peer-address": "203.0.113.4" });
    expect(peer.status).toBe(403);
    expect(store.isInstanceConfigured()).toBe(false);
  `);
});

test("loopback setup configures the server, signs the admin in, and locks setup afterwards", async () => {
  await worker(`
    const setup = await call("POST", "http://127.0.0.1/api/instance/setup", {
      public_url: "https://k.example.com/", bind_host: "0.0.0.0", bind_port: 4096, tls: "terminated_upstream",
      admin: { email: "admin@example.com", display_name: "Admin", password: "correct horse battery" },
      default_environment: "worktree", credentials: { e2b: "e2b_value" },
      features: { asset_manager_enabled: false, docs_manager_enabled: true, customer_endpoint_enabled: false },
    }, { "x-konductor-peer-address": "127.0.0.1" });
    expect(setup.status).toBe(200);
    expect(setup.json.instance).toMatchObject({ mode: "server", public_url: "https://k.example.com", configured: true, authentication_enabled: true, mcp_url: "https://k.example.com/mcp" });
    expect(JSON.stringify(setup.json).includes("e2b_value")).toBe(false);
    expect(cookie.startsWith("konductor_session=")).toBe(true);

    const session = await call("GET", "http://127.0.0.1/api/auth/session");
    expect(session.json.principal.user.email).toBe("admin@example.com");
    const state = await store.readConfigurationState("host", "local");
    expect(state.settings.features.asset_manager_enabled).toBe(false);

    // The signed-in admin may re-run setup; an anonymous loopback caller may not.
    const again = await call("POST", "http://127.0.0.1/api/instance/setup", { bind_port: 4100 });
    expect(again.status).toBe(200);
    cookie = "";
    const anonymous = await call("POST", "http://127.0.0.1/api/instance/setup", { bind_port: 4200 });
    expect(anonymous.status).toBe(403);
    expect(store.readInstanceSettings().bind_port).toBe(4100);
  `);
});

test("cli-token needs a session and mints an external token over registered projects", async () => {
  await worker(`
    await store.upsertProject({
      id: "demo", name: "Demo", repo_path: "/tmp/demo", last_sync: null,
      status_path: "", telemetry_path: "", history_dir: "", initialized_at: new Date().toISOString(),
    });
    await store.applyServerSetup({
      public_url: "https://k.example.com",
      admin: { email: "admin@example.com", display_name: "Admin", password: "correct horse battery" },
    });
    const anonymous = await call("POST", "http://k.example.com/api/auth/cli-token", {});
    expect(anonymous.status).toBe(401);
    const login = await call("POST", "http://k.example.com/api/auth/login", { email: "admin@example.com", password: "correct horse battery" });
    expect(login.status).toBe(200);
    const minted = await call("POST", "http://k.example.com/api/auth/cli-token", { name: "laptop" });
    expect(minted.status).toBe(201);
    expect(minted.json.token.startsWith("knd_ext_")).toBe(true);
    expect(minted.json.record.grants[0]).toMatchObject({ project_id: "demo", role: "administrator" });
    expect(minted.json.default_project_id).toBe("demo");
    const authenticated = await store.authenticateAccessToken(minted.json.token, "demo");
    expect(authenticated.kind).toBe("external");
  `);
});

test("SSH access is saved for the host only, validated, cleared with null, and kept out of public info", async () => {
  await worker(`
    const url = "http://localhost/api/config/host/local/ssh";
    const saved = await call("PUT", url, { ssh: { host: "agent-host", user: "dev", port: 2222 } });
    expect(saved.status).toBe(200);
    expect(saved.json.settings.instance.ssh_access).toEqual({ host: "agent-host", user: "dev", port: 2222, container: null });
    expect(JSON.stringify((await call("GET", "http://localhost/api/instance")).json)).not.toContain("agent-host");
    const bad = await call("PUT", url, { ssh: { host: "-oProxyCommand=id" } });
    expect(bad.json.code).toBe("SSH_SETTINGS_INVALID");
    expect(store.readInstanceSettings().ssh_access.host).toBe("agent-host");
    const scoped = await call("PUT", "http://localhost/api/config/project_space/personal/ssh", { ssh: null });
    expect(scoped.json.code).toBe("SSH_SCOPE_INVALID");
    expect((await call("PUT", url, { ssh: null })).status).toBe(200);
    expect(store.readInstanceSettings().ssh_access).toBeNull();
    expect((await call("PUT", url, {})).json.code).toBe("SSH_SETTINGS_INVALID");
  `);
});
