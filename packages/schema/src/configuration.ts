import { z } from "zod";
import { UserPermissionSetSchema } from "./permissions.js";
import { EnvironmentProviderSettingsSchema } from "./environment.js";
import { InstanceSettingsSchema } from "./instance.js";

/** `host` has exactly one scope id, `local`: settings for this machine rather than a project. */
export const ConfigurationScopeTypeSchema = z.enum(["project_space", "project", "host"]);
export const HOST_SCOPE_ID = "local";
export const ThemePreferenceSchema = z.enum(["system", "light", "dark"]);

export const RemoteAccessSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  transport: z.literal("ssh_reverse_tunnel").default("ssh_reverse_tunnel"),
  ssh_host: z.string().default(""),
  ssh_user: z.string().default(""),
  local_host: z.literal("127.0.0.1").default("127.0.0.1"),
  local_port: z.number().int().min(1).max(65535).default(4096),
  remote_port: z.number().int().min(1).max(65535).default(4096),
});

export const AuthenticationSettingsSchema = z.object({
  enabled: z.boolean().default(false),
});

/** Public account data only. The GitHub token remains in host-only secret storage. */
export const GitHubConnectionSchema = z.object({
  login: z.string().min(1),
  name: z.string().nullable().default(null),
  avatar_url: z.string().url().nullable().default(null),
  connected_at: z.string().datetime(),
});

export const PortRangeSchema = z.object({
  start: z.number().int().min(1).max(65535),
  end: z.number().int().min(1).max(65535),
});

/** Ports the host may never hand to a preview, plus the pool previews are drawn from. */
export const PortSettingsSchema = z.object({
  reserved: z.array(PortRangeSchema.extend({ label: z.string().default("") })).default([]),
  preview_range: PortRangeSchema.default({ start: 4200, end: 4299 }),
});

export const IntegrationSettingsSchema = z.object({
  github: GitHubConnectionSchema.nullable().default(null),
});

/**
 * Which optional surfaces show up as dashboard tabs. Defaults to enabled so
 * existing configuration rows (parsed before this field existed) keep every
 * tab visible; onboarding is the only flow that turns one off.
 */
export const FeatureFlagsSchema = z.object({
  asset_manager_enabled: z.boolean().default(true),
  docs_manager_enabled: z.boolean().default(true),
  customer_endpoint_enabled: z.boolean().default(true),
});

export const ScopeConfigurationSchema = z.object({
  schema_version: z.literal("0.1.0"),
  scope_type: ConfigurationScopeTypeSchema,
  scope_id: z.string().min(1),
  general: z.object({
    theme: ThemePreferenceSchema.default("system"),
  }),
  remote: RemoteAccessSettingsSchema,
  auth: AuthenticationSettingsSchema,
  integrations: IntegrationSettingsSchema.default({ github: null }),
  ports: PortSettingsSchema.default({ reserved: [], preview_range: { start: 4200, end: 4299 } }),
  features: FeatureFlagsSchema.default({
    asset_manager_enabled: true,
    docs_manager_enabled: true,
    customer_endpoint_enabled: true,
  }),
  /** Meaningful on the `host`/`local` scope only: how this instance is exposed. */
  instance: InstanceSettingsSchema.default({}),
  /** Environment providers; credentials are host secret refs, never values. */
  environments: EnvironmentProviderSettingsSchema.default({}),
  updated_at: z.string().datetime(),
});

export const AuthUserRoleSchema = z.enum(["admin", "member"]);

/** Lowercase handle, unique within a Project Space: letters, digits, inner hyphens. */
export const USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const optionalText = (max: number) => z.string().trim().max(max).nullable().default(null);

/**
 * Everything a person says about themselves beyond the sign-in credential.
 * `display_name` (on the user) is the short name shown across the dashboard;
 * `full_name` is the long form, and `username` is the space-unique handle.
 */
export const AuthUserProfileSchema = z.object({
  full_name: optionalText(120),
  username: z.string().regex(USERNAME_PATTERN, "Usernames use 1–39 lowercase letters, digits, or inner hyphens.").nullable().default(null),
  pronouns: optionalText(40),
  job_title: optionalText(80),
  bio: optionalText(500),
  location: optionalText(80),
  timezone: z.string().refine(isTimeZone, "Unknown IANA time zone.").nullable().default(null),
});

/** Where uploaded user media lives. Only `local` is implemented; `s3` is reserved. */
export const MediaStorageKindSchema = z.enum(["local", "s3"]);
export const AvatarContentTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** Pointer to an uploaded profile picture; the bytes stay in media storage. */
export const AuthUserAvatarSchema = z.object({
  storage: MediaStorageKindSchema,
  key: z.string().min(1),
  content_type: AvatarContentTypeSchema,
  size_bytes: z.number().int().positive().max(AVATAR_MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  updated_at: z.string().datetime(),
});

/** A user's own GitHub account. Public data only; the token stays in host secrets. */
export const UserGitHubAccountSchema = GitHubConnectionSchema.extend({
  id: z.number().int().nullable().default(null),
  html_url: z.string().url().nullable().default(null),
  /** `app_user`: a GitHub App user token (server instances). `pat`: a personal access token (local instances only). */
  token_kind: z.enum(["app_user", "pat"]).default("pat"),
});

/**
 * Members carry per-project permission sets; administrators have full access and
 * keep the list empty (see permissions.ts).
 */
export const AuthUserSchema = z.object({
  schema_version: z.literal("0.1.0"),
  id: z.string().uuid(),
  scope_type: ConfigurationScopeTypeSchema,
  scope_id: z.string().min(1),
  display_name: z.string().min(1),
  email: z.string().email(),
  role: AuthUserRoleSchema,
  profile: AuthUserProfileSchema.default({}),
  avatar: AuthUserAvatarSchema.nullable().default(null),
  github: UserGitHubAccountSchema.nullable().default(null),
  permission_sets: z.array(UserPermissionSetSchema).default([]),
  /** Personal phase shortcuts used by the to-do workspace. */
  pinned_todo_phase_ids: z.array(z.string()).default([]),
  status: z.enum(["active", "disabled"]).default("active"),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const ConfigurationStateSchema = z.object({
  settings: ScopeConfigurationSchema,
  users: z.array(AuthUserSchema),
});

export type ConfigurationScopeType = z.infer<typeof ConfigurationScopeTypeSchema>;
export type ThemePreference = z.infer<typeof ThemePreferenceSchema>;
export type RemoteAccessSettings = z.infer<typeof RemoteAccessSettingsSchema>;
export type AuthenticationSettings = z.infer<typeof AuthenticationSettingsSchema>;
export type GitHubConnection = z.infer<typeof GitHubConnectionSchema>;
export type IntegrationSettings = z.infer<typeof IntegrationSettingsSchema>;
export type FeatureFlags = z.infer<typeof FeatureFlagsSchema>;
export type PortRange = z.infer<typeof PortRangeSchema>;
export type PortSettings = z.infer<typeof PortSettingsSchema>;
export type ScopeConfiguration = z.infer<typeof ScopeConfigurationSchema>;
export type AuthUserRole = z.infer<typeof AuthUserRoleSchema>;
export type AuthUser = z.infer<typeof AuthUserSchema>;
export type AuthUserProfile = z.infer<typeof AuthUserProfileSchema>;
export type AuthUserAvatar = z.infer<typeof AuthUserAvatarSchema>;
export type AvatarContentType = z.infer<typeof AvatarContentTypeSchema>;
export type MediaStorageKind = z.infer<typeof MediaStorageKindSchema>;
export type UserGitHubAccount = z.infer<typeof UserGitHubAccountSchema>;
export type ConfigurationState = z.infer<typeof ConfigurationStateSchema>;
