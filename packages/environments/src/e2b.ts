import type { EnvironmentCapabilities, EnvironmentState } from "@konductor/schema";
import { pidfileCommand, shellJoin, type ExecResult } from "./process.js";
import {
  defaultSdkLoader,
  loadSdk,
  provisionRemote,
  remoteAvailability,
  requireSecret,
  RemoteSandboxHandle,
  type SandboxDriver,
  type SdkLoader,
} from "./sandbox.js";
import { EnvironmentError, type EnvironmentProvider, type ProvisionContext, type ReattachContext } from "./types.js";

/*
 * Structural subset of the `e2b` JS SDK (verified against e2b@2.55 type definitions):
 * `Sandbox.create(template?, opts)`, `Sandbox.connect(id, opts)` (resumes a paused
 * sandbox), `Sandbox.getInfo(id, opts)`, `sandbox.commands.run(cmd, { background: true,
 * stdin: true, onStdout, onStderr, timeoutMs: 0 })` returning a `CommandHandle`
 * (`pid`, `wait()`, `kill()`, `sendStdin()`, `closeStdin()`), `sandbox.pause()`,
 * `sandbox.setTimeout()`, `sandbox.kill()`.
 */
type E2BCommandResult = { exitCode: number; stdout: string; stderr: string };
type E2BCommandHandle = {
  pid: number;
  wait(): Promise<E2BCommandResult>;
  kill(): Promise<boolean>;
  sendStdin(data: string): Promise<void>;
  closeStdin?(): Promise<void>;
};
type E2BRunOpts = {
  background?: boolean;
  stdin?: boolean;
  cwd?: string;
  envs?: Record<string, string>;
  timeoutMs?: number;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
};
export type E2BSandbox = {
  sandboxId: string;
  commands: { run(cmd: string, opts?: E2BRunOpts): Promise<E2BCommandHandle | E2BCommandResult> };
  setTimeout(timeoutMs: number): Promise<void>;
  pause?(): Promise<boolean>;
  betaPause?(): Promise<boolean>;
  kill(): Promise<boolean>;
};
type E2BOpts = { apiKey: string; [key: string]: unknown };
export type E2BModule = {
  Sandbox: {
    create(templateOrOpts: string | E2BOpts, opts?: E2BOpts): Promise<E2BSandbox>;
    connect(sandboxId: string, opts: E2BOpts): Promise<E2BSandbox>;
    getInfo(sandboxId: string, opts: E2BOpts): Promise<{ state: "running" | "paused" }>;
    kill(sandboxId: string, opts: E2BOpts): Promise<boolean>;
  };
};

export const E2B_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: false,
  requires_public_mcp: true,
  remote: true,
};

/** Checkout path in the default E2B template (user `user`). */
export const E2B_WORKDIR = "/home/user/workspace";
/** Sandbox lifetime per extension. TODO: Hobby plans cap a sandbox at 1h, Pro at 24h. */
const E2B_TIMEOUT_MS = 60 * 60_000;
const KEEPALIVE_MS = 5 * 60_000;

function isNotFound(error: unknown): boolean {
  return error instanceof Error && /not ?found/i.test(`${error.name} ${error.message}`);
}

/** CommandExitError (non-zero exit) carries the result; anything else is a real failure. */
function asResult(error: unknown): E2BCommandResult | null {
  if (error && typeof error === "object" && "exitCode" in error && typeof (error as E2BCommandResult).exitCode === "number") {
    const e = error as E2BCommandResult;
    return { exitCode: e.exitCode, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
  return null;
}

export class E2BDriver implements SandboxDriver {
  private active = 0;
  private keepalive: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly sdk: E2BModule,
    private readonly apiKey: string,
    readonly sandboxId: string,
    private sandbox: E2BSandbox | null,
  ) {}

  /** Lazily connects so a reattach does not resume a paused sandbox until it is used. */
  private async box(): Promise<E2BSandbox> {
    if (!this.sandbox) this.sandbox = await this.sdk.Sandbox.connect(this.sandboxId, { apiKey: this.apiKey });
    return this.sandbox;
  }

  // E2B sandboxes have an absolute lifetime; extend it while a harness is running so a
  // long agent turn is not paused under it.
  private track(delta: number): void {
    this.active += delta;
    if (this.active > 0 && !this.keepalive) {
      this.keepalive = setInterval(() => {
        void this.sandbox?.setTimeout(E2B_TIMEOUT_MS).catch(() => {});
      }, KEEPALIVE_MS);
      this.keepalive.unref?.();
    } else if (this.active <= 0 && this.keepalive) {
      clearInterval(this.keepalive);
      this.keepalive = null;
    }
  }

  async start(argv: string[], opts: { cwd: string; env: Record<string, string> }, sinks: { stdout(c: string): void; stderr(c: string): void }) {
    const box = await this.box();
    const handle = (await box.commands.run(pidfileCommand(argv, {}), {
      background: true,
      stdin: true,
      cwd: opts.cwd,
      envs: opts.env,
      timeoutMs: 0,
      onStdout: sinks.stdout,
      onStderr: sinks.stderr,
    })) as E2BCommandHandle;
    this.track(1);
    const exited = handle
      .wait()
      .then((result) => result.exitCode, (error: unknown) => asResult(error)?.exitCode ?? null)
      .finally(() => this.track(-1));
    return {
      pid: handle.pid,
      write: (chunk: string) => handle.sendStdin(chunk),
      closeStdin: async () => {
        await handle.closeStdin?.();
      },
      kill: async (signal: NodeJS.Signals) => {
        if (signal === "SIGKILL") {
          await handle.kill();
          return;
        }
        // The command runs via `exec`, so its pid is the harness itself.
        await box.commands.run(`kill -${signal.replace(/^SIG/, "")} ${handle.pid}`).catch(() => handle.kill());
      },
      exited,
    };
  }

  async run(argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<ExecResult> {
    const box = await this.box();
    try {
      const result = (await box.commands.run(shellJoin(argv), {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { envs: opts.env } : {}),
        timeoutMs: opts.timeoutMs ?? 0,
      })) as E2BCommandResult;
      return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const result = asResult(error);
      if (!result) throw error;
      return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    }
  }

  async pause(): Promise<void> {
    const box = await this.box();
    if (box.pause) await box.pause();
    else if (box.betaPause) await box.betaPause();
    else throw new EnvironmentError("This e2b SDK version cannot pause sandboxes.", "e2b");
    this.sandbox = null;
  }

  async resume(): Promise<void> {
    this.sandbox = await this.sdk.Sandbox.connect(this.sandboxId, { apiKey: this.apiKey });
    await this.sandbox.setTimeout(E2B_TIMEOUT_MS).catch(() => {});
  }

  async destroy(): Promise<void> {
    if (this.keepalive) clearInterval(this.keepalive);
    await this.sdk.Sandbox.kill(this.sandboxId, { apiKey: this.apiKey });
    this.sandbox = null;
  }

  async state(): Promise<EnvironmentState> {
    try {
      const info = await this.sdk.Sandbox.getInfo(this.sandboxId, { apiKey: this.apiKey });
      return info.state === "paused" ? "suspended" : "ready";
    } catch (error) {
      if (isNotFound(error)) return "destroyed";
      throw error;
    }
  }
}

export type E2BDeps = { loadSdk?: SdkLoader };

export function createE2BProvider(deps: E2BDeps = {}): EnvironmentProvider {
  const loader = deps.loadSdk ?? defaultSdkLoader;
  const open = async (ctx: ProvisionContext) => ({
    sdk: await loadSdk<E2BModule>(loader, "e2b", "e2b"),
    apiKey: await requireSecret(ctx.secrets, ctx.settings.e2b.api_key_secret_ref, "E2B API key", "e2b"),
  });

  return {
    kind: "e2b",
    capabilities: E2B_CAPABILITIES,
    available: (settings, secrets) =>
      remoteAvailability({
        kind: "e2b",
        enabled: settings.e2b.enabled,
        secretRef: settings.e2b.api_key_secret_ref,
        secretLabel: "API key",
        secrets,
        loader,
        sdk: "e2b",
      }),

    async provision(ctx) {
      const { sdk, apiKey } = await open(ctx);
      const template = ctx.spec.image ?? ctx.settings.e2b.template;
      const opts = {
        apiKey,
        envs: ctx.spec.env,
        metadata: { konductor_environment: ctx.id, konductor_project: ctx.spec.project_id },
        timeoutMs: E2B_TIMEOUT_MS,
        // Pause rather than kill when the lifetime runs out, so work is not lost.
        lifecycle: { onTimeout: "pause" },
      };
      return provisionRemote("e2b", ctx, E2B_WORKDIR, async () => {
        const sandbox = template ? await sdk.Sandbox.create(template, opts) : await sdk.Sandbox.create(opts);
        return new E2BDriver(sdk, apiKey, sandbox.sandboxId, sandbox);
      });
    },

    async reattach(ctx: ReattachContext) {
      if (!ctx.external_id) throw new EnvironmentError("The e2b environment has no sandbox id to reattach to.", "e2b");
      const { sdk, apiKey } = await open(ctx);
      const driver = new E2BDriver(sdk, apiKey, ctx.external_id, null);
      return new RemoteSandboxHandle("e2b", ctx.id, driver, ctx.workdir ?? E2B_WORKDIR, ctx.spec.env, ctx.settings, ctx.secrets);
    },
  };
}
