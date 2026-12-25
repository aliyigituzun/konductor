import type {
  EnvironmentCapabilities,
  EnvironmentKind,
  EnvironmentProviderSettings,
  EnvironmentRecord,
  EnvironmentSpec,
  EnvironmentState,
} from "@konductor/schema";
import type { ExecOptions, ExecResult, ProcessLauncher } from "./process.js";

/** Resolves a host secret reference (`*_secret_ref`) to its value, or null when unset. */
export type SecretReader = (ref: string) => Promise<string | null>;

export type SyncBackResult = { pushed: boolean; detail: string };

export type SyncBackOptions = { branch: string; message?: string; token?: string | null };

/**
 * A provisioned environment. The host persists `id`, `kind`, `external_id`, and
 * `workdir` into the `environments` table (see `recordFields`); this package never
 * touches the store.
 */
export interface EnvironmentHandle extends ProcessLauncher {
  readonly id: string;
  readonly kind: EnvironmentKind;
  /** Provider-side id: container id, sandbox id, managed environment id. */
  readonly external_id: string | null;
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  /**
   * Push `branch` to the project's remote, committing pending changes first when
   * `message` is given. `token` is the GitHub credential the host chose for this
   * push (the requester's, or the bot's); it is passed to that one git command and
   * never written into the checkout.
   */
  syncBack(opts: SyncBackOptions): Promise<SyncBackResult>;
  suspend(): Promise<void>;
  resume(): Promise<void>;
  /**
   * Tear the environment down. Kinds with a host checkout keep a dirty checkout
   * unless `force` is set.
   */
  destroy(opts?: { force?: boolean }): Promise<void>;
  status(): Promise<EnvironmentState>;
  /** argv that opens an interactive shell/tmux inside the env for takeover, or null. */
  takeoverCommand(innerArgv: string[]): string[] | null;
  /**
   * Whether a person can attach a terminal to an agent in this environment right now.
   * Checked before a takeover stops the running agent; `reason` is shown to them.
   */
  attachSupport(): Promise<Availability>;
}

export type ProvisionContext = {
  /** The environment record id. */
  id: string;
  /** The session it is for, when known; fleet tasks share the session's trace. */
  session_id?: string | null;
  spec: EnvironmentSpec;
  /** The project's checkout on the host. */
  repo_path: string;
  /** Clone/push URL for remote kinds (https). */
  repo_remote_url: string | null;
  settings: EnvironmentProviderSettings;
  secrets: SecretReader;
  onLog?: (line: string) => void;
};

export type ReattachContext = ProvisionContext & { external_id: string | null; workdir: string | null };

export type Availability = { ok: boolean; reason?: string };

export interface EnvironmentProvider {
  readonly kind: EnvironmentKind;
  readonly capabilities: EnvironmentCapabilities;
  available(settings: EnvironmentProviderSettings, secrets: SecretReader): Promise<Availability>;
  provision(ctx: ProvisionContext): Promise<EnvironmentHandle>;
  /** Rebuild a handle for an existing environment, e.g. after a host restart. */
  reattach(ctx: ReattachContext): Promise<EnvironmentHandle>;
}

/** Why a kind without a terminal path cannot be taken over, in operator words. */
export function attachUnsupported(kind: EnvironmentKind): Availability {
  const names: Partial<Record<EnvironmentKind, string>> = { e2b: "an E2B sandbox", daytona: "a Daytona sandbox", modal: "a Modal sandbox", managed: "Claude Managed Agents", fleet: "a fleet machine" };
  return { ok: false, reason: `This agent runs in ${names[kind] ?? `a ${kind} environment`}, which has no terminal to attach to.` };
}

export class EnvironmentError extends Error {
  constructor(
    message: string,
    readonly kind?: EnvironmentKind,
  ) {
    super(message);
    this.name = "EnvironmentError";
  }
}

/**
 * The environment still exists, but its machine is offline. Reattaching works again
 * once the machine is back, so it must not be replaced meanwhile.
 */
export class EnvironmentUnreachableError extends EnvironmentError {
  constructor(
    message: string,
    kind: EnvironmentKind,
    /** Good for `destroy`, which does not need the machine. */
    readonly handle: EnvironmentHandle,
  ) {
    super(message, kind);
    this.name = "EnvironmentUnreachableError";
  }
}

/** The fields of an `EnvironmentRecord` a handle determines, for the host to persist. */
export function recordFields(
  handle: EnvironmentHandle,
  state: EnvironmentState = "ready",
): Pick<EnvironmentRecord, "external_id" | "workdir" | "state"> {
  return { external_id: handle.external_id, workdir: handle.workdir, state };
}
