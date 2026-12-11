import { z } from "zod";

/**
 * Capabilities are intentionally explicit. Avoid broad read/write booleans: new
 * surfaces should add a new capability so existing tokens never gain authority
 * merely because Konductor learned a feature.
 */
export const TokenPermissionSchema = z.enum([
  "project.read",
  "project.configure",
  "status.read",
  "status.write",
  "decisions.read",
  "decisions.write",
  // Resolving a decision settles it for the team, so it is separate from raising one.
  "decisions.resolve",
  "updates.read",
  "updates.write",
  "runs.read",
  "runs.launch",
  "runs.message",
  "runs.stop",
  "assets.read",
  "assets.write",
  "assets.delete",
  "files.read",
  "files.write",
  "tokens.read",
  "tokens.manage",
  "audit.read",
  // Project memory: read (search/get), write (create, update, supersede), and
  // manage (archive/forget, consolidate). Agents get read and write; forgetting is
  // an operator capability.
  "memory.read",
  "memory.write",
  "memory.manage",
]);

export const TOKEN_PERMISSIONS = TokenPermissionSchema.options;

export const TokenRoleSchema = z.enum([
  "observer",
  "contributor",
  "operator",
  "administrator",
  "custom",
]);

export const TOKEN_ROLE_PERMISSIONS = {
  observer: [
    "project.read",
    "status.read",
    "decisions.read",
    "updates.read",
    "runs.read",
    "assets.read",
    "files.read",
    "memory.read",
  ],
  contributor: [
    "project.read",
    "status.read",
    "status.write",
    "decisions.read",
    "decisions.write",
    "updates.read",
    "updates.write",
    "runs.read",
    "assets.read",
    "assets.write",
    "files.read",
    "memory.read",
    "memory.write",
  ],
  operator: [
    "project.read",
    "project.configure",
    "status.read",
    "status.write",
    "decisions.read",
    "decisions.write",
    "decisions.resolve",
    "updates.read",
    "updates.write",
    "runs.read",
    "runs.launch",
    "runs.message",
    "runs.stop",
    "assets.read",
    "assets.write",
    "assets.delete",
    "files.read",
    "files.write",
    "tokens.read",
    "audit.read",
    "memory.read",
    "memory.write",
    "memory.manage",
  ],
  administrator: TokenPermissionSchema.options,
} as const satisfies Record<Exclude<z.infer<typeof TokenRoleSchema>, "custom">, readonly z.infer<typeof TokenPermissionSchema>[]>;

/** What `konductor connect` gives agents on a member's machine: contributor, never resolve/manage/delete. */
export const DELEGATED_TOKEN_PERMISSIONS: readonly z.infer<typeof TokenPermissionSchema>[] = TOKEN_ROLE_PERMISSIONS.contributor;

export const TokenProjectGrantSchema = z.object({
  /** Stable project id from konductor.config.json / the machine registry. */
  project_id: z.string().min(1),
  /** Reserved namespace link for persisted Project Profiles. */
  project_profile_id: z.string().min(1).nullable().default(null),
  role: TokenRoleSchema,
  /** Expanded and persisted so authorization never depends on changing role definitions. */
  permissions: z.array(TokenPermissionSchema),
});

/**
 * `internal`: Konductor-managed, bound to one agent profile (and, for an instance
 * session with a requester, to that session). `external`: issued to a person or
 * tool. `delegated`: issued by `konductor connect` for agents on a member's own
 * machine; it acts for that member and never carries decision, memory-manage, or
 * asset-delete authority.
 */
export const AccessTokenKindSchema = z.enum(["internal", "external", "delegated"]);

export const AccessTokenRecordSchema = z.object({
  schema_version: z.literal("0.1.0"),
  id: z.string().uuid(),
  prefix: z.string().min(1),
  token_hash: z.string().regex(/^[a-f0-9]{64}$/),
  kind: AccessTokenKindSchema,
  name: z.string().min(1),
  /** Set only for Konductor-managed internal agent identities. */
  agent_profile_id: z.string().min(1).nullable(),
  /** Instance session this internal token was minted for; null for profile-wide tokens. */
  session_id: z.string().min(1).nullable().default(null),
  /**
   * The person this token acts for. Every call is capped by that user's current
   * project permissions (rule R1), and disabling the user stops the token.
   */
  on_behalf_of_user_id: z.string().min(1).nullable().default(null),
  grants: z.array(TokenProjectGrantSchema).min(1),
  created_at: z.string().datetime(),
  created_by: z.string().min(1),
  expires_at: z.string().datetime().nullable(),
  last_used_at: z.string().datetime().nullable(),
  use_count: z.number().int().nonnegative(),
  revoked_at: z.string().datetime().nullable(),
  revoked_by: z.string().nullable(),
  revoke_reason: z.string().nullable(),
});

export const AccessTokenSummarySchema = AccessTokenRecordSchema.omit({ token_hash: true });

export const TokenAuditOutcomeSchema = z.enum(["allowed", "denied", "error"]);

export const TokenAuditEventSchema = z.object({
  schema_version: z.literal("0.1.0"),
  id: z.string().uuid(),
  at: z.string().datetime(),
  actor_token_id: z.string().uuid().nullable(),
  actor_kind: z.enum(["internal", "external", "delegated", "local_operator", "system"]),
  actor_label: z.string().min(1),
  project_id: z.string().nullable(),
  agent_profile_id: z.string().nullable(),
  action: z.string().min(1),
  permission: TokenPermissionSchema.nullable(),
  outcome: TokenAuditOutcomeSchema,
  target: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type TokenPermission = z.infer<typeof TokenPermissionSchema>;
export type TokenRole = z.infer<typeof TokenRoleSchema>;
export type TokenProjectGrant = z.infer<typeof TokenProjectGrantSchema>;
export type AccessTokenKind = z.infer<typeof AccessTokenKindSchema>;
export type AccessTokenRecord = z.infer<typeof AccessTokenRecordSchema>;
export type AccessTokenSummary = z.infer<typeof AccessTokenSummarySchema>;
export type TokenAuditEvent = z.infer<typeof TokenAuditEventSchema>;
