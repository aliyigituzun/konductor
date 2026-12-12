import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeConfig } from "./config.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "konductor-modules-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const baseConfig = {
  schema_version: "0.3.0", project_id: "p1", project_name: "P1", repo_root: ".", default_branch: "main",
};

// Module state lives in the global database: run in a child with its own KONDUCTOR_HOME.
async function worker(code: string): Promise<void> {
  await mkdir(join(dir, ".konductor"), { recursive: true });
  const child = Bun.spawn([process.execPath, "-e", `
    import * as store from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    import { expect } from "bun:test";
    const repo = ${JSON.stringify(dir)};
    ${code}
  `], { env: { ...process.env, KONDUCTOR_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
}

test("an old configuration keeps the areas it had", () => {
  const config = normalizeConfig({ ...baseConfig, features: { wiki_enabled: false } });
  expect(config.modules?.wiki?.enabled).toBe(false);
  expect(config.modules?.assets?.enabled).toBe(true);
  expect(config.modules?.previews?.enabled).toBe(true);
  expect(config.modules?.memory?.enabled).toBe(true);
  expect(config.modules?.usage?.enabled).toBe(true);
  expect(config.modules?.github?.enabled).toBe(false);
});

test("a linked GitHub repository keeps the GitHub module on", () => {
  const config = normalizeConfig({ ...baseConfig, github: { repo: "o/r" } });
  expect(config.modules?.github?.enabled).toBe(true);
});

test("once modules are written they win over the old switches", () => {
  const config = normalizeConfig({
    ...baseConfig,
    features: { wiki_enabled: true, assets_enabled: true, reviews_enabled: true },
    modules: { wiki: { enabled: false, settings: {} } },
  });
  expect(config.modules?.wiki?.enabled).toBe(false);
  // Unmentioned modules take their defaults: Assets is off for a project that has modules.
  expect(config.modules?.assets?.enabled).toBe(false);
  expect(config.modules?.memory?.enabled).toBe(true);
  // Older readers see the same thing through `features`.
  expect(config.features).toEqual({ wiki_enabled: false, assets_enabled: false, reviews_enabled: false });
});

test("switching a module on runs its migrations once and switching off keeps the data", async () => {
  await writeFile(join(dir, "konductor.config.json"), JSON.stringify({ ...baseConfig, modules: { usage: { enabled: false, settings: {} } } }));
  await worker(`
    expect(store.moduleSchemaVersion("p1", "usage")).toBe(0);
    await store.setModuleEnabled(repo, "usage", true);
    expect(store.moduleSchemaVersion("p1", "usage")).toBe(1);
    expect(store.runModuleMigrations("p1", "usage")).toEqual([]);
    expect(store.recordBudgetAlert("p1", "2026-12", "warning")).toBe(true);
    expect(store.recordBudgetAlert("p1", "2026-12", "warning")).toBe(false);
    const off = await store.setModuleEnabled(repo, "usage", false);
    expect(off.usage.enabled).toBe(false);
    expect(store.moduleSchemaVersion("p1", "usage")).toBe(1);
    const listed = await store.listProjectModules(repo);
    expect(listed.map((m) => m.id)).toEqual(["assets", "wiki", "previews", "memory", "github", "usage"]);
    expect(listed.find((m) => m.id === "usage").enabled).toBe(false);
    expect(listed.every((m) => m.compatible)).toBe(true);
  `);
});

test("the usage report sums this month's sessions and grades the budget", async () => {
  await worker(`
    const base = { project_id: "p1", profile_id: "claude", adapter_id: "claude_code", title: "Work", transport: "claude_agent_sdk" };
    const a = await store.createSession({ ...base, model: "opus" });
    await store.updateSession(a.id, { usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 9 } });
    const b = await store.createSession({ ...base, profile_id: "codex" });
    await store.updateSession(b.id, { usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null } });
    const report = await store.usageReport("p1", { monthly_budget_usd: 10 });
    expect(report.totals.sessions).toBe(2);
    expect(report.totals.cost_usd).toBe(9);
    expect(report.totals.sessions_without_cost).toBe(1);
    expect(report.budget).toEqual({ monthly_usd: 10, state: "warning", remaining_usd: 1 });
    expect(report.by_profile[0].profile_id).toBe("claude");
    expect((await store.usageReport("p1", {})).budget.state).toBe("none");
    expect((await store.usageReport("p1", {}, "1999-01")).totals.sessions).toBe(0);
  `);
});
