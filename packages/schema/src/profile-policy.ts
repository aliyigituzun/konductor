import { z } from "zod";
import type { AgentAdapterManifest } from "./agent.js";
import type { AgentProfile, ProviderConnection } from "./config.js";
import type { TransportKind } from "./session.js";

/**
 * Agent profile execution policy: reasoning effort, run limits, kickoff-context
 * budget, and the per-harness capability registry that says which of those a
 * harness can actually honour.
 *
 * The rule throughout: never promise a limit the selected harness cannot enforce.
 * Every limit resolves to an enforcement level, and the dashboard shows that level
 * next to the limit.
 */

/** Reasoning effort, as the union of the levels harnesses accept. */
export const ReasoningEffortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]);

/** Optional ceilings for one run. Absent means no Konductor-side limit. */
export const ProfileLimitsSchema = z.object({
  /** Spend ceiling for one run, in USD, from the harness's own cost reports. */
  max_budget_usd: z.number().positive().max(10_000).optional(),
  /** Agentic turns (model round trips) per operator message, where the harness counts them. */
  max_turns: z.number().int().min(1).max(10_000).optional(),
});

export const DEFAULT_BRIEF_TOKENS = 32_000;
export const DEFAULT_FILE_REF_TOKENS = 8_000;

/** Kickoff-context budget: how much of the brief referenced files may consume. */
export const ProfileContextSchema = z.object({
  /** Estimated token ceiling for the whole kickoff brief. */
  max_brief_tokens: z.number().int().min(2_000).max(1_000_000).optional(),
  /** Estimated token ceiling for any single embedded file reference. */
  max_file_ref_tokens: z.number().int().min(200).max(500_000).optional(),
});

// ---- capability registry ----------------------------------------------------

/** `unverified`: the code path exists but has not been checked against the real harness. */
export const CapabilitySupportSchema = z.enum(["supported", "unsupported", "unverified"]);

export const HARNESS_CAPABILITY_KEYS = [
  "model_selection",
  "reasoning_effort",
  "usage_reporting",
  "cost_reporting",
  "context_reporting",
  "native_budget",
  "native_turn_limit",
  "compaction_events",
  "mcp",
  "permission_prompts",
  "subagents",
  "subagent_cap",
  "subagent_usage",
] as const;
export type HarnessCapabilityKey = (typeof HARNESS_CAPABILITY_KEYS)[number];

export const HarnessCapabilitiesSchema = z.object({
  transport: z.string(),
  model_selection: CapabilitySupportSchema,
  reasoning_effort: CapabilitySupportSchema,
  /** Effort levels the transport passes through; empty when it cannot set effort. */
  effort_levels: z.array(ReasoningEffortSchema).default([]),
  usage_reporting: CapabilitySupportSchema,
  cost_reporting: CapabilitySupportSchema,
  context_reporting: CapabilitySupportSchema,
  native_budget: CapabilitySupportSchema,
  native_turn_limit: CapabilitySupportSchema,
  compaction_events: CapabilitySupportSchema,
  mcp: CapabilitySupportSchema,
  permission_prompts: CapabilitySupportSchema,
  subagents: CapabilitySupportSchema,
  /** Konductor can refuse a subagent start once the cap is reached. */
  subagent_cap: CapabilitySupportSchema,
  /** Subagent spend is included in the run's usage. */
  subagent_usage: CapabilitySupportSchema,
});

/**
 * How a limit is held:
 * - `native`: the harness stops itself at the limit.
 * - `konductor`: Konductor observes reported usage and stops the run once it is
 *   crossed; the turn in flight may overshoot.
 * - `advisory`: the limit is only stated in the brief.
 * - `none`: nothing holds it; the harness reports nothing Konductor could act on.
 */
export const EnforcementLevelSchema = z.enum(["native", "konductor", "advisory", "none"]);

/** How far reported numbers can be trusted. */
export const UsageAccuracySchema = z.enum(["reported", "estimated", "unknown"]);

/** The execution policy a run was launched with, and how each part is held. */
export const RunPolicySchema = z.object({
  effort: ReasoningEffortSchema.nullable().default(null),
  max_budget_usd: z.number().positive().nullable().default(null),
  max_turns: z.number().int().positive().nullable().default(null),
  max_subagents: z.number().int().positive().nullable().default(null),
  budget_enforcement: EnforcementLevelSchema.nullable().default(null),
  turn_enforcement: EnforcementLevelSchema.nullable().default(null),
  subagent_enforcement: EnforcementLevelSchema.nullable().default(null),
  token_accuracy: UsageAccuracySchema.default("unknown"),
  cost_accuracy: UsageAccuracySchema.default("unknown"),
  /** Whether subagent spend is inside the reported usage. */
  subagent_usage: z.enum(["included", "unknown"]).default("unknown"),
});

/** What the kickoff brief cost, and what was left out of it. */
export const KickoffOmissionSchema = z.object({
  ref: z.string(),
  reason: z.enum(["missing", "duplicate", "truncated", "over_budget", "unreadable", "outside_repo"]),
  /** Characters dropped, when content was cut. */
  omitted_chars: z.number().int().nonnegative().default(0),
});

export const KickoffReportSchema = z.object({
  estimated_tokens: z.number().int().nonnegative(),
  budget_tokens: z.number().int().positive(),
  file_ref_budget_tokens: z.number().int().positive(),
  omitted: z.array(KickoffOmissionSchema).default([]),
});

export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export type ProfileLimits = z.infer<typeof ProfileLimitsSchema>;
export type ProfileContext = z.infer<typeof ProfileContextSchema>;
export type CapabilitySupport = z.infer<typeof CapabilitySupportSchema>;
export type HarnessCapabilities = z.infer<typeof HarnessCapabilitiesSchema>;
export type EnforcementLevel = z.infer<typeof EnforcementLevelSchema>;
export type UsageAccuracy = z.infer<typeof UsageAccuracySchema>;
export type RunPolicy = z.infer<typeof RunPolicySchema>;
export type KickoffOmission = z.infer<typeof KickoffOmissionSchema>;
export type KickoffReport = z.infer<typeof KickoffReportSchema>;

const CLAUDE_EFFORT: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORT: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh"];

/**
 * What one harness can do over one transport. Pure, so the host, the dashboard
 * API, and tests share one table. Structured transports are verified against
 * their SDK/protocol (see each driver's header); `unverified` marks paths that
 * exist but have not been exercised against the real harness.
 */
export function harnessCapabilities(manifest: AgentAdapterManifest, transport: TransportKind): HarnessCapabilities {
  const base = { transport, effort_levels: [] as ReasoningEffort[] };
  switch (transport) {
    case "claude_agent_sdk":
      return {
        ...base,
        model_selection: "supported",
        reasoning_effort: "supported",
        effort_levels: CLAUDE_EFFORT,
        usage_reporting: "supported",
        cost_reporting: "supported",
        context_reporting: "supported",
        native_budget: "supported",
        native_turn_limit: "supported",
        compaction_events: "supported",
        mcp: "supported",
        permission_prompts: "supported",
        subagents: "supported",
        subagent_cap: "supported",
        subagent_usage: "supported",
      };
    case "codex_app_server":
      return {
        ...base,
        model_selection: "supported",
        reasoning_effort: "unverified",
        effort_levels: CODEX_EFFORT,
        usage_reporting: "supported",
        cost_reporting: "unsupported",
        context_reporting: "unverified",
        native_budget: "unsupported",
        native_turn_limit: "unsupported",
        compaction_events: "unsupported",
        mcp: "supported",
        permission_prompts: "supported",
        subagents: "unsupported",
        subagent_cap: "unsupported",
        subagent_usage: "unsupported",
      };
    case "acp":
      return {
        ...base,
        // On the command line, or through the session's `model` config option where
        // the agent offers one; only OpenCode's has been exercised.
        model_selection: manifest.id === "opencode" || manifest.transports.some((item) => item.kind === "acp" && item.argv.includes("{{model}}")) ? "supported" : "unverified",
        reasoning_effort: "unsupported",
        usage_reporting: "unsupported",
        cost_reporting: "unverified",
        context_reporting: "unsupported",
        native_budget: "unsupported",
        native_turn_limit: "unsupported",
        compaction_events: "unsupported",
        mcp: "supported",
        permission_prompts: "supported",
        subagents: "unverified",
        subagent_cap: "unsupported",
        subagent_usage: "unsupported",
      };
    case "managed_agents":
      return {
        ...base,
        model_selection: "supported",
        reasoning_effort: "unsupported",
        usage_reporting: "supported",
        cost_reporting: "supported",
        context_reporting: "unsupported",
        native_budget: "unsupported",
        native_turn_limit: "unsupported",
        compaction_events: "unsupported",
        mcp: "supported",
        permission_prompts: "supported",
        subagents: "unsupported",
        subagent_cap: "unsupported",
        subagent_usage: "unsupported",
      };
    default: {
      // tmux (and the retired headless mode): the harness runs as its own TUI.
      const argvHas = (token: string) => manifest.launch.args.some((arg) => arg.includes(token));
      return {
        ...base,
        model_selection: argvHas("{{model}}") ? "supported" : "unsupported",
        reasoning_effort: "unsupported",
        usage_reporting: manifest.telemetry.kind === "otel_env" ? "unverified" : "unsupported",
        cost_reporting: manifest.telemetry.kind === "otel_env" ? "unverified" : "unsupported",
        context_reporting: "unsupported",
        native_budget: "unsupported",
        native_turn_limit: "unsupported",
        compaction_events: "unsupported",
        mcp: manifest.mcp.kind === "none" ? "unsupported" : "supported",
        permission_prompts: "unsupported",
        subagents: manifest.subagents ? "unverified" : "unsupported",
        subagent_cap: "unsupported",
        subagent_usage: "unsupported",
      };
    }
  }
}

/**
 * The transport a profile will most likely launch on: its pin, else the managed
 * runtime for `managed` environments, else the manifest's first structured
 * transport, else tmux. The host may still fall back at launch when a structured
 * transport is unavailable in the environment.
 */
export function expectedTransport(manifest: AgentAdapterManifest, profile: Pick<AgentProfile, "transport" | "environment">): TransportKind {
  if (profile.environment === "managed") return "managed_agents";
  if (profile.transport) return profile.transport;
  return manifest.transports[0]?.kind ?? "tmux";
}

/** Transports a profile may pin for this manifest. */
export function pinnableTransports(manifest: AgentAdapterManifest): TransportKind[] {
  return [...manifest.transports.map((item) => item.kind), "tmux"];
}

/** Resolve the policy a run is launched with from the profile, the launch overrides, and the capabilities. */
export function resolveRunPolicy(
  caps: HarnessCapabilities,
  input: { effort?: ReasoningEffort | null; max_budget_usd?: number | null; max_turns?: number | null; max_subagents?: number | null },
): RunPolicy {
  const budget = input.max_budget_usd ?? null;
  const turns = input.max_turns ?? null;
  const subagents = input.max_subagents ?? null;
  const tokenAccuracy: UsageAccuracy = caps.usage_reporting === "supported" ? "reported" : caps.usage_reporting === "unverified" ? "estimated" : "unknown";
  const costAccuracy: UsageAccuracy = caps.cost_reporting === "unsupported" ? "unknown" : "estimated";
  return {
    effort: input.effort ?? null,
    max_budget_usd: budget,
    max_turns: turns,
    max_subagents: subagents,
    budget_enforcement: budget === null ? null
      : caps.native_budget === "supported" ? "native"
        : caps.cost_reporting === "supported" ? "konductor"
          : "none",
    turn_enforcement: turns === null ? null : caps.native_turn_limit === "supported" ? "native" : "none",
    subagent_enforcement: subagents === null ? null : caps.subagent_cap === "supported" ? "konductor" : "advisory",
    token_accuracy: tokenAccuracy,
    cost_accuracy: costAccuracy,
    subagent_usage: caps.subagent_usage === "supported" ? "included" : "unknown",
  };
}

// ---- argv -------------------------------------------------------------------

/**
 * Split a command-line string into argv the way a POSIX shell would for plain
 * words: whitespace separates, single quotes are literal, double quotes allow
 * `\"` and `\\`, and a backslash outside quotes escapes the next character.
 * No expansion of any kind. Throws on an unterminated quote.
 */
export function parseArgv(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && (input[index + 1] === '"' || input[index + 1] === "\\")) {
        current += input[index + 1];
        index += 1;
      } else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === "\\" && index + 1 < input.length) {
      current += input[index + 1];
      index += 1;
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) out.push(current);
      current = "";
      inWord = false;
      continue;
    }
    current += char;
    inWord = true;
  }
  if (quote) throw new Error(`Unterminated ${quote === '"' ? "double" : "single"} quote in arguments.`);
  if (inWord) out.push(current);
  return out;
}

/** The inverse of `parseArgv`: quote each argument only when it needs it. */
export function formatArgv(argv: string[]): string {
  return argv
    .map((arg) => (arg !== "" && /^[A-Za-z0-9_./:=@%+,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`))
    .join(" ");
}

// ---- preflight validation -----------------------------------------------------

export type ProfileIssue = {
  field: string;
  severity: "error" | "warning";
  message: string;
};

/**
 * Preflight a profile against its harness and the project's provider
 * connections. Errors are states that cannot launch correctly and must not be
 * saved; warnings are honest notes (a limit nothing enforces, MCP the harness
 * ignores). The dashboard, the workspace save route, and the launch plan share it.
 */
export function validateProfile(
  profile: AgentProfile,
  manifest: AgentAdapterManifest | null,
  connections: ProviderConnection[],
): ProfileIssue[] {
  const issues: ProfileIssue[] = [];
  const error = (field: string, message: string) => issues.push({ field, severity: "error", message });
  const warn = (field: string, message: string) => issues.push({ field, severity: "warning", message });

  if (!profile.title.trim()) error("title", "Profile title is required.");
  if (!manifest) {
    error("adapter", `Harness "${profile.adapter}" is not available in this project.`);
    return issues;
  }

  const provider = profile.provider
    ? manifest.providers.find((item) => item.id === profile.provider) ?? null
    : manifest.providers[0] ?? null;
  if (profile.provider && !provider) {
    error("provider", `${manifest.title} cannot use provider "${profile.provider}".`);
  }

  if (profile.provider_connection_id) {
    const connection = connections.find((item) => item.id === profile.provider_connection_id) ?? null;
    if (!connection) error("provider_connection_id", `Provider connection "${profile.provider_connection_id}" does not exist.`);
    else if (!connection.enabled) error("provider_connection_id", `Provider connection "${connection.title}" is disabled.`);
    else if (provider && connection.provider !== provider.id) {
      error("provider_connection_id", `"${connection.title}" serves ${connection.provider}, not ${provider.title}.`);
    } else if (!connection.compatible_adapters.includes(manifest.id)) {
      error("provider_connection_id", `"${connection.title}" is not marked compatible with ${manifest.title}.`);
    }
  }

  if (profile.transport && profile.environment !== "managed" && !pinnableTransports(manifest).includes(profile.transport)) {
    error("transport", `${manifest.title} does not support the ${profile.transport} transport.`);
  }
  if (profile.environment === "managed" && profile.transport && profile.transport !== "managed_agents") {
    error("transport", "Managed environments always use the managed agents transport.");
  }

  if (profile.binary !== undefined && !profile.binary.trim()) error("binary", "Binary override cannot be blank.");

  const caps = harnessCapabilities(manifest, expectedTransport(manifest, profile));
  if (profile.effort) {
    if (caps.reasoning_effort === "unsupported") {
      error("effort", `${manifest.title} over ${caps.transport} cannot set reasoning effort.`);
    } else if (!caps.effort_levels.includes(profile.effort)) {
      error("effort", `${manifest.title} does not accept effort "${profile.effort}" (${caps.effort_levels.join(", ")}).`);
    }
  }
  if (profile.model?.trim() && caps.model_selection === "unsupported") {
    warn("model", `${manifest.title} over ${caps.transport} has no way to receive a model; the harness default runs.`);
  }
  if (profile.default_mcp !== false && caps.mcp === "unsupported") {
    warn("default_mcp", `${manifest.title} over ${caps.transport} has no MCP support; Konductor MCP will not be attached.`);
  }

  const policy = resolveRunPolicy(caps, {
    max_budget_usd: profile.limits?.max_budget_usd ?? null,
    max_turns: profile.limits?.max_turns ?? null,
    max_subagents: profile.orchestration?.max_subagents ?? null,
  });
  if (policy.budget_enforcement === "none") {
    warn("limits.max_budget_usd", `${manifest.title} over ${caps.transport} reports no cost, so the spend limit is not enforced.`);
  }
  if (policy.turn_enforcement === "none") {
    warn("limits.max_turns", `${manifest.title} over ${caps.transport} has no turn limit, so it is not enforced.`);
  }
  const context = profile.context;
  if (context?.max_brief_tokens && context.max_file_ref_tokens && context.max_file_ref_tokens > context.max_brief_tokens) {
    error("context.max_file_ref_tokens", "A single file reference cannot exceed the whole brief budget.");
  }
  return issues;
}
