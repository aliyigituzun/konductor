import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureProjectMcpConfig, normalizeConfig } from "./config.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryProject(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "konductor-mcp-config-"));
  temporaryDirectories.push(path);
  return path;
}

describe("ensureProjectMcpConfig", () => {
  test("does not write shell placeholders into the MCP process environment", async () => {
    const cwd = await temporaryProject();

    expect(await ensureProjectMcpConfig(cwd)).toBe(true);

    const config = JSON.parse(await readFile(join(cwd, ".mcp.json"), "utf-8"));
    expect(config.mcpServers.konductor).toEqual({
      type: "stdio",
      command: "konductor",
      args: ["mcp", "serve"],
    });
  });

  test("repairs an existing Konductor entry and preserves other MCP servers", async () => {
    const cwd = await temporaryProject();
    await writeFile(join(cwd, ".mcp.json"), JSON.stringify({
      mcpServers: {
        other: { command: "other-server" },
        konductor: {
          command: "konductor",
          args: ["mcp", "serve"],
          env: { KONDUCTOR_RUN_ID: "${KONDUCTOR_RUN_ID:-}" },
        },
      },
    }));

    expect(await ensureProjectMcpConfig(cwd)).toBe(true);

    const config = JSON.parse(await readFile(join(cwd, ".mcp.json"), "utf-8"));
    expect(config.mcpServers.other).toEqual({ command: "other-server" });
    expect(config.mcpServers.konductor.env).toBeUndefined();
  });
});

test("normalization preserves provider connections", () => {
  const config = normalizeConfig({
    project_id: "demo", project_name: "Demo", repo_root: ".", default_branch: "main",
    agents: {
      default_profile: "", profiles: [], prompt_packs: [], skill_profiles: [],
      provider_connections: [{
        id: "minimax", title: "MiniMax", kind: "remote_api", endpoint: "https://api.minimax.io/v1",
        provider: "minimax", compatible_adapters: ["pi"], models: [], enabled: true,
      }],
    },
  });
  expect(config.agents?.provider_connections?.map((connection) => connection.id)).toEqual(["minimax"]);
});

test("normalization preserves a profile's orchestration defaults", () => {
  const config = normalizeConfig({
    project_id: "demo", project_name: "Demo", repo_root: ".", default_branch: "main",
    agents: {
      default_profile: "lead",
      profiles: [{ id: "lead", title: "Lead", adapter: "claude_code", orchestration: { max_subagents: 3, subagent_model: "claude-sonnet-5" } }],
      prompt_packs: [],
    },
  });
  expect(config.agents?.profiles[0]?.orchestration).toEqual({ max_subagents: 3, subagent_model: "claude-sonnet-5" });
});

test("normalizeConfig keeps the session cap and profile policy fields", () => {
  const config = normalizeConfig({
    project_id: "p",
    project_name: "P",
    agents: {
      default_profile: "c",
      profiles: [{ id: "c", title: "C", adapter: "claude_code", effort: "high", limits: { max_budget_usd: 3, max_turns: 9 }, context: { max_brief_tokens: 9000 } }],
      prompt_packs: [],
      max_concurrent_sessions: 2,
    },
  });
  expect(config.agents?.max_concurrent_sessions).toBe(2);
  expect(config.agents?.profiles[0]).toMatchObject({ effort: "high", limits: { max_budget_usd: 3, max_turns: 9 }, context: { max_brief_tokens: 9000 } });
});
