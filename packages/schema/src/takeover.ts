import { z } from "zod";
import { EnvironmentKindSchema } from "./environment.js";
import { SshAccessSchema } from "./instance.js";

/** The machine whose tmux server holds the agent's window. */
export const ExecutionHostSchema = z.object({
  /**
   * `local`: the host of a local instance. `remote`: the host of a server instance.
   * `environment`: the agent runs inside its own container, reached through a window
   * in the host's tmux.
   */
  kind: z.enum(["local", "remote", "environment"]),
  hostname: z.string(),
  environment: EnvironmentKindSchema,
  /** The Konductor host itself runs in a container, so its tmux is not on the machine SSH reaches. */
  containerized: z.boolean(),
});

/** Where a takeover happens, known before it starts. */
export const TakeoverTargetSchema = z.object({
  execution_host: ExecutionHostSchema,
  ssh: SshAccessSchema.nullable(),
  /** Why no SSH command can be given; null when one can. */
  ssh_problem: z.enum(["not_configured", "container_unnamed"]).nullable(),
});

export const TakeoverAttachSchema = TakeoverTargetSchema.extend({
  /** Run in a shell on the execution host (inside its container when `containerized`). */
  command: z.string(),
  /** The same attach over SSH, from any computer that can reach the host. */
  ssh_command: z.string().nullable(),
});

/**
 * `GET /sessions/:id/takeover`. Reading it never starts or changes a run.
 * `ready`: a takeover can start. `active`: the agent is already in tmux; `attach` is set.
 */
export const TakeoverStatusSchema = z.object({
  state: z.enum(["ready", "active", "unavailable"]),
  reason: z.string().nullable(),
  hint: z.string().nullable(),
  target: TakeoverTargetSchema,
  attach: TakeoverAttachSchema.nullable(),
});

export type ExecutionHost = z.infer<typeof ExecutionHostSchema>;
export type TakeoverTarget = z.infer<typeof TakeoverTargetSchema>;
export type TakeoverAttach = z.infer<typeof TakeoverAttachSchema>;
export type TakeoverStatus = z.infer<typeof TakeoverStatusSchema>;
