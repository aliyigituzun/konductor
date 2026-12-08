import type { EnvironmentCapabilities, EnvironmentState } from "@konductor/schema";
import { DEFAULT_DOCKER_IMAGE } from "./docker.js";
import { pidfileCommand, pidfileKillCommand, pumpWebStream, type ExecResult } from "./process.js";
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
 * Structural subset of Modal's JS SDK `modal` (verified against modal@0.12 type
 * definitions): `new ModalClient({ tokenId, tokenSecret })`, `client.apps.fromName(name,
 * { createIfMissing })`, `client.images.fromRegistry(tag)`, `client.sandboxes.create(app,
 * image, params)`, `client.sandboxes.fromId(id)`, `sandbox.exec(argv, { workdir, env,
 * timeoutMs, mode: "text" })` returning a ContainerProcess with web-stream
 * stdin/stdout/stderr and `wait()`, `sandbox.terminate()`, `sandbox.poll()`, and the
 * experimental `experimentalPause()/experimentalResume()` (persistent sandboxes only).
 */
type ModalProcess = {
  stdin: WritableStream<string>;
  stdout: ReadableStream<string>;
  stderr: ReadableStream<string>;
  wait(): Promise<number>;
};
export type ModalSandbox = {
  sandboxId: string;
  exec(command: string[], params?: { workdir?: string; env?: Record<string, string>; timeoutMs?: number; mode?: "text" }): Promise<ModalProcess>;
  terminate(): Promise<void>;
  poll(): Promise<number | null>;
  experimentalPause?(): Promise<void>;
  experimentalResume?(): Promise<void>;
};
export type ModalClientLike = {
  apps: { fromName(name: string, params?: { createIfMissing?: boolean }): Promise<unknown> };
  images: { fromRegistry(tag: string): unknown };
  sandboxes: {
    create(app: unknown, image: unknown, params?: Record<string, unknown>): Promise<ModalSandbox>;
    fromId(sandboxId: string): Promise<ModalSandbox>;
  };
};
export type ModalModule = { ModalClient: new (params: { tokenId: string; tokenSecret: string }) => ModalClientLike };

export const MODAL_CAPABILITIES: EnvironmentCapabilities = {
  // Only Modal's experimental persistent sandboxes can pause; a plain sandbox ends on terminate/timeout.
  persistent: false,
  survives_host_restart: true,
  takeover: false,
  requires_public_mcp: true,
  remote: true,
};

export const MODAL_WORKDIR = "/workspace";
/** TODO(modal): 24h is Modal's documented maximum sandbox lifetime; confirm per plan. */
const MODAL_TIMEOUT_MS = 24 * 60 * 60_000;

/**
 * A Modal token is an id/secret pair stored in one host secret, as
 * `<token_id>:<token_secret>` or JSON `{ "token_id": ..., "token_secret": ... }`.
 */
export function parseModalToken(value: string): { tokenId: string; tokenSecret: string } {
  const trimmed = value.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const tokenId = parsed.token_id ?? parsed.tokenId;
    const tokenSecret = parsed.token_secret ?? parsed.tokenSecret;
    if (typeof tokenId === "string" && typeof tokenSecret === "string") return { tokenId, tokenSecret };
  } else {
    const index = trimmed.indexOf(":");
    if (index > 0) return { tokenId: trimmed.slice(0, index), tokenSecret: trimmed.slice(index + 1) };
  }
  throw new EnvironmentError("The Modal token secret must be `token_id:token_secret` or JSON with token_id and token_secret.", "modal");
}

export class ModalDriver implements SandboxDriver {
  private seq = 0;

  constructor(private readonly sandbox: ModalSandbox) {}

  get sandboxId(): string {
    return this.sandbox.sandboxId;
  }

  async start(argv: string[], opts: { cwd: string; env: Record<string, string> }, sinks: { stdout(c: string): void; stderr(c: string): void }) {
    // ContainerProcess has no kill(); the process records its pid so a second exec can signal it.
    const pidfile = `/tmp/konductor-proc-${Date.now().toString(36)}-${++this.seq}.pid`;
    const proc = await this.sandbox.exec(["sh", "-c", pidfileCommand(argv, { pidfile, cwd: opts.cwd, env: opts.env })], { mode: "text" });
    const writer = proc.stdin.getWriter();
    const pumps = Promise.all([pumpWebStream(proc.stdout, sinks.stdout), pumpWebStream(proc.stderr, sinks.stderr)]).catch(() => {});
    const exited = proc.wait().then(
      async (code) => {
        await pumps;
        return code;
      },
      () => null,
    );
    return {
      write: (chunk: string) => writer.write(chunk),
      closeStdin: () => writer.close(),
      kill: async (signal: NodeJS.Signals) => {
        const killer = await this.sandbox.exec(["sh", "-c", pidfileKillCommand(pidfile, signal)], { mode: "text" });
        await killer.wait();
      },
      exited,
    };
  }

  async run(argv: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<ExecResult> {
    const proc = await this.sandbox.exec(argv, {
      mode: "text",
      ...(opts.cwd ? { workdir: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    await proc.stdin.close().catch(() => {});
    let stdout = "";
    let stderr = "";
    const [code] = await Promise.all([
      proc.wait(),
      pumpWebStream(proc.stdout, (chunk) => {
        stdout += chunk;
      }),
      pumpWebStream(proc.stderr, (chunk) => {
        stderr += chunk;
      }),
    ]);
    return { code, stdout, stderr };
  }

  async pause(): Promise<void> {
    if (!this.sandbox.experimentalPause) throw new EnvironmentError("This modal SDK version cannot pause sandboxes.", "modal");
    try {
      await this.sandbox.experimentalPause();
    } catch (error) {
      throw new EnvironmentError(
        `Modal could not pause the sandbox (only persistent sandboxes can pause): ${error instanceof Error ? error.message : String(error)}`,
        "modal",
      );
    }
  }

  async resume(): Promise<void> {
    if (!this.sandbox.experimentalResume) throw new EnvironmentError("This modal SDK version cannot resume sandboxes.", "modal");
    await this.sandbox.experimentalResume();
  }

  destroy(): Promise<void> {
    return this.sandbox.terminate();
  }

  async state(): Promise<EnvironmentState> {
    try {
      return (await this.sandbox.poll()) === null ? "ready" : "destroyed";
    } catch (error) {
      // TODO(modal): confirm poll() on a paused sandbox raises SandboxPaused.
      if (error instanceof Error && /paused/i.test(`${error.name} ${error.message}`)) return "suspended";
      if (error instanceof Error && /not ?found/i.test(`${error.name} ${error.message}`)) return "destroyed";
      throw error;
    }
  }
}

export type ModalDeps = { loadSdk?: SdkLoader };

export function createModalProvider(deps: ModalDeps = {}): EnvironmentProvider {
  const loader = deps.loadSdk ?? defaultSdkLoader;
  const client = async (ctx: ProvisionContext): Promise<ModalClientLike> => {
    const sdk = await loadSdk<ModalModule>(loader, "modal", "modal");
    const token = await requireSecret(ctx.secrets, ctx.settings.modal.token_secret_ref, "Modal token", "modal");
    return new sdk.ModalClient(parseModalToken(token));
  };

  return {
    kind: "modal",
    capabilities: MODAL_CAPABILITIES,
    available: (settings, secrets) =>
      remoteAvailability({
        kind: "modal",
        enabled: settings.modal.enabled,
        secretRef: settings.modal.token_secret_ref,
        secretLabel: "token",
        secrets,
        loader,
        sdk: "modal",
      }),

    async provision(ctx) {
      const modal = await client(ctx);
      const app = await modal.apps.fromName(ctx.settings.modal.app_name, { createIfMissing: true });
      // The image must have git; the agent-runtime image does.
      const image = modal.images.fromRegistry(ctx.spec.image ?? ctx.settings.modal.image ?? ctx.settings.docker.image ?? DEFAULT_DOCKER_IMAGE);
      return provisionRemote("modal", ctx, MODAL_WORKDIR, async () => {
        const sandbox = await modal.sandboxes.create(app, image, {
          env: ctx.spec.env,
          timeoutMs: MODAL_TIMEOUT_MS,
          tags: { konductor_environment: ctx.id, konductor_project: ctx.spec.project_id },
        });
        return new ModalDriver(sandbox);
      });
    },

    async reattach(ctx: ReattachContext) {
      if (!ctx.external_id) throw new EnvironmentError("The modal environment has no sandbox id to reattach to.", "modal");
      const sandbox = await (await client(ctx)).sandboxes.fromId(ctx.external_id);
      return new RemoteSandboxHandle("modal", ctx.id, new ModalDriver(sandbox), ctx.workdir ?? MODAL_WORKDIR, ctx.spec.env, ctx.settings, ctx.secrets);
    },
  };
}
