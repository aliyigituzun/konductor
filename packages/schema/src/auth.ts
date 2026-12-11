import { z } from "zod";
import { AuthUserRoleSchema, AuthUserSchema, type AuthUser } from "./configuration.js";

/**
 * Dashboard permissions. These govern what a signed-in operator may do through the
 * dashboard API; they are separate from agent access-token capabilities, which
 * govern what an agent may do through MCP.
 */
export const AuthPermissionSchema = z.enum([
  "projects:read",
  "projects:write",
  "projects:delete",
  "runs:read",
  "runs:manage",
  "files:read",
  "files:write",
  "assets:read",
  "assets:write",
  "reviews:read",
  "reviews:manage",
  "config:read",
  "config:write",
  "users:manage",
  "tokens:manage",
]);

/**
 * Role expansion for dashboard sessions. Members never delete projects, change
 * space configuration, manage users, or manage tokens space-wide; their project
 * writes are further narrowed by permission sets (`packages/api/src/auth/
 * project-policy.ts`), which can also grant `tokens.manage` on one project.
 */
export const AUTH_ROLE_PERMISSIONS = {
  admin: AuthPermissionSchema.options,
  member: [
    "projects:read",
    "projects:write",
    "runs:read",
    "runs:manage",
    "files:read",
    "files:write",
    "assets:read",
    "assets:write",
    "reviews:read",
    "reviews:manage",
    "config:read",
  ],
} as const satisfies Record<z.infer<typeof AuthUserRoleSchema>, readonly z.infer<typeof AuthPermissionSchema>[]>;

/** Stored per session; the browser only ever holds an encrypted, opaque cookie. */
export const AuthSessionSchema = z.object({
  schema_version: z.literal("0.1.0"),
  id: z.string().uuid(),
  user_id: z.string().uuid(),
  created_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  last_seen_at: z.string().datetime(),
  revoked_at: z.string().datetime().nullable().default(null),
  user_agent: z.string().nullable().default(null),
});

/** What the dashboard learns about the current session. */
export const AuthPrincipalSchema = z.object({
  user: AuthUserSchema,
  session_id: z.string().uuid(),
  permissions: z.array(AuthPermissionSchema),
});

export const AuthStatusSchema = z.object({
  /** False while no scope has authentication enabled: the dashboard stays open. */
  required: z.boolean(),
  principal: AuthPrincipalSchema.nullable(),
});

export type AuthPermission = z.infer<typeof AuthPermissionSchema>;
export type AuthSession = z.infer<typeof AuthSessionSchema>;
export type AuthPrincipal = z.infer<typeof AuthPrincipalSchema>;
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export interface AuthUserRemovalBlock {
  code: "OTHER_USERS_REMAIN" | "AUTHENTICATION_ENABLED";
  message: string;
}

/**
 * Why a user cannot be removed from their scope, or null when they can. Only the
 * last active administrator is ever blocked: first by the users who would be left
 * without one, then, as the last user, by authentication still being on.
 */
export function authUserRemovalBlock(
  user: Pick<AuthUser, "id" | "role" | "status">,
  users: ReadonlyArray<Pick<AuthUser, "id" | "role" | "status">>,
  authenticationEnabled: boolean,
): AuthUserRemovalBlock | null {
  if (user.role !== "admin" || user.status !== "active") return null;
  const others = users.filter((other) => other.id !== user.id);
  if (others.some((other) => other.role === "admin" && other.status === "active")) return null;
  if (others.length > 0) {
    return { code: "OTHER_USERS_REMAIN", message: "This is the only active administrator. Remove all other users first." };
  }
  if (authenticationEnabled) {
    return { code: "AUTHENTICATION_ENABLED", message: "This is the last user. Turn off authentication first." };
  }
  return null;
}
