import { z } from "zod";
import { EnvironmentKindSchema } from "./environment.js";

/**
 * `local`: on the operator's machine, loopback only (v1 behavior).
 * `server`: on a shared machine that a team reaches at `public_url`.
 */
export const InstanceModeSchema = z.enum(["local", "server"]);

/** `terminated_upstream`: a reverse proxy or tunnel terminates TLS in front of the host. */
export const InstanceTlsSchema = z.enum(["none", "terminated_upstream"]);

/** Stored in the host/local configuration scope. */
export const InstanceSettingsSchema = z.object({
  mode: InstanceModeSchema.default("local"),
  public_url: z.string().url().nullable().default(null),
  bind_host: z.string().default("127.0.0.1"),
  bind_port: z.number().int().min(1).max(65535).nullable().default(null),
  tls: InstanceTlsSchema.default("none"),
  default_environment: EnvironmentKindSchema.default("worktree"),
  /** Set once `konductor setup --server` or the onboarding server path completed. */
  configured_at: z.string().datetime().nullable().default(null),
});

/** A client-side record of a server instance, kept in `~/.konductor/remotes.json`. */
export const RemoteSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "remote name must be kebab/snake case"),
  url: z.string().url(),
  /** Secret file (client secrets dir) holding the member's access token. */
  token_ref: z.string(),
  user_email: z.string().nullable().default(null),
  default_project_id: z.string().nullable().default(null),
  added_at: z.string().datetime(),
});

export const RemotesFileSchema = z.object({
  schema_version: z.literal("1.0.0").default("1.0.0"),
  current: z.string().nullable().default(null),
  remotes: z.array(RemoteSchema).default([]),
});

/** What `GET /api/instance` tells a browser or CLI about the instance it reached. */
export const InstanceInfoSchema = z.object({
  mode: InstanceModeSchema,
  public_url: z.string().nullable(),
  configured: z.boolean(),
  authentication_enabled: z.boolean(),
  version: z.string(),
  mcp_url: z.string().nullable(),
});

export type InstanceMode = z.infer<typeof InstanceModeSchema>;
export type InstanceTls = z.infer<typeof InstanceTlsSchema>;
export type InstanceSettings = z.infer<typeof InstanceSettingsSchema>;
export type Remote = z.infer<typeof RemoteSchema>;
export type RemotesFile = z.infer<typeof RemotesFileSchema>;
export type InstanceInfo = z.infer<typeof InstanceInfoSchema>;
