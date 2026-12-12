import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  repoLocal,
  configPath,
  upsertProject,
  writeConfig,
  defaultPromptPack,
  reconcileInternalProfileTokens,
} from "@konductor/store";
import { AgentPolicySettingsSchema, MODULE_IDS, ProjectGitHubSettingsSchema, AssetLibrarySchema, MemorySettingsSchema, StatusSnapshotSchema, type KonductorConfig } from "@konductor/schema";

/** Where the default learning project lands, created once by `konductor setup`. */
export const LEARNING_PROJECT_DIR = join(homedir(), "konductor-learning-project");

const PROJECT_ID = "konductor-learning-project";
const SAMPLE_LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#1c1b22"/><path d="M20 16v32M20 32l18-16M26 27l14 21" stroke="#f1f2ee" stroke-width="5" stroke-linecap="round" fill="none"/></svg>\n';
const PROJECT_NAME = "Konductor Learning Project";
const PROFILE_ID = "learning-demo";

function buildStatusSeed(now: string) {
  return StatusSnapshotSchema.parse({
    schema_version: "0.2.0",
    project: { id: PROJECT_ID, name: PROJECT_NAME },
    agent: { kind: "claude_code", session_id: null },
    report: { reported_at: now },
    status: {
      state: "in_progress",
      summary: "A sample project seeded so a new install has something to look at.",
      current_phase_id: "onboarding",
    },
    phases: [
      {
        id: "onboarding",
        title: "Onboarding",
        status: "in_progress",
        order: 0,
        summary: "Explore the dashboard tabs using this project's sample data.",
        items: [
          {
            id: "onboarding-tour",
            title: "Take the dashboard tour",
            type: "task",
            status: "in_progress",
            priority: "medium",
            summary: "Check the Assets and Reviews tabs, and Project details in the project menu.",
          },
        ],
      },
    ],
    feature_phases: [
      { id: "phase-foundation", title: "Foundation" },
      { id: "phase-polish", title: "Polish" },
    ],
    features: [
      {
        id: "core",
        title: "Core",
        items: [
          {
            id: "feature-setup",
            title: "Project setup",
            status: "done",
            description: "Repository initialized with konductor.config.json and status tracking.",
            phase_ids: ["phase-foundation"],
          },
          {
            id: "feature-assets",
            title: "Asset library",
            status: "needs_revision",
            description: "A sample bucket with a couple of managed assets to show variations and approvals.",
            phase_ids: ["phase-foundation"],
          },
          {
            id: "feature-reviews",
            title: "Customer review links",
            status: "todo",
            description: "Reviews are turned on for this project; mint a link from the Reviews tab to try it.",
            phase_ids: ["phase-polish"],
          },
        ],
      },
    ],
    todos: [
      {
        id: "todo-wiki",
        title: "Fill in the wiki",
        status: "todo",
        description:
          "Placeholder — Konductor's dedicated wiki content type is still being built. " +
          "See .konductor/wiki/README.md in this project.",
        related_feature_item_ids: [],
        related_asset_ids: [],
        feature_item_id: null,
        creates_feature: false,
        imminent: false,
      },
    ],
    issues: {
      blockers: [],
      decisions_needed: [],
      external_dependencies: [],
      risks: [],
    },
    next_actions: [
      "Open the Assets tab to see the sample bucket and asset variations",
      "Open the Reviews tab and mint a customer review link",
      "Open Configuration to see per-project feature toggles for wiki, assets, and reviews",
    ],
    links: { task_url: null, pr_url: null, issue_urls: [] },
  });
}

function buildAssetSeed(now: string) {
  return AssetLibrarySchema.parse({
    schema_version: "0.1.0",
    updated_at: now,
    buckets: [
      {
        id: "bucket-samples",
        parent_id: null,
        title: "Samples",
        color: "blue",
        preset: "no_relation",
        instruction: "A few sample assets so the Assets tab isn't empty on a fresh install.",
        path: null,
        accepted_types: [],
        prevent_agent_uploads: false,
        metadata: { description: "Seed content for the learning project.", tags: ["sample"], fields: {}, expose_to_agents: false },
        created_at: now,
      },
    ],
    assets: [
      {
        id: "asset-logo",
        bucket_id: "bucket-samples",
        name: "Sample logo",
        metadata: { description: "Example logo asset with two variations.", tags: ["sample", "brand"], fields: {}, expose_to_agents: false },
        variations: [
          {
            id: "asset-logo-v1",
            name: "Version 1",
            file_name: "logo-v1.svg",
            // Relative to the project root, inside managed storage (written below).
            storage_path: ".konductor/assets/files/logo-v1.svg",
            media_type: "image/svg+xml",
            content_hash: "sample",
            size_bytes: 268,
            used: true,
            approval: "approved",
            created_at: now,
            created_by: "user",
            originating_run_id: null,
            originating_profile_id: null,
          },
        ],
        created_at: now,
        updated_at: now,
      },
    ],
  });
}

/**
 * Scaffolds a small demo project so a fresh install has something to look at.
 * Idempotent: leaves an existing learning project untouched.
 */
export async function createLearningProject(): Promise<{ created: boolean; dir: string }> {
  const cwd = LEARNING_PROJECT_DIR;
  if (existsSync(configPath(cwd))) return { created: false, dir: cwd };

  const paths = repoLocal(cwd);
  await mkdir(paths.statusDir, { recursive: true });
  await mkdir(paths.telemetryDir, { recursive: true });
  await mkdir(paths.historyDir, { recursive: true });
  await mkdir(paths.backupsDir, { recursive: true });
  await mkdir(paths.runsDir, { recursive: true });
  await mkdir(paths.assetsFilesDir, { recursive: true });
  await mkdir(join(cwd, ".konductor", "wiki"), { recursive: true });

  const config: KonductorConfig = {
    schema_version: "0.3.0",
    project_id: PROJECT_ID,
    project_name: PROJECT_NAME,
    repo_root: ".",
    default_branch: "main",
    agents: {
      default_profile: PROFILE_ID,
      profiles: [
        {
          id: PROFILE_ID,
          title: "Sample agent profile",
          adapter: "claude_code",
          provider: "anthropic",
          args: [],
          worktree: false,
          default_mcp: true,
          default_working_dir: "project_root",
          default_env: {},
        },
      ],
      prompt_packs: [defaultPromptPack()],
    },
    dashboard: { mode: "local" },
    telemetry: { provider: "opentelemetry", mode: "collector" },
    host: { port: 4096, log_retention: 50, auto_start: false, tmux_session: "konductor" },
    assets: {
      enabled: true,
      preset: "no_relation",
      custom_preset_id: null,
      asset_roots: [],
      selected_profile_ids: [PROFILE_ID],
      review_policy: "continue_after_handoff",
      customer_reviews: { enabled: true, default_expiry_days: 14 },
    },
    // Wiki, assets, and reviews are all on for this project; a different project
    // (or a different Project Space) can turn any of them off independently.
    features: { wiki_enabled: true, assets_enabled: true, reviews_enabled: true },
    // The demo shows every area.
    modules: Object.fromEntries(MODULE_IDS.map((id) => [id, { enabled: true, settings: {} }])),
    memory: MemorySettingsSchema.parse({}),
    agent_policy: AgentPolicySettingsSchema.parse({}),
    github: ProjectGitHubSettingsSchema.parse({}),
  };
  await writeConfig(cwd, config);

  const now = new Date().toISOString();
  await writeFile(paths.currentStatus, JSON.stringify(buildStatusSeed(now), null, 2), "utf-8");
  await writeFile(paths.assetsIndex, JSON.stringify(buildAssetSeed(now), null, 2), "utf-8");
  await writeFile(join(paths.assetsFilesDir, "logo-v1.svg"), SAMPLE_LOGO_SVG, "utf-8");
  await writeFile(
    join(cwd, ".konductor", "wiki", "README.md"),
    "# Wiki\n\nThis is a placeholder. Konductor's dedicated wiki content type is still being built; " +
      "once it ships, this project's wiki will show real pages here instead of this file.\n",
    "utf-8",
  );

  await upsertProject({
    id: PROJECT_ID,
    name: PROJECT_NAME,
    repo_path: cwd,
    last_sync: null,
    status_path: paths.currentStatus,
    telemetry_path: paths.database,
    history_dir: paths.historyDir,
    initialized_at: now,
    default_profile: PROFILE_ID,
    active_run_count: 0,
    last_agent_activity_at: null,
  });
  await reconcileInternalProfileTokens(PROJECT_ID, config.agents!.profiles);

  return { created: true, dir: cwd };
}
