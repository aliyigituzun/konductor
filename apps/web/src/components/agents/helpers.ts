import type { AgentWorkspaceConfig, SkillLink } from "../../lib/registry.js";
import type {
  AgentProfile,
  KonductorConfig,
  PromptPack,
  RunSummary,
  SkillProfile,
  ProviderConnection,
} from "../../lib/types.js";
import { InputError } from "../../lib/errors.js";
import {
  AgentAdapterManifestSchema,
  expectedTransport,
  formatArgv,
  harnessCapabilities,
  parseArgv,
  resolveRunPolicy,
  validateProfile,
  type AgentAdapterManifest,
  type EnvironmentKind,
  type HarnessCapabilities,
  type ProfileIssue,
  type ReasoningEffort,
  type RunPolicy,
  type TransportKind,
} from "@konductor/schema";
import type { AdapterInfo } from "../../lib/registry.js";

/**
 * Framework-free helpers for the agents surface.
 *
 * These live outside the components so they can be unit-tested without rendering.
 */

export type ProfileDraft = {
  /** Profile being edited; null creates a new one. */
  editingId: string | null;
  title: string;
  adapter: string;
  /** Blank means the adapter's first (or only) provider. */
  provider: string;
  provider_connection_id: string;
  /** Blank means the harness's own default model. */
  model: string;
  binary: string;
  args: string;
  worktree: boolean;
  default_mcp: boolean;
  default_working_dir: "project_root" | "current";
  /** Orchestrator-tab defaults; the count is kept as typed until saved. */
  max_subagents: string;
  /** Blank means subagents run on the orchestrator's model. */
  subagent_model: string;
  /** Blank keeps the harness default. */
  effort: ReasoningEffort | "";
  /** Blank lets the host pick (first structured transport, else tmux). */
  transport: TransportKind | "";
  /** Blank uses the instance default. */
  environment: EnvironmentKind | "";
  permission_mode: "ask" | "accept_edits" | "bypass" | "";
  /** Limits as typed; blank means none. */
  max_budget_usd: string;
  max_turns: string;
  max_brief_tokens: string;
  max_file_ref_tokens: string;
};

export const MAX_SUBAGENTS_LIMIT = 32;
export const DEFAULT_MAX_SUBAGENTS = 4;

export type PromptPackDraft = {
  title: string;
  instructions: string;
  file_refs: string;
  description: string;
};

export function splitRuns(runs: RunSummary[]): {
  active_runs: RunSummary[];
  past_runs: RunSummary[];
} {
  const isActive = (run: RunSummary) => run.status === "running" || run.status === "queued";
  return {
    active_runs: runs.filter(isActive),
    past_runs: runs.filter((run) => !isActive(run)),
  };
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function uniqueId(existing: Iterable<string>, base: string, fallback: string): string {
  const taken = new Set(existing);
  const root = slugify(base) || fallback;
  let candidate = root;
  let index = 2;
  while (taken.has(candidate)) {
    candidate = `${root}-${index}`;
    index += 1;
  }
  return candidate;
}

/** Shell-style argv: quotes keep spaces, nothing is expanded. */
export function parseArgs(value: string): string[] {
  try {
    return parseArgv(value);
  } catch (error) {
    throw new InputError(error instanceof Error ? error.message : "Extra arguments could not be read.");
  }
}

export function parseFileRefs(value: string): string[] {
  return value
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function defaultProfileDraft(adapter = "claude_code", provider = ""): ProfileDraft {
  return {
    editingId: null,
    title: "",
    adapter,
    provider,
    provider_connection_id: "",
    model: "",
    binary: "",
    args: "",
    worktree: false,
    default_mcp: true,
    default_working_dir: "project_root",
    max_subagents: String(DEFAULT_MAX_SUBAGENTS),
    subagent_model: "",
    effort: "",
    transport: "",
    environment: "",
    permission_mode: "",
    max_budget_usd: "",
    max_turns: "",
    max_brief_tokens: "",
    max_file_ref_tokens: "",
  };
}

/** A saved profile as an editable draft. `duplicate` starts a new profile from it. */
export function profileToDraft(profile: AgentProfile, duplicate = false): ProfileDraft {
  const text = (value: number | undefined) => (value === undefined ? "" : String(value));
  return {
    editingId: duplicate ? null : profile.id,
    title: duplicate ? `${profile.title} copy` : profile.title,
    adapter: profile.adapter,
    provider: profile.provider ?? "",
    provider_connection_id: profile.provider_connection_id ?? "",
    model: profile.model ?? "",
    binary: profile.binary ?? "",
    args: formatArgv(profile.args ?? []),
    worktree: profile.worktree ?? false,
    default_mcp: profile.default_mcp !== false,
    default_working_dir: profile.default_working_dir ?? "project_root",
    max_subagents: String(profile.orchestration?.max_subagents ?? DEFAULT_MAX_SUBAGENTS),
    subagent_model: profile.orchestration?.subagent_model ?? "",
    effort: profile.effort ?? "",
    transport: profile.transport ?? "",
    environment: profile.environment ?? "",
    permission_mode: profile.permission_mode ?? "",
    max_budget_usd: text(profile.limits?.max_budget_usd),
    max_turns: text(profile.limits?.max_turns),
    max_brief_tokens: text(profile.context?.max_brief_tokens),
    max_file_ref_tokens: text(profile.context?.max_file_ref_tokens),
  };
}

function optionalNumber(value: string, label: string, check: (n: number) => boolean, rule: string): number | undefined {
  if (!value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !check(parsed)) throw new InputError(`${label} must be ${rule}.`);
  return parsed;
}

export function defaultPromptPackDraft(): PromptPackDraft {
  return { title: "", description: "", instructions: "", file_refs: "" };
}

export function normalizeAgents(config: KonductorConfig | null): AgentWorkspaceConfig {
  const tasks = config?.agents?.tasks;
  return {
    default_profile: config?.agents?.default_profile ?? "default-profile",
    profiles: config?.agents?.profiles ?? [],
    prompt_packs: config?.agents?.prompt_packs ?? [],
    skill_profiles: config?.agents?.skill_profiles ?? [],
    provider_connections: config?.agents?.provider_connections ?? [],
    ...(config?.agents?.max_concurrent_sessions ? { max_concurrent_sessions: config.agents.max_concurrent_sessions } : {}),
    ...(tasks ? { tasks } : {}),
  };
}

/**
 * The profile a draft describes. Editing keeps the id and every field the form does
 * not show (environment variables, telemetry), so saving never drops settings.
 */
export function buildNextProfile(draft: ProfileDraft, profiles: AgentProfile[]): AgentProfile {
  const title = draft.title.trim();
  if (!title) throw new InputError("Profile title is required.");
  if (!draft.adapter.trim()) throw new InputError("Choose which agent this profile launches.");

  const existing = draft.editingId ? profiles.find((profile) => profile.id === draft.editingId) ?? null : null;
  if (draft.editingId && !existing) throw new InputError("This profile no longer exists.");
  const id = existing?.id ?? uniqueId(profiles.map((profile) => profile.id), title, `${draft.adapter}-profile`);

  const maxSubagents = draft.max_subagents.trim() ? Number(draft.max_subagents) : DEFAULT_MAX_SUBAGENTS;
  if (!Number.isInteger(maxSubagents) || maxSubagents < 1 || maxSubagents > MAX_SUBAGENTS_LIMIT) {
    throw new InputError(`Max subagents must be 1–${MAX_SUBAGENTS_LIMIT}.`);
  }

  const maxBudget = optionalNumber(draft.max_budget_usd, "Spend limit", (n) => n > 0 && n <= 10_000, "a positive amount up to $10,000");
  const maxTurns = optionalNumber(draft.max_turns, "Turn limit", (n) => Number.isInteger(n) && n >= 1 && n <= 10_000, "a whole number from 1 to 10,000");
  const briefTokens = optionalNumber(draft.max_brief_tokens, "Brief budget", (n) => Number.isInteger(n) && n >= 2_000 && n <= 1_000_000, "a whole number from 2,000 to 1,000,000");
  const fileTokens = optionalNumber(draft.max_file_ref_tokens, "File budget", (n) => Number.isInteger(n) && n >= 200 && n <= 500_000, "a whole number from 200 to 500,000");
  const limits = { ...(maxBudget !== undefined ? { max_budget_usd: maxBudget } : {}), ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}) };
  const context = { ...(briefTokens !== undefined ? { max_brief_tokens: briefTokens } : {}), ...(fileTokens !== undefined ? { max_file_ref_tokens: fileTokens } : {}) };

  // Blank overrides are omitted so the adapter manifest's own defaults win.
  return {
    // Fields the form does not edit survive an edit untouched.
    ...(existing?.telemetry ? { telemetry: existing.telemetry } : {}),
    id,
    title,
    adapter: draft.adapter,
    ...(draft.binary.trim() ? { binary: draft.binary.trim() } : {}),
    ...(draft.provider.trim() ? { provider: draft.provider.trim() } : {}),
    ...(draft.provider_connection_id ? { provider_connection_id: draft.provider_connection_id } : {}),
    ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
    args: parseArgs(draft.args),
    worktree: draft.worktree,
    default_mcp: draft.default_mcp,
    default_working_dir: draft.default_working_dir,
    default_env: existing?.default_env ?? {},
    orchestration: {
      max_subagents: maxSubagents,
      ...(draft.subagent_model.trim() ? { subagent_model: draft.subagent_model.trim() } : {}),
    },
    ...(draft.effort ? { effort: draft.effort } : {}),
    ...(draft.transport ? { transport: draft.transport } : {}),
    ...(draft.environment ? { environment: draft.environment } : {}),
    ...(draft.permission_mode ? { permission_mode: draft.permission_mode } : {}),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}

/** Replace the edited profile in place, or append a new one. */
export function upsertProfile(profiles: AgentProfile[], profile: AgentProfile): AgentProfile[] {
  return profiles.some((item) => item.id === profile.id)
    ? profiles.map((item) => (item.id === profile.id ? profile : item))
    : [...profiles, profile];
}

export function buildPromptPack(draft: PromptPackDraft, promptPacks: PromptPack[]): PromptPack {
  const title = draft.title.trim();
  const instructions = draft.instructions.trim();
  if (!title || !instructions) {
    throw new InputError("Prompt pack title and instructions are required.");
  }
  return {
    id: uniqueId(promptPacks.map((pack) => pack.id), title, "prompt-pack"),
    title,
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    instructions,
    file_refs: parseFileRefs(draft.file_refs),
  };
}

export function parseSkillLink(value: string): SkillLink {
  const invalidLinkMessage = "Enter an npm or GitHub URL.";
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new InputError(invalidLinkMessage);
  }
  if (url.protocol !== "https:") throw new InputError(invalidLinkMessage);
  if (url.hostname === "www.npmjs.com" || url.hostname === "npmjs.com") {
    const match = url.pathname.match(/^\/package\/(.+)\/?$/);
    if (!match) throw new InputError(invalidLinkMessage);
    const name = decodeURIComponent(match[1]!);
    return { source: "npm", url: `https://www.npmjs.com/package/${encodeURIComponent(name)}`, name };
  }
  if (url.hostname === "github.com") {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) throw new InputError(invalidLinkMessage);
    const name = `${parts[0]!}/${parts[1]!.replace(/\.git$/, "")}`;
    return { source: "github", url: `https://github.com/${name}`, name };
  }
  throw new InputError(invalidLinkMessage);
}

export function buildSkillProfile(link: SkillLink, existing: SkillProfile[]): SkillProfile {
  const installTarget = link.source === "npm" ? link.name : `github:${link.name}`;
  return {
    id: uniqueId(existing.map((skill) => skill.id), link.name, "skill-profile"),
    title: link.name,
    source: link.source,
    package_name: installTarget,
    homepage: link.url,
    registry_url: link.url,
    install_command: `npm install ${link.source === "npm" ? link.name : link.url}`,
    keywords: [],
  };
}

/** Plain-text rendering of a finished run, used by the history Copy buttons. */
export function runToText(run: RunSummary): string {
  const lines = [
    `${run.slug} — ${run.status}`,
    `adapter: ${run.adapter_id}${run.model ? ` · ${run.model}` : ""}`,
    `profile: ${run.profile_title} (${run.profile_id})`,
    `started: ${run.started_at}`,
  ];
  if (run.ended_at) lines.push(`ended: ${run.ended_at}`);
  if (run.exit_code !== null && run.exit_code !== undefined) lines.push(`exit code: ${run.exit_code}`);
  if (run.branch) lines.push(`branch: ${run.branch}`);
  if (run.feature_item_title || run.feature_item_id) {
    lines.push(`feature item: ${run.feature_item_title ?? run.feature_item_id}`);
  }
  lines.push(`log: ${run.log_path}`);
  if (run.prompt_excerpt) lines.push("", "prompt:", run.prompt_excerpt);
  if (run.last_error) lines.push("", "error:", run.last_error);
  return lines.join("\n");
}

export function runsToText(runs: RunSummary[]): string {
  return runs.map(runToText).join("\n\n---\n\n");
}

/** Case-insensitive match on title, id or instructions; blank query keeps every pack. */
export function filterPromptPacks(packs: PromptPack[], query: string): PromptPack[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return packs;
  return packs.filter((pack) =>
    [pack.title, pack.id, pack.instructions].some((field) => field.toLowerCase().includes(needle)),
  );
}

/**
 * The catalog entry as a manifest, so the dashboard runs the same preflight and
 * capability table as the host. Only fields those functions read are meaningful.
 */
export function adapterManifest(info: AdapterInfo): AgentAdapterManifest {
  const [, ...launchArgs] = info.launch.split(" ");
  const raw = {
    schema_version: "0.4.0",
    id: info.id,
    title: info.title,
    binary: info.binary,
    verified: info.verified,
    launch: { args: launchArgs },
    providers: info.providers.length > 0 ? info.providers : [{ id: "default", title: "Default", models: [] }],
    model_format: info.model_format,
    subagents: info.subagents,
    mcp: { kind: info.mcp },
    telemetry: { kind: info.telemetry },
    transports: (info.transports ?? []).map((item) => ({ kind: item.kind, argv: item.argv ?? [] })),
  };
  const parsed = AgentAdapterManifestSchema.safeParse(raw);
  // A kind this dashboard build does not know is treated as absent, never a crash.
  return parsed.success ? parsed.data : AgentAdapterManifestSchema.parse({ ...raw, mcp: { kind: "none" }, telemetry: { kind: "none" }, transports: [] });
}

/** Capabilities of the transport a profile is expected to launch on. */
export function profileCapabilities(info: AdapterInfo, profile: Pick<AgentProfile, "transport" | "environment">): HarnessCapabilities {
  const manifest = adapterManifest(info);
  const transport = expectedTransport(manifest, profile);
  return info.capabilities?.find((item) => item.transport === transport) ?? harnessCapabilities(manifest, transport);
}

/** Preflight issues for a profile, as the host would report them. */
export function profileIssues(profile: AgentProfile, info: AdapterInfo | null, connections: ProviderConnection[]): ProfileIssue[] {
  return validateProfile(profile, info ? adapterManifest(info) : null, connections);
}

/** The policy a launch would run with, for labelling limits before launch. */
export function previewPolicy(
  caps: HarnessCapabilities,
  input: { effort?: ReasoningEffort | null; max_budget_usd?: number | null; max_turns?: number | null; max_subagents?: number | null },
): RunPolicy {
  return resolveRunPolicy(caps, input);
}

/**
 * The draft as a profile for live preflight, without throwing on half-typed
 * numbers: invalid number fields are simply left out until they parse.
 */
export function draftPreview(draft: ProfileDraft, profiles: AgentProfile[]): AgentProfile | null {
  try {
    return buildNextProfile({ ...draft, title: draft.title.trim() || "Untitled" }, profiles);
  } catch {
    return null;
  }
}
