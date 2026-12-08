import type { AgentAdapterManifest, SessionEventPayload, TransportCapabilities, TransportKind } from "@konductor/schema";
import {
  BaseTransportSession,
  type AgentTransportDriver,
  type ProcessLauncher,
  type TransportStartSpec,
} from "@konductor/agents";

/**
 * A scripted harness for supervisor tests. Every user message gets one assistant
 * reply ("echo: <text>") and a usage event; a message of "ask" opens a permission
 * request instead, answered through respondPermission.
 */
export class FakeSession extends BaseTransportSession {
  readonly kind: TransportKind;
  private turn = 0;

  constructor(private readonly driver: FakeDriver, readonly spec: TransportStartSpec) {
    super();
    this.kind = driver.kind;
    this.harnessId = spec.fork || !spec.resume_harness_session_id ? `harness-${crypto.randomUUID()}` : spec.resume_harness_session_id;
  }

  begin(): void {
    this.emit({ type: "run.started", kind: this.spec.run_kind ?? "launch", transport: this.kind, harness_session_id: this.harnessId });
    if (this.spec.initial_prompt) this.reply(this.spec.initial_prompt, this.spec.initial_prompt_author ?? "konductor");
    else this.emit({ type: "turn.completed", stop_reason: null });
  }

  private reply(text: string, author: string | null): void {
    this.emit({ type: "message.user", text, author });
    if (text.trim() === "ask") {
      this.emit({ type: "permission.requested", request_id: `perm-${++this.turn}`, tool_name: "Bash", summary: "Run ls", options: [] });
      return;
    }
    const id = `m${++this.turn}`;
    this.emit({ type: "message.delta", message_id: id, text: "echo: " });
    this.emit({ type: "message.delta", message_id: id, text });
    this.emit({ type: "message.assistant", message_id: id, text: `echo: ${text}` });
    this.emit({ type: "usage", usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null }, model: null });
    this.emit({ type: "turn.completed", stop_reason: "end_turn" });
  }

  async send(text: string, author: string | null = null): Promise<void> {
    this.reply(text, author);
  }

  async interrupt(): Promise<void> {
    this.emit({ type: "turn.completed", stop_reason: "interrupted" });
  }

  async respondPermission(requestId: string, decision: "allow" | "deny"): Promise<void> {
    this.emit({ type: "permission.resolved", request_id: requestId, decision, option_id: null, by: null });
    this.emit({ type: "turn.completed", stop_reason: null });
  }

  async stop(): Promise<void> {
    this.end("stopped");
  }

  finish(): void {
    this.end("succeeded", 0);
  }

  push(event: SessionEventPayload): void {
    this.emit(event);
  }
}

export class FakeDriver implements AgentTransportDriver {
  readonly started: FakeSession[] = [];

  constructor(readonly kind: TransportKind, readonly capabilities: TransportCapabilities) {}

  async available(_manifest: AgentAdapterManifest, _launcher: ProcessLauncher): Promise<boolean> {
    return true;
  }

  async start(spec: TransportStartSpec): Promise<FakeSession> {
    const session = new FakeSession(this, spec);
    this.started.push(session);
    queueMicrotask(() => session.begin());
    return session;
  }
}
