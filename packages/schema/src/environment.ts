import { z } from "zod";

/** Where a session's harness process and checkout live. */
export const EnvironmentKindSchema = z.enum([
  "local",
  "worktree",
  "docker",
  "e2b",
  "daytona",
  "modal",
  /** Claude Managed Agents: the provider hosts the agent loop and sandbox. */
  "managed",
]);

export const EnvironmentStateSchema = z.enum([
  "provisioning",
  "ready",
  "suspended",
  "failed",
  "destroyed",
]);

export const EnvironmentCapabilitiesSchema = z.object({
  /** State survives a suspend/resume cycle. */
  persistent: z.boolean(),
  /** The environment keeps running if the host process restarts. */
  survives_host_restart: z.boolean(),
  /** A tmux window can be opened inside it for takeover. */
  takeover: z.boolean(),
  /** The agent must reach the host's public /mcp endpoint instead of stdio MCP. */
  requires_public_mcp: z.boolean(),
  /** The kind cannot run on an instance's own laptop-only resources. */
  remote: z.boolean(),
});

/** What a session asks for when it needs an environment. */
export const EnvironmentSpecSchema = z.object({
  kind: EnvironmentKindSchema,
  project_id: z.string(),
  /** Branch to check out; created from `base_ref` when it does not exist. */
  branch: z.string().nullable().default(null),
  base_ref: z.string().nullable().default(null),
  /** Project repository to check out (`repositories`); null is the project's own. */
  repository_id: z.string().nullable().default(null),
  /** Container image (docker) or template id (sandbox providers). */
  image: z.string().nullable().default(null),
  env: z.record(z.string(), z.string()).default({}),
  /** Suspend after this many idle minutes; null keeps it up. */
  idle_suspend_minutes: z.number().int().positive().nullable().default(30),
});

export const EnvironmentRecordSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  kind: EnvironmentKindSchema,
  state: EnvironmentStateSchema,
  spec: EnvironmentSpecSchema,
  /** Provider-side id: container id, sandbox id, managed session id. */
  external_id: z.string().nullable().default(null),
  /** Checkout path inside the environment. */
  workdir: z.string().nullable().default(null),
  last_error: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

/**
 * Per-scope provider configuration. Credentials are never stored here: each
 * `*_secret_ref` names an entry in the host secrets directory.
 */
export const EnvironmentProviderSettingsSchema = z.object({
  default_kind: EnvironmentKindSchema.default("worktree"),
  docker: z
    .object({
      enabled: z.boolean().default(false),
      image: z.string().default("ghcr.io/konductor/agent-runtime:latest"),
      network: z.string().nullable().default(null),
    })
    .default({}),
  e2b: z
    .object({
      enabled: z.boolean().default(false),
      template: z.string().nullable().default(null),
      api_key_secret_ref: z.string().nullable().default(null),
    })
    .default({}),
  daytona: z
    .object({
      enabled: z.boolean().default(false),
      api_url: z.string().url().nullable().default(null),
      image: z.string().nullable().default(null),
      api_key_secret_ref: z.string().nullable().default(null),
    })
    .default({}),
  modal: z
    .object({
      enabled: z.boolean().default(false),
      app_name: z.string().default("konductor-agents"),
      image: z.string().nullable().default(null),
      token_secret_ref: z.string().nullable().default(null),
    })
    .default({}),
  managed: z
    .object({
      enabled: z.boolean().default(false),
      api_key_secret_ref: z.string().nullable().default(null),
    })
    .default({}),
  /** Deploy token remote kinds use to clone and push; a host secret ref. */
  git_token_secret_ref: z.string().nullable().default(null),
});

export type EnvironmentKind = z.infer<typeof EnvironmentKindSchema>;
export type EnvironmentState = z.infer<typeof EnvironmentStateSchema>;
export type EnvironmentCapabilities = z.infer<typeof EnvironmentCapabilitiesSchema>;
export type EnvironmentSpec = z.infer<typeof EnvironmentSpecSchema>;
export type EnvironmentRecord = z.infer<typeof EnvironmentRecordSchema>;
export type EnvironmentProviderSettings = z.infer<typeof EnvironmentProviderSettingsSchema>;
