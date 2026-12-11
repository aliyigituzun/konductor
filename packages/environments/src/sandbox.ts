import { worktreeBranch } from "@konductor/agents";
import type { EnvironmentKind, EnvironmentProviderSettings, EnvironmentState } from "@konductor/schema";
import { cloneScript, gitSyncBack } from "./git.js";
import { createBridgedProcess, type BridgedRemote, type BridgeSinks, type EnvProcess, type ExecOptions, type ExecResult } from "./process.js";
import {
  EnvironmentError,
  attachUnsupported,
  type Availability,
  type EnvironmentHandle,
  type ProvisionContext,
  type SecretReader,
  type SyncBackOptions,
  type SyncBackResult,
} from "./types.js";
import { environmentSlug } from "./worktree.js";

/**
 * The provider-specific half of a remote sandbox. Each SDK (E2B, Daytona, Modal) is
 * adapted to this shape; everything else (clone, push, the EnvProcess bridge) is shared.
 */
export interface SandboxDriver {
  readonly sandboxId: string;
  start(argv: string[], opts: { cwd: string; env: Record<string, string> }, sinks: BridgeSinks): Promise<BridgedRemote>;
  run(argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<ExecResult>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  destroy(): Promise<void>;
  state(): Promise<EnvironmentState>;
}

/** Loads an optional SDK by name. Injected in tests; defaults to dynamic import. */
export type SdkLoader = (name: string) => Promise<unknown>;

export const defaultSdkLoader: SdkLoader = async (name) => {
  // A variable specifier keeps tsc and bundlers from requiring the optional package.
  const specifier: string = name;
  return import(specifier);
};

export async function loadSdk<T>(loader: SdkLoader, name: string, kind: EnvironmentKind): Promise<T> {
  try {
    return (await loader(name)) as T;
  } catch (error) {
    throw new EnvironmentError(
      `The ${kind} environment needs the optional "${name}" package, which is not installed ` +
        `(${error instanceof Error ? error.message : String(error)}). Run \`bun add ${name}\` on the host.`,
      kind,
    );
  }
}

/** Shared availability checks for remote kinds: enabled, credentials present, SDK importable. */
export async function remoteAvailability(opts: {
  kind: EnvironmentKind;
  enabled: boolean;
  secretRef: string | null;
  secretLabel: string;
  secrets: SecretReader;
  loader: SdkLoader;
  sdk: string;
}): Promise<Availability> {
  if (!opts.enabled) return { ok: false, reason: `${opts.kind} environments are turned off in settings.` };
  if (!opts.secretRef) return { ok: false, reason: `No ${opts.secretLabel} secret is configured for ${opts.kind}.` };
  if (!(await opts.secrets(opts.secretRef))) {
    return { ok: false, reason: `The ${opts.secretLabel} secret "${opts.secretRef}" is empty or missing.` };
  }
  try {
    await opts.loader(opts.sdk);
  } catch {
    return { ok: false, reason: `The optional "${opts.sdk}" package is not installed on the host.` };
  }
  return { ok: true };
}

export async function requireSecret(secrets: SecretReader, ref: string | null, label: string, kind: EnvironmentKind): Promise<string> {
  const value = ref ? await secrets(ref) : null;
  if (!value) throw new EnvironmentError(`No ${label} is configured for ${kind} environments.`, kind);
  return value;
}

async function gitToken(settings: EnvironmentProviderSettings, secrets: SecretReader): Promise<string | null> {
  return settings.git_token_secret_ref ? secrets(settings.git_token_secret_ref) : null;
}

export class RemoteSandboxHandle implements EnvironmentHandle {
  constructor(
    readonly kind: EnvironmentKind,
    readonly id: string,
    private readonly driver: SandboxDriver,
    readonly workdir: string,
    private readonly baseEnv: Record<string, string>,
    private readonly settings: EnvironmentProviderSettings,
    private readonly secrets: SecretReader,
  ) {}

  get external_id(): string {
    return this.driver.sandboxId;
  }

  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): EnvProcess {
    const env = { ...this.baseEnv, ...(opts.env ?? {}) };
    return createBridgedProcess((sinks) => this.driver.start(argv, { cwd: opts.cwd ?? this.workdir, env }, sinks));
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.driver.run(argv, {
      cwd: opts.cwd ?? this.workdir,
      env: { ...this.baseEnv, ...(opts.env ?? {}) },
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  async syncBack(opts: SyncBackOptions): Promise<SyncBackResult> {
    const token = await gitToken(this.settings, this.secrets);
    return gitSyncBack((argv, execOpts) => this.exec(argv, execOpts), this.workdir, opts, { token });
  }

  suspend(): Promise<void> {
    return this.driver.pause();
  }

  resume(): Promise<void> {
    return this.driver.resume();
  }

  destroy(): Promise<void> {
    return this.driver.destroy();
  }

  status(): Promise<EnvironmentState> {
    return this.driver.state();
  }

  /** Remote sandboxes have no host-side attach command; takeover goes through the provider. */
  takeoverCommand(): null {
    return null;
  }

  async attachSupport(): Promise<Availability> {
    return attachUnsupported(this.kind);
  }
}

/** Branch a remote environment works on when the spec does not name one. */
export function remoteBranch(ctx: ProvisionContext): string {
  return ctx.spec.branch ?? worktreeBranch(environmentSlug(ctx.id));
}

/**
 * Create the sandbox, clone the project into `workdir` at the requested branch with
 * the deploy token, and wrap it as a handle. The sandbox is destroyed if the clone fails.
 */
export async function provisionRemote(
  kind: EnvironmentKind,
  ctx: ProvisionContext,
  workdir: string | ((driver: SandboxDriver) => Promise<string>),
  createDriver: () => Promise<SandboxDriver>,
): Promise<RemoteSandboxHandle> {
  if (!ctx.repo_remote_url) {
    throw new EnvironmentError(`The project has no remote URL, so a ${kind} sandbox cannot clone it.`, kind);
  }
  const token = await gitToken(ctx.settings, ctx.secrets);
  ctx.onLog?.(`Creating ${kind} sandbox`);
  const driver = await createDriver();
  try {
    const dir = typeof workdir === "string" ? workdir : await workdir(driver);
    ctx.onLog?.(`Cloning ${ctx.repo_remote_url} into ${dir}`);
    const clone = await driver.run(
      ["sh", "-c", cloneScript({ url: ctx.repo_remote_url, workdir: dir, branch: remoteBranch(ctx), baseRef: ctx.spec.base_ref, useToken: Boolean(token) })],
      { env: { GIT_TERMINAL_PROMPT: "0", ...(token ? { KONDUCTOR_GIT_TOKEN: token } : {}) }, timeoutMs: 10 * 60_000 },
    );
    if (clone.code !== 0) {
      throw new EnvironmentError(`Cloning the project into the ${kind} sandbox failed: ${(clone.stderr || clone.stdout).trim().slice(-500)}`, kind);
    }
    return new RemoteSandboxHandle(kind, ctx.id, driver, dir, ctx.spec.env, ctx.settings, ctx.secrets);
  } catch (error) {
    await driver.destroy().catch(() => {});
    throw error;
  }
}
