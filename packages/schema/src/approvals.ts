import { z } from "zod";
import { EnvironmentKindSchema } from "./environment.js";

/**
 * Agent ownership and approvals on a server instance.
 *
 * Approvals attach to action classes (things that cross a boundary), not to
 * individual tool calls. A project's `agent_policy` maps classes to tiers with
 * ordered rules; the defaults below come last. A local instance never consults
 * the policy.
 */

export const ActionClassSchema = z.enum([
  "sandbox.work",
  "konductor.read",
  "konductor.write.own",
  "harness.prompt",
  "network.egress",
  "git.push.branch",
  "git.pull_request",
  "review.publish",
  "spend.over_budget",
  "provider.escalate",
  "environment.host",
  "konductor.destructive",
  "external.write",
  "git.push.protected",
  "self.modify",
  "secrets.read",
]);

/**
 * T0: policy allows it. T1: the requester (or any steerer) answers. T2: an approver
 * other than the requester answers. T3: always denied.
 */
export const ApprovalTierSchema = z.enum(["T0", "T1", "T2", "T3"]);

export const DEFAULT_ACTION_TIERS: Record<ActionClass, ApprovalTier> = {
  "sandbox.work": "T0",
  "konductor.read": "T0",
  "konductor.write.own": "T0",
  "harness.prompt": "T1",
  "network.egress": "T1",
  "git.push.branch": "T2",
  "git.pull_request": "T2",
  "review.publish": "T2",
  "spend.over_budget": "T2",
  "provider.escalate": "T2",
  "environment.host": "T2",
  "konductor.destructive": "T2",
  "external.write": "T2",
  "git.push.protected": "T3",
  "self.modify": "T3",
  "secrets.read": "T3",
};

/** Classes no rule can lower: an agent never governs itself or reads secrets. */
export const FIXED_T3_CLASSES: readonly ActionClass[] = ["self.modify", "secrets.read", "git.push.protected"];

/** Who did something (rule R3). A takeover by someone else is recorded under them. */
export const ActorSchema = z.object({
  kind: z.enum(["human", "agent", "system"]),
  user_id: z.string().nullable().default(null),
  token_id: z.string().nullable().default(null),
  on_behalf_of_user_id: z.string().nullable().default(null),
  /** Display name for timelines; never used for authorization. */
  label: z.string().nullable().default(null),
});

export const ApprovalProvenanceSchema = z.object({
  source: z.enum(["user", "agent", "customer_review", "memory", "asset"]),
  ref: z.string().nullable().default(null),
  /** Who wrote the source, when known (e.g. another member's memory entry). */
  author: z.string().nullable().default(null),
});

export const ApprovalStatusSchema = z.enum(["pending", "approved", "denied", "expired", "cancelled", "superseded"]);
export const ApprovalGrantScopeSchema = z.enum(["once", "session", "rule"]);
/** Inline: a live harness is waiting on the answer. Deferred: nothing is held open. */
export const ApprovalDeliverySchema = z.enum(["inline", "deferred"]);
/** What raised the request, and so what approving it does. */
export const ApprovalOriginSchema = z.enum(["harness_prompt", "request_action", "tool_call", "launch", "budget"]);

export const ApprovalExecutionSchema = z.object({
  ok: z.boolean(),
  detail: z.string(),
  at: z.string().datetime(),
  /** The session an approved launch started. */
  session_id: z.string().nullable().optional(),
});

export const ApprovalRequestSchema = z.object({
  schema_version: z.literal("1.0.0").default("1.0.0"),
  id: z.string(),
  project_id: z.string(),
  session_id: z.string().nullable().default(null),
  run_id: z.string().nullable().default(null),
  class: ActionClassSchema,
  tier: ApprovalTierSchema,
  origin: ApprovalOriginSchema,
  delivery: ApprovalDeliverySchema.default("deferred"),
  requested_by: ActorSchema,
  /** The requester accountable for the session (or the launching member). */
  on_behalf_of_user_id: z.string().nullable().default(null),
  summary: z.string(),
  /** Exactly what runs on approval; the hash binds the approval to it. */
  payload: z.record(z.string(), z.unknown()),
  payload_hash: z.string(),
  provenance: z.array(ApprovalProvenanceSchema).default([]),
  status: ApprovalStatusSchema.default("pending"),
  grant_scope: ApprovalGrantScopeSchema.nullable().default(null),
  resolved_by_user_id: z.string().nullable().default(null),
  resolved_by_label: z.string().nullable().default(null),
  resolved_at: z.string().datetime().nullable().default(null),
  reason: z.string().nullable().default(null),
  /** Set when the requester (an admin) approved their own T2; shown in the audit log. */
  self_approved: z.boolean().default(false),
  /** Harness prompt approvals: the one-time allow was used. */
  consumed_at: z.string().datetime().nullable().default(null),
  execution: ApprovalExecutionSchema.nullable().default(null),
  /** The request this one replaced when its payload changed before it ran. */
  supersedes: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  expires_at: z.string().datetime(),
});

export const AgentPolicyRuleSchema = z.object({
  id: z.string().min(1),
  /** Empty matches every class. */
  classes: z.array(ActionClassSchema).default([]),
  environment_kinds: z.array(EnvironmentKindSchema).default([]),
  profile_ids: z.array(z.string()).default([]),
  requester_user_ids: z.array(z.string()).default([]),
  /** Glob on the action's target, e.g. a branch (`agent/*`) or host. */
  target: z.string().nullable().default(null),
  /** Matches only when the action's estimated cost is at least this (USD). */
  min_cost_usd: z.number().nonnegative().nullable().default(null),
  tier: ApprovalTierSchema,
  /** Per-rule expiry for requests it tiers; defaults to the policy's. */
  expiry_hours: z.number().positive().max(24 * 30).nullable().default(null),
  note: z.string().max(200).default(""),
  /** Written by an approver choosing "always" (grant scope `rule`). */
  created_by_approval_id: z.string().nullable().default(null),
});

export const AgentBudgetSchema = z.object({
  session_usd: z.number().positive().nullable().default(null),
  member_daily_usd: z.number().positive().nullable().default(null),
  project_monthly_usd: z.number().positive().nullable().default(null),
});

/** `konductor.config.json` → `agent_policy`. Only consulted in server mode. */
export const AgentPolicySettingsSchema = z.object({
  rules: z.array(AgentPolicyRuleSchema).default([]),
  /** How long a live harness waits on a T1 answer before the request is deferred. */
  inline_timeout_seconds: z.number().int().min(10).max(3600).default(300),
  expiry_hours: z.number().positive().max(24 * 30).default(24),
  budgets: AgentBudgetSchema.default({}),
  /** Refuse `rule` grants for requests that trace back to a customer review. */
  forbid_rules_for_customer_work: z.boolean().default(true),
  /**
   * The project's "allow everything" switch: every action is T0 except the fixed
   * T3 classes, a rule that explicitly denies (T3), and going over a budget.
   */
  allow_everything: z.boolean().default(false),
});

/** What the policy engine needs to know about one action. */
export type ActionFacts = {
  class: ActionClass;
  environment_kind?: z.infer<typeof EnvironmentKindSchema> | null;
  profile_id?: string | null;
  requester_user_id?: string | null;
  target?: string | null;
  cost_usd?: number | null;
};

export type PolicyVerdict = { tier: ApprovalTier; rule_id: string | null; expiry_hours: number };

/** Minimal glob: `*` matches within a segment, `**` across segments. */
export function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

export function ruleMatches(rule: AgentPolicyRule, facts: ActionFacts): boolean {
  if (rule.classes.length > 0 && !rule.classes.includes(facts.class)) return false;
  if (rule.environment_kinds.length > 0 && (!facts.environment_kind || !rule.environment_kinds.includes(facts.environment_kind))) return false;
  if (rule.profile_ids.length > 0 && (!facts.profile_id || !rule.profile_ids.includes(facts.profile_id))) return false;
  if (rule.requester_user_ids.length > 0 && (!facts.requester_user_id || !rule.requester_user_ids.includes(facts.requester_user_id))) return false;
  if (rule.target && (!facts.target || !globMatches(rule.target, facts.target))) return false;
  if (rule.min_cost_usd !== null && (facts.cost_usd ?? 0) < rule.min_cost_usd) return false;
  return true;
}

/**
 * Defaults finer than a class, consulted after the policy's own rules. A progress
 * comment on the to-do's linked GitHub issue is T1; creating or closing an issue
 * stays at the `external.write` default (T2).
 */
export const BUILTIN_ACTION_RULES: readonly AgentPolicyRule[] = [
  { id: "builtin:github-issue-comment", classes: ["external.write"], environment_kinds: [], profile_ids: [], requester_user_ids: [], target: "github:issue.comment:**", min_cost_usd: null, tier: "T1", expiry_hours: null, note: "Progress comments on the linked issue", created_by_approval_id: null },
];

/** Classes "allow everything" leaves alone: budgets the project set still hold. */
export const ALLOW_EVERYTHING_EXCLUDED: readonly ActionClass[] = ["spend.over_budget"];

/** First matching rule wins; the defaults come last. Fixed T3 classes never move. */
export function classifyAction(policy: AgentPolicySettings | null | undefined, facts: ActionFacts): PolicyVerdict {
  const settings = policy ?? AgentPolicySettingsSchema.parse({});
  if (FIXED_T3_CLASSES.includes(facts.class)) return { tier: "T3", rule_id: null, expiry_hours: settings.expiry_hours };
  const rule = settings.rules.find((candidate) => ruleMatches(candidate, facts));
  if (settings.allow_everything && !ALLOW_EVERYTHING_EXCLUDED.includes(facts.class) && rule?.tier !== "T3") {
    return { tier: "T0", rule_id: rule?.id ?? null, expiry_hours: settings.expiry_hours };
  }
  if (rule) return { tier: rule.tier, rule_id: rule.id, expiry_hours: rule.expiry_hours ?? settings.expiry_hours };
  const builtin = BUILTIN_ACTION_RULES.find((candidate) => ruleMatches(candidate, facts));
  if (builtin) return { tier: builtin.tier, rule_id: null, expiry_hours: settings.expiry_hours };
  return { tier: DEFAULT_ACTION_TIERS[facts.class], rule_id: null, expiry_hours: settings.expiry_hours };
}

/** Canonical JSON (sorted keys, undefined dropped) that approval payload hashes are taken over. */
export function canonicalJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      const record = input as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, walk(record[key])]));
    }
    return input;
  };
  return JSON.stringify(walk(value) ?? null);
}

/** Session status badge for a session with a pending deferred request. */
export const WAITING_APPROVAL = "waiting_approval" as const;

export type ActionClass = z.infer<typeof ActionClassSchema>;
export type ApprovalTier = z.infer<typeof ApprovalTierSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type ApprovalProvenance = z.infer<typeof ApprovalProvenanceSchema>;
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;
export type ApprovalGrantScope = z.infer<typeof ApprovalGrantScopeSchema>;
export type ApprovalDelivery = z.infer<typeof ApprovalDeliverySchema>;
export type ApprovalOrigin = z.infer<typeof ApprovalOriginSchema>;
export type ApprovalExecution = z.infer<typeof ApprovalExecutionSchema>;
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;
export type AgentPolicyRule = z.infer<typeof AgentPolicyRuleSchema>;
export type AgentBudget = z.infer<typeof AgentBudgetSchema>;
export type AgentPolicySettings = z.infer<typeof AgentPolicySettingsSchema>;
