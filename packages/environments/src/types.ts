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
  /** Push `branch` to the project's remote, committing pending changes first when `message` is given. */
  syncBack(opts: { branch: string; message?: string }): Promise<SyncBackResult>;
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
}

export type ProvisionContext = {
  /** The environment record id. */
  id: string;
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

export class EnvironmentError extends Error {
  constructor(
    message: string,
    readonly kind?: EnvironmentKind,
  ) {
    super(message);
    this.name = "EnvironmentError";
  }
}

/** The fields of an `EnvironmentRecord` a handle determines, for the host to persist. */
export function recordFields(
  handle: EnvironmentHandle,
  state: EnvironmentState = "ready",
): Pick<EnvironmentRecord, "external_id" | "workdir" | "state"> {
  return { external_id: handle.external_id, workdir: handle.workdir, state };
}
