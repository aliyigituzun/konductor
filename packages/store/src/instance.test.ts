import { afterEach, beforeEach, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-instance-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const STORE_INDEX = fileURLToPath(new URL("./index.ts", import.meta.url));

// Instance settings and remotes are global state: every case runs in a child with
// its own KONDUCTOR_HOME so the developer's home is never touched.
async function worker(code: string, env: Record<string, string> = {}): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(STORE_INDEX)};
    import { expect } from "bun:test";
    import { statSync, readFileSync } from "node:fs";
    const home = ${JSON.stringify(join(dir, "home"))};
    ${code}
  `], { env: { ...process.env, KONDUCTOR_REMOTE: "", ...env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("instance settings default to local and merge patches", async () => {
  await worker(`
    const initial = store.readInstanceSettings();
    expect(initial.mode).toBe("local");
    expect(initial.bind_host).toBe("127.0.0.1");
    expect(store.isInstanceConfigured()).toBe(false);
    store.writeInstanceSettings({ public_url: "https://k.example.com" });
    const next = store.writeInstanceSettings({ bind_port: 4096 });
    expect(next.public_url).toBe("https://k.example.com");
    expect(next.bind_port).toBe(4096);
    expect(() => store.writeInstanceSettings({ public_url: "not a url" })).toThrow();
    const state = await store.readConfigurationState("host", "local");
    expect(state.settings.instance.bind_port).toBe(4096);
  `);
});

test("server setup without an admin stays loopback-only", async () => {
  await worker(`
    const result = await store.applyServerSetup({
      public_url: "https://k.example.com", bind_host: "0.0.0.0", bind_port: 4096,
      default_environment: "docker", credentials: { e2b: "e2b_secret_value" },
    });
    expect(result.loopback_only).toBe(true);
    expect(result.settings.bind_host).toBe("127.0.0.1");
    expect(result.settings.mode).toBe("server");
    expect(result.settings.configured_at).not.toBeNull();
    expect(store.isInstanceConfigured()).toBe(true);
    const environments = store.readEnvironmentProviderSettings();
    expect(environments.default_kind).toBe("docker");
    expect(environments.e2b.api_key_secret_ref).toBe("host/e2b-api-key");
    expect(await store.readSecret("host/e2b-api-key")).toBe("e2b_secret_value");
    expect(statSync(home + "/secrets/host/e2b-api-key").mode & 0o777).toBe(0o600);
    const body = JSON.stringify(await store.readConfigurationState("host", "local"));
    expect(body.includes("e2b_secret_value")).toBe(false);
  `);
});

test("server setup with an admin enables auth and is idempotent", async () => {
  await worker(`
    const admin = { email: "Admin@Example.com", display_name: "Admin", password: "correct horse battery" };
    const first = await store.applyServerSetup({ public_url: "https://k.example.com", bind_host: "0.0.0.0", admin });
    expect(first.admin_created).toBe(true);
    expect(first.authentication_enabled).toBe(true);
    expect(first.settings.bind_host).toBe("0.0.0.0");
    const second = await store.applyServerSetup({ admin });
    expect(second.admin_created).toBe(false);
    expect(second.settings.public_url).toBe("https://k.example.com");
    const state = await store.readConfigurationState("host", "local");
    expect(state.users.length).toBe(1);
    expect(state.users[0].role).toBe("admin");
    expect(await store.isAuthenticationRequired()).toBe(true);
  `);
});

test("remotes store tokens out of band and resolve by name, env, or current", async () => {
  await worker(`
    expect(await store.resolveRemote()).toBeNull();
    await store.addRemote({ name: "team", url: "https://k.example.com/", token: "knd_ext_aaa" });
    await store.addRemote({ name: "other", url: "https://o.example.com", token: "knd_ext_bbb" });
    const listed = await store.listRemotes();
    expect(listed.current).toBe("team");
    expect(listed.remotes.map((r) => r.name)).toEqual(["team", "other"]);
    expect(readFileSync(home + "/remotes.json", "utf-8").includes("knd_ext_aaa")).toBe(false);
    expect(statSync(home + "/secrets/remotes/team").mode & 0o777).toBe(0o600);
    expect(await store.resolveRemote()).toEqual({ name: "team", url: "https://k.example.com", token: "knd_ext_aaa", agent_token: "knd_ext_aaa", default_project_id: null });
    expect((await store.resolveRemote("other")).token).toBe("knd_ext_bbb");
    await store.useRemote("other");
    expect((await store.resolveRemote()).name).toBe("other");
    await expect(store.resolveRemote("missing")).rejects.toThrow();
    expect(await store.removeRemote("other")).toBe(true);
    expect((await store.listRemotes()).current).toBeNull();
    expect(await store.readSecret("remotes/other")).toBeNull();
    expect(await store.resolveRemote()).toBeNull();
  `);
  await worker(`
    await store.addRemote({ name: "team", url: "https://k.example.com", token: "knd_ext_aaa" });
    expect((await store.resolveRemote()).name).toBe("team");
  `, { KONDUCTOR_REMOTE: "team" });
});

test("secret refs reject traversal", async () => {
  await worker(`
    await expect(store.readSecret("host/../root.key")).resolves.toBeNull();
    await expect(store.writeSecret("../x", "v")).rejects.toThrow();
  `);
});
