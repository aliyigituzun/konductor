import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import type { AdapterTransport, AgentAdapterManifest, SessionEventPayload } from "@konductor/schema";
import { AgentAdapterManifestSchema } from "@konductor/schema";
import type { EnvProcess, ProcessLauncher, TransportStartSpec } from "./types.js";

/** In-memory process: the test plays the harness on the other end of stdio. */
export class FakeProcess implements EnvProcess {
  readonly pid = 4242;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly exited: Promise<number | null>;
  killedWith: NodeJS.Signals | null = null;
  /** Every JSON message the transport wrote to stdin. */
  readonly received: Array<Record<string, unknown>> = [];
  private resolveExit!: (code: number | null) => void;
  private handler: ((message: Record<string, unknown>) => void) | null = null;

  constructor(readonly argv: string[]) {
    this.exited = new Promise((resolve) => (this.resolveExit = resolve));
    const lines = createInterface({ input: this.stdin });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      const message = JSON.parse(line) as Record<string, unknown>;
      this.received.push(message);
      this.handler?.(message);
    });
  }

  /** Called for each message the transport sends (the harness's "stdin"). */
  onMessage(handler: (message: Record<string, unknown>) => void): void {
    this.handler = handler;
  }

  /** Harness → transport. */
  write(message: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  exit(code: number | null): void {
    this.stdout.end();
    this.resolveExit(code);
  }

  kill(signal?: NodeJS.Signals): void {
    this.killedWith = signal ?? "SIGTERM";
    this.exit(null);
  }
}

export class FakeLauncher implements ProcessLauncher {
  readonly processes: FakeProcess[] = [];
  readonly local = true;
  constructor(
    readonly workdir: string,
    private readonly setup: (proc: FakeProcess) => void = () => {},
  ) {}

  spawn(argv: string[]): EnvProcess {
    const proc = new FakeProcess(argv);
    this.processes.push(proc);
    this.setup(proc);
    return proc;
  }
}

export function testManifest(overrides: Record<string, unknown> = {}): AgentAdapterManifest {
  return AgentAdapterManifestSchema.parse({
    id: "test_agent",
    title: "Test Agent",
    binary: "test-agent",
    providers: [{ id: "test", title: "Test" }],
    ...overrides,
  });
}

export function testSpec(
  launcher: ProcessLauncher,
  adapterTransport: AdapterTransport,
  overrides: Partial<TransportStartSpec> = {},
): TransportStartSpec {
  return {
    session_id: "ses_1",
    run_id: "run_1",
    manifest: testManifest({ transports: [adapterTransport] }),
    adapter_transport: adapterTransport,
    launcher,
    env: { PATH: "/usr/bin" },
    model: null,
    provider: null,
    initial_prompt: null,
    mcp_servers: {},
    permission_mode: "ask",
    ...overrides,
  };
}

/** Collects events until `predicate` matches one (inclusive) or the stream ends. */
export async function collectUntil(
  events: AsyncIterable<SessionEventPayload>,
  predicate: (event: SessionEventPayload) => boolean,
  timeoutMs = 2000,
): Promise<SessionEventPayload[]> {
  const out: SessionEventPayload[] = [];
  const iterator = events[Symbol.asyncIterator]();
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out; got: ${out.map((e) => e.type).join(", ")}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      iterator.next(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ]);
    clearTimeout(timer);
    if (result === null) throw new Error(`Timed out; got: ${out.map((e) => e.type).join(", ")}`);
    if (result.done) return out;
    out.push(result.value);
    if (predicate(result.value)) return out;
  }
}

export const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
