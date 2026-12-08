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
 * Structural subset of `@daytonaio/sdk` (verified against 0.238 type definitions):
 * `new Daytona({ apiKey, apiUrl })`, `daytona.create(params, { timeout })`,
 * `daytona.get(id)`, `sandbox.process.executeCommand(cmd, cwd, env, timeoutSec)`,
 * sessions (`createSession`, `executeSessionCommand(id, { command, runAsync })`,
 * streaming `getSessionCommandLogs(id, cmdId, onStdout, onStderr)`,
 * `sendSessionCommandInput`, `getSessionCommand` for the exit code, `deleteSession`),
 * `sandbox.stop()/start()/delete()/refreshData()`, `sandbox.state`.
 */
type DaytonaProcess = {
  executeCommand(command: string, cwd?: string, env?: Record<string, string>, timeout?: number): Promise<{ exitCode: number; result: string }>;
  createSession(sessionId: string): Promise<void>;
  executeSessionCommand(sessionId: string, req: { command: string; runAsync?: boolean }, timeout?: number): Promise<{ cmdId?: string }>;
  getSessionCommandLogs(sessionId: string, commandId: string, onStdout: (chunk: string) => void, onStderr: (chunk: string) => void): Promise<void>;
  sendSessionCommandInput(sessionId: string, commandId: string, data: string): Promise<void>;
  getSessionCommand(sessionId: string, commandId: string): Promise<{ exitCode?: number | null | undefined }>;
  deleteSession(sessionId: string): Promise<void>;
};
export type DaytonaSandbox = {
  id: string;
  state?: string;
  process: DaytonaProcess;
  getUserHomeDir?(): Promise<string | undefined>;
  start(timeout?: number): Promise<void>;
  stop(timeout?: number): Promise<void>;
  delete(timeout?: number): Promise<void>;
  refreshData(): Promise<void>;
};
export type DaytonaClient = {
  create(params: Record<string, unknown>, options?: { timeout?: number }): Promise<DaytonaSandbox>;
  get(sandboxIdOrName: string): Promise<DaytonaSandbox>;
};
export type DaytonaModule = { Daytona: new (config: { apiKey: string; apiUrl?: string }) => DaytonaClient };

export const DAYTONA_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: false,
  requires_public_mcp: true,
  remote: true,
};

export const DAYTONA_DEFAULT_WORKDIR = "/home/daytona/workspace";

export function mapDaytonaState(state: string | undefined): EnvironmentState {
  switch (state) {
    case "started":
      return "ready";
    case "stopped":
    case "stopping":
    case "paused":
    case "pausing":
    case "archived":
    case "archiving":
      return "suspended";
    case "destroyed":
    case "destroying":
      return "destroyed";
    case "error":
    case "build_failed":
      return "failed";
    default:
      return "provisioning";
  }
}

export class DaytonaDriver implements SandboxDriver {
  private seq = 0;

  constructor(
    private readonly sandbox: DaytonaSandbox,
    private readonly pollMs = 1_000,
  ) {}

  get sandboxId(): string {
    return this.sandbox.id;
  }

  async homeDir(): Promise<string | undefined> {
    return this.sandbox.getUserHomeDir?.();
  }

  // Daytona has no streaming exec with stdin, but session commands do: each spawned
  // process gets its own session so deleting the session kills exactly that process.
  async start(argv: string[], opts: { cwd: string; env: Record<string, string> }, sinks: { stdout(c: string): void; stderr(c: string): void }) {
    const proc = this.sandbox.process;
    const sessionId = `konductor-${Date.now().toString(36)}-${++this.seq}`;
    await proc.createSession(sessionId);
    const started = await proc.executeSessionCommand(sessionId, {
      command: pidfileCommand(argv, { cwd: opts.cwd, env: opts.env }),
      runAsync: true,
    });
    const cmdId = started.cmdId;
    if (!cmdId) throw new EnvironmentError("Daytona did not return a command id for the session command.", "daytona");

    void proc.getSessionCommandLogs(sessionId, cmdId, sinks.stdout, sinks.stderr).catch(() => {});
    let killed = false;
    const exited = (async () => {
      for (;;) {
        if (killed) return null;
        try {
          const command = await proc.getSessionCommand(sessionId, cmdId);
          if (command.exitCode !== undefined && command.exitCode !== null) return command.exitCode;
        } catch {
          return null; // session deleted or sandbox gone
        }
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
      }
    })();
    void exited.then(() => proc.deleteSession(sessionId).catch(() => {}));

    return {
      write: (chunk: string) => proc.sendSessionCommandInput(sessionId, cmdId, chunk),
      // TODO(daytona): the session API has no stdin EOF; harnesses here use long-lived
      // line protocols, so closing stdin is a no-op.
      closeStdin: async () => {},
      kill: async () => {
        killed = true;
        await proc.deleteSession(sessionId);
      },
      exited,
    };
  }

  async run(argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<ExecResult> {
    const result = await this.sandbox.process.executeCommand(
      shellJoin(argv),
      opts.cwd,
      opts.env,
      opts.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : 0,
    );
    // executeCommand returns combined output in `result`.
    return { code: result.exitCode, stdout: result.result, stderr: "" };
  }

  /** Stopping keeps the filesystem; memory state is not kept. */
  pause(): Promise<void> {
    return this.sandbox.stop();
  }

  resume(): Promise<void> {
    return this.sandbox.start();
  }

  destroy(): Promise<void> {
    return this.sandbox.delete();
  }

  async state(): Promise<EnvironmentState> {
    try {
      await this.sandbox.refreshData();
    } catch (error) {
      if (error instanceof Error && /not ?found|404/i.test(error.message)) return "destroyed";
      throw error;
    }
    return mapDaytonaState(this.sandbox.state);
  }
}

export type DaytonaDeps = { loadSdk?: SdkLoader; pollMs?: number };

export function createDaytonaProvider(deps: DaytonaDeps = {}): EnvironmentProvider {
  const loader = deps.loadSdk ?? defaultSdkLoader;
  const client = async (ctx: ProvisionContext): Promise<DaytonaClient> => {
    const sdk = await loadSdk<DaytonaModule>(loader, "@daytonaio/sdk", "daytona");
    const apiKey = await requireSecret(ctx.secrets, ctx.settings.daytona.api_key_secret_ref, "Daytona API key", "daytona");
    return new sdk.Daytona({ apiKey, ...(ctx.settings.daytona.api_url ? { apiUrl: ctx.settings.daytona.api_url } : {}) });
  };

  return {
    kind: "daytona",
    capabilities: DAYTONA_CAPABILITIES,
    available: (settings, secrets) =>
      remoteAvailability({
        kind: "daytona",
        enabled: settings.daytona.enabled,
        secretRef: settings.daytona.api_key_secret_ref,
        secretLabel: "API key",
        secrets,
        loader,
        sdk: "@daytonaio/sdk",
      }),

    async provision(ctx) {
      const daytona = await client(ctx);
      const image = ctx.spec.image ?? ctx.settings.daytona.image;
      const params: Record<string, unknown> = {
        envVars: ctx.spec.env,
        labels: { "konductor.environment": ctx.id, "konductor.project": ctx.spec.project_id },
        // Daytona's auto-stop is idle-based, which matches the spec's idle suspend.
        autoStopInterval: ctx.spec.idle_suspend_minutes ?? 0,
        ...(image ? { image } : {}),
      };
      return provisionRemote(
        "daytona",
        ctx,
        async (driver) => {
          const home = await (driver as DaytonaDriver).homeDir().catch(() => undefined);
          return home ? `${home.replace(/\/$/, "")}/workspace` : DAYTONA_DEFAULT_WORKDIR;
        },
        async () => {
          const sandbox = await daytona.create(params, { timeout: 600 });
          return new DaytonaDriver(sandbox, deps.pollMs);
        },
      );
    },

    async reattach(ctx: ReattachContext) {
      if (!ctx.external_id) throw new EnvironmentError("The daytona environment has no sandbox id to reattach to.", "daytona");
      const sandbox = await (await client(ctx)).get(ctx.external_id);
      const driver = new DaytonaDriver(sandbox, deps.pollMs);
      return new RemoteSandboxHandle("daytona", ctx.id, driver, ctx.workdir ?? DAYTONA_DEFAULT_WORKDIR, ctx.spec.env, ctx.settings, ctx.secrets);
    },
  };
}
