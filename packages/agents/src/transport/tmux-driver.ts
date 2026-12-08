import type { AgentAdapterManifest, AgentHandle, AgentStatus, TransportCapabilities } from "@konductor/schema";
import { buildArgv } from "../invoke.js";
import { TmuxTransport } from "./tmux.js";
import {
  BaseTransportSession,
  errorMessage,
  runKindFor,
  takeoverArgv,
  type AgentTransportDriver,
  type ProcessLauncher,
  type TransportStartSpec,
} from "./types.js";

/*
 * tmux behind the AgentTransportDriver contract, for the fallback path (no
 * structured transport) and for takeover. Status comes from the screen
 * classifier, polled; there are no message, tool, or usage events.
 *
 * The pane always lives in the host's tmux. For a local launcher the harness
 * argv runs in it directly; for any other environment the launcher must be an
 * environment handle with `takeoverCommand(innerArgv)` (packages/environments),
 * whose argv (e.g. `docker exec -it … tmux new-session …`) runs in the pane
 * instead. Environments that return null (sandboxes, managed) cannot be taken over.
 */

/** A launcher that can wrap an argv for interactive use inside its environment. */
export type TakeoverCapableLauncher = ProcessLauncher & {
  takeoverCommand?(innerArgv: string[]): string[] | null;
};

/** argv for the host pane: the harness argv itself locally, else the environment's takeover wrapper. */
export function paneArgvFor(launcher: TakeoverCapableLauncher, innerArgv: string[]): string[] | null {
  if (launcher.local) return innerArgv;
  return typeof launcher.takeoverCommand === "function" ? launcher.takeoverCommand(innerArgv) : null;
}

export const TMUX_CAPABILITIES: TransportCapabilities = {
  resume: true,
  native_fork: false,
  interrupt: true,
  permission_prompts: false,
  usage_events: false,
  tool_events: false,
  takeover: true,
};

export type TmuxDriverOptions = {
  /** tmux session agent windows open in. */
  tmuxSession: string;
  /** Window name; defaults to the Konductor session id. */
  slug?: (spec: TransportStartSpec) => string;
  pollMs?: number;
  transport?: TmuxTransport;
};

/** Extra spec fields the tmux driver reads. */
export type TmuxStartExtras = {
  tmux?: {
    /** Exact argv to run; otherwise takeover argv (resume) or the manifest launch argv. */
    argv?: string[];
    slug?: string;
    /** tmux session to open the window in; defaults to the driver's. */
    session?: string;
  };
};

export class TmuxTransportDriver implements AgentTransportDriver {
  readonly kind = "tmux" as const;
  readonly capabilities = TMUX_CAPABILITIES;
  private readonly transport: TmuxTransport;

  constructor(private readonly options: TmuxDriverOptions) {
    this.transport = options.transport ?? new TmuxTransport();
  }

  async available(_manifest: AgentAdapterManifest, launcher: ProcessLauncher): Promise<boolean> {
    if (paneArgvFor(launcher, ["true"]) === null) return false;
    return TmuxTransport.available();
  }

  async start(spec: TransportStartSpec & TmuxStartExtras): Promise<TmuxTransportSession> {
    const argv = paneArgvFor(spec.launcher, tmuxArgvFor(spec));
    if (!argv) throw new Error("This environment does not support terminal takeover.");
    const slug = spec.tmux?.slug ?? this.options.slug?.(spec) ?? spec.session_id;
    const session = new TmuxTransportSession(spec, this.transport, this.options.pollMs ?? 1000);
    await session.open({
      slug,
      run_id: spec.run_id,
      manifest: spec.manifest,
      command: argv,
      // A non-local workdir does not exist on the host; the wrapper sets its own.
      cwd: spec.launcher.local ? spec.launcher.workdir : process.cwd(),
      env: spec.launcher.local ? spec.env : {},
      session: spec.tmux?.session ?? this.options.tmuxSession,
    });
    return session;
  }

  /**
   * Re-attach to a pane that outlived a host restart. No `run.started` is emitted:
   * the run already has one in its session log. Polling resumes from here.
   */
  adopt(spec: TransportStartSpec, handle: AgentHandle): TmuxTransportSession {
    const session = new TmuxTransportSession(spec, this.transport, this.options.pollMs ?? 1000);
    session.adoptPane(handle);
    return session;
  }

  /** The underlying tmux helper, for screen reads and attach commands. */
  get tmux(): TmuxTransport {
    return this.transport;
  }
}

/** The argv a tmux run starts: explicit, else takeover/resume, else a fresh launch. */
export function tmuxArgvFor(spec: TransportStartSpec & TmuxStartExtras): string[] {
  if (spec.tmux?.argv?.length) return spec.tmux.argv;
  if (spec.resume_harness_session_id) {
    const takeover = takeoverArgv(spec.manifest, spec.adapter_transport, spec.resume_harness_session_id, spec.binary);
    if (takeover) return takeover;
  }
  return buildArgv(
    spec.manifest,
    { args: [], binary: spec.binary ?? undefined },
    { model: spec.model ?? undefined, provider: spec.provider ?? undefined },
  );
}

export class TmuxTransportSession extends BaseTransportSession {
  readonly kind = "tmux" as const;
  private handle: AgentHandle | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastStatus: AgentStatus | null = null;
  private polling = false;

  constructor(
    private readonly spec: TransportStartSpec,
    private readonly transport: TmuxTransport,
    private readonly pollMs: number,
  ) {
    super();
    this.harnessId = spec.resume_harness_session_id ?? null;
  }

  /** The underlying pane, for attach commands and terminal streaming. */
  get agentHandle(): AgentHandle | null {
    return this.handle;
  }

  async open(startSpec: Parameters<TmuxTransport["start"]>[0]): Promise<void> {
    try {
      this.handle = await this.transport.start(startSpec);
    } catch (error) {
      const message = errorMessage(error);
      this.emit({ type: "run.started", kind: runKindFor(this.spec), transport: this.kind, harness_session_id: this.harnessId });
      this.emitError(message, true);
      this.end("failed", null, message);
      return;
    }
    this.emit({ type: "run.started", kind: runKindFor(this.spec), transport: this.kind, harness_session_id: this.harnessId });
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    if (this.spec.initial_prompt) {
      const prompt = this.spec.initial_prompt;
      setTimeout(() => {
        void this.send(prompt, this.spec.initial_prompt_author ?? "konductor").catch((error) =>
          this.emitError(errorMessage(error)),
        );
      }, this.spec.manifest.ready_delay_ms);
    }
  }

  /** See `TmuxTransportDriver.adopt`. */
  adoptPane(handle: AgentHandle): void {
    this.handle = handle;
    this.timer = setInterval(() => void this.poll(), this.pollMs);
  }

  private async poll(): Promise<void> {
    if (!this.handle || this.ended || this.polling) return;
    this.polling = true;
    try {
      const result = await this.transport.status(this.handle, this.spec.manifest);
      if (result.status === "done" || result.status === "dead") {
        this.clearTimer();
        const ok = result.status === "done" && (result.exit_code === 0 || result.exit_code === null);
        this.end(ok ? "succeeded" : "failed", result.exit_code, ok ? null : result.reason);
        return;
      }
      if (result.status !== this.lastStatus) {
        this.lastStatus = result.status;
        this.emit({ type: "status.changed", status: result.status, reason: result.reason });
      }
    } catch (error) {
      this.emitError(errorMessage(error));
    } finally {
      this.polling = false;
    }
  }

  async send(text: string, author: string | null = null): Promise<void> {
    if (!this.handle || this.ended) throw new Error("tmux run is not active.");
    this.emit({ type: "message.user", text, author });
    await this.transport.send(this.handle, text);
    await this.transport.submit(this.handle, this.spec.manifest);
  }

  async interrupt(): Promise<void> {
    if (!this.handle) return;
    await this.transport.cancelDialog(this.handle);
  }

  async respondPermission(): Promise<void> {
    throw new Error("tmux runs have no structured permission prompts; answer in the terminal.");
  }

  async stop(): Promise<void> {
    if (this.ended) return;
    this.clearTimer();
    if (this.handle) await this.transport.stop(this.handle).catch(() => {});
    this.end("stopped");
  }

  /** Ends the run without killing the pane (hand-back to a structured transport closes it separately). */
  handOff(): void {
    this.clearTimer();
    this.end("handed_off");
  }

  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
