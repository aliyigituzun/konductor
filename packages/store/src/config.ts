import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  KonductorConfigSchema,
  MemorySettingsSchema,
  AgentPolicySettingsSchema,
  ProjectGitHubSettingsSchema,
  ProjectModulesSchema,
  ProjectRepositoriesSchema,
  completeModules,
  migrateLegacySwitches,
  type KonductorConfig,
  type AgentProfile,
  type PromptPack,
  type SkillProfile,
  type ProviderConnection,
} from "@konductor/schema";
import { configPath } from "./paths.js";

export const DEFAULT_OTEL_ENV = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_METRIC_EXPORT_INTERVAL: "10000",
  OTEL_LOGS_EXPORT_INTERVAL: "5000",
};

export function defaultPromptPack(): PromptPack {
  return {
    id: "konductor-default",
    title: "Konductor Default",
    instructions:
      "Work as the active coding agent for this project. Start by understanding the assigned run context and the current project state before you edit code. Inspect the relevant code paths first, then implement the smallest correct change. If Konductor MCP is available, call get_run_context, get_project_context, and get_current_status at the start. Use write_update after repository inspection, after meaningful implementation steps, and whenever you hit a blocker or scope change. Use create_todo for new agent-owned work and update_todo with status done when you complete a selected to-do; write_status cannot change to-dos. If you complete or materially change the selected feature, call write_status before you finish so the dashboard reflects the real outcome. Do not claim success unless the code changes landed and you either wrote status through MCP or explicitly explain why you could not.",
    file_refs: [],
    mcp_reminder:
      "Konductor MCP should be available in this repo. Use it early, keep updates flowing through write_update, use create_todo and update_todo for to-do lifecycle changes, and persist feature status changes with write_status.",
  };
}

/**
 * Bring a pre-0.3.0 profile forward.
 *
 * Profiles used to be a union tagged by `runner`, where "openai" and "minimax" meant
 * "call an HTTP completions endpoint". That path is gone — it could not stream, be
 * stopped, or use MCP — so those profiles are dropped rather than silently rewritten
 * into something that behaves differently. `claude_code` becomes an adapter id.
 */
export function migrateProfile(raw: unknown): AgentProfile | null {
  const profile = (raw ?? {}) as Record<string, unknown>;
  // `mode` is gone; every profile is a pane profile.
  delete profile["mode"];
  if (typeof profile["adapter"] === "string") return profile as unknown as AgentProfile;

  const runner = profile["runner"];
  if (runner !== "claude_code") return null;

  const {
    runner: _runner,
    api_base: _apiBase,
    api_key_env: _apiKeyEnv,
    token_id: _tokenId,
    temperature: _temperature,
    ...rest
  } = profile;

  return {
    ...(rest as Record<string, unknown>),
    adapter: "claude_code",
    provider: "anthropic",
    worktree: false,
  } as unknown as AgentProfile;
}

export function normalizeConfig(raw: unknown): KonductorConfig {
  const data = (raw ?? {}) as Record<string, unknown>;
  const modules = data["modules"] === undefined
    ? migrateLegacySwitches({
        features: data["features"] as Parameters<typeof migrateLegacySwitches>[0]["features"],
        github: data["github"] as Parameters<typeof migrateLegacySwitches>[0]["github"],
      })
    : completeModules(ProjectModulesSchema.parse(data["modules"]));
  const existingAgents = (data["agents"] ?? null) as
    | {
        default_profile?: string;
        profiles?: AgentProfile[];
        prompt_packs?: PromptPack[];
        skill_profiles?: SkillProfile[];
        provider_connections?: ProviderConnection[];
        max_concurrent_sessions?: number;
        tasks?: Array<{ id: string; run_id: string; status: "running" | "succeeded" | "failed" | "stopped"; started_at: string }>;
      }
    | null;

  const migrated = (existingAgents?.profiles ?? [])
    .map(migrateProfile)
    .filter((profile): profile is AgentProfile => profile !== null);
  // Do not invent a vendor-specific harness for an unconfigured project. New
  // projects are seeded from locally available adapters by `konductor init`.
  const profiles = migrated;
  const promptPacks = existingAgents?.prompt_packs?.length
    ? existingAgents.prompt_packs
    : [defaultPromptPack()];
  const skillProfiles = existingAgents?.skill_profiles ?? [];
  const providerConnections = existingAgents?.provider_connections ?? [];

  const normalized: KonductorConfig = {
    schema_version: "0.3.0",
    project_id: String(data["project_id"] ?? ""),
    project_name: String(data["project_name"] ?? ""),
    repo_root: String(data["repo_root"] ?? "."),
    default_branch: String(data["default_branch"] ?? "main"),
    dashboard: ((data["dashboard"] ?? { mode: "local" }) as KonductorConfig["dashboard"]) ?? {
      mode: "local",
    },
    telemetry: ((data["telemetry"] ?? {
      provider: "opentelemetry",
      mode: "collector",
    }) as KonductorConfig["telemetry"]) ?? {
      provider: "opentelemetry",
      mode: "collector",
    },
    host: {
      port: 4096,
      log_retention: 50,
      auto_start: false,
      tmux_session: "konductor",
      ...((data["host"] ?? {}) as Partial<NonNullable<KonductorConfig["host"]>>),
    },
    agents: {
      // A default pointing at a dropped profile would fail every launch.
      default_profile: profiles.some((p) => p.id === existingAgents?.default_profile)
        ? existingAgents!.default_profile!
        : (profiles[0]?.id ?? ""),
      profiles,
      prompt_packs: promptPacks,
      skill_profiles: skillProfiles,
      provider_connections: providerConnections,
      // Every agents key must be carried here explicitly, or normalization drops it.
      ...(existingAgents?.max_concurrent_sessions !== undefined ? { max_concurrent_sessions: existingAgents.max_concurrent_sessions } : {}),
      tasks: existingAgents?.tasks,
    },
    agent: data["agent"] as KonductorConfig["agent"],
    assets: data["assets"] as KonductorConfig["assets"],
    preview: data["preview"] as KonductorConfig["preview"],
    // A file written before modules existed migrates from its old switches; after
    // that `modules` is the only source, and `features` is derived from it so older
    // readers keep seeing the same tabs.
    modules,
    repositories: ProjectRepositoriesSchema.parse(data["repositories"] ?? []),
    features: {
      wiki_enabled: modules.wiki.enabled,
      assets_enabled: modules.assets.enabled,
      reviews_enabled: modules.previews.enabled,
    },
    // Rebuilt field by field like everything above, so new keys survive normalization.
    memory: MemorySettingsSchema.parse(data["memory"] ?? {}),
    agent_policy: AgentPolicySettingsSchema.parse(data["agent_policy"] ?? {}),
    github: ProjectGitHubSettingsSchema.parse(data["github"] ?? {}),
  };

  return KonductorConfigSchema.parse(normalized);
}

export async function readConfig(cwd: string): Promise<KonductorConfig | null> {
  const path = configPath(cwd);
  if (!existsSync(path)) return null;
  const raw = await readFile(path, "utf-8");
  return normalizeConfig(JSON.parse(raw));
}

export async function writeConfig(cwd: string, config: KonductorConfig): Promise<void> {
  const path = configPath(cwd);
  await writeFile(path, JSON.stringify(KonductorConfigSchema.parse(config), null, 2), "utf-8");
}

export async function ensureProjectMcpConfig(cwd: string): Promise<boolean> {
  const mcpPath = join(cwd, ".mcp.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(mcpPath)) {
    try {
      existing = JSON.parse(await readFile(mcpPath, "utf-8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }

  const mcpServers = ((existing["mcpServers"] ?? {}) as Record<string, unknown>) ?? {};
  const next = {
    ...existing,
    mcpServers: {
      ...mcpServers,
      konductor: {
        type: "stdio",
        command: "konductor",
        args: ["mcp", "serve"],
      },
    },
  };

  const existingJson = JSON.stringify(existing);
  const nextJson = JSON.stringify(next);
  if (existingJson === nextJson) return false;
  await mkdir(cwd, { recursive: true });
  await writeFile(mcpPath, JSON.stringify(next, null, 2), "utf-8");
  return true;
}
