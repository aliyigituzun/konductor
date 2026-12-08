import { createInterface } from "node:readline";

export type JsonRpcId = string | number;

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export type JsonRpcRequestHandler = (method: string, params: unknown, id: JsonRpcId) => Promise<unknown> | unknown;
export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;

export type JsonRpcConnectionOptions = {
  /**
   * Send `"jsonrpc": "2.0"` on outgoing messages. ACP requires it; Codex's
   * app-server speaks a JSON-RPC 2.0 dialect whose schema omits the field.
   */
  includeVersion?: boolean;
  onRequest?: JsonRpcRequestHandler;
  onNotification?: JsonRpcNotificationHandler;
  /** Lines on stdout that are not JSON-RPC messages (banners, logs). */
  onUnparsed?: (line: string) => void;
  /** Fired once when the input stream ends. */
  onClose?: () => void;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string };

/**
 * Newline-delimited JSON-RPC 2.0 over a pair of byte streams (a process's
 * stdin/stdout). Bidirectional: the peer may send requests, which are dispatched
 * to `onRequest`; its return value (or thrown JsonRpcError) becomes the response.
 * A handler may stay pending for as long as it needs (e.g. awaiting an operator's
 * permission decision).
 */
export class JsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, Pending>();
  private closed = false;
  private readonly includeVersion: boolean;

  constructor(
    private readonly output: NodeJS.WritableStream,
    input: NodeJS.ReadableStream,
    private readonly options: JsonRpcConnectionOptions = {},
  ) {
    this.includeVersion = options.includeVersion ?? true;
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => this.handleLine(line));
    lines.on("close", () => this.close(new Error("Connection closed.")));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`Cannot call ${method}: connection closed.`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, method });
      this.write({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  /** Rejects every pending call. Does not close the underlying streams. */
  close(reason: Error = new Error("Connection closed.")): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) pending.reject(reason);
    this.pending.clear();
    this.options.onClose?.();
  }

  private write(message: Record<string, unknown>): void {
    const payload = this.includeVersion ? { jsonrpc: "2.0", ...message } : message;
    try {
      this.output.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // The process is gone; the exit path reports it.
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      message = parsed as Record<string, unknown>;
    } catch {
      this.options.onUnparsed?.(line);
      return;
    }

    const hasId = message.id !== undefined && message.id !== null;
    const method = typeof message.method === "string" ? message.method : null;

    if (method && hasId) {
      void this.dispatchRequest(method, message.params, message.id as JsonRpcId);
      return;
    }
    if (method) {
      try {
        this.options.onNotification?.(method, message.params);
      } catch {
        // A handler bug must not take the connection down.
      }
      return;
    }
    if (hasId) {
      const pending = this.pending.get(message.id as JsonRpcId);
      if (!pending) return;
      this.pending.delete(message.id as JsonRpcId);
      if (message.error && typeof message.error === "object") {
        const error = message.error as { code?: number; message?: string; data?: unknown };
        pending.reject(new JsonRpcError(error.code ?? -32603, error.message ?? `${pending.method} failed`, error.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    this.options.onUnparsed?.(line);
  }

  private async dispatchRequest(method: string, params: unknown, id: JsonRpcId): Promise<void> {
    if (!this.options.onRequest) {
      this.write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    try {
      const result = await this.options.onRequest(method, params, id);
      this.write({ id, result: result ?? null });
    } catch (error) {
      if (error instanceof JsonRpcError) {
        this.write({
          id,
          error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) },
        });
      } else {
        this.write({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
      }
    }
  }
}

export const METHOD_NOT_FOUND = -32601;
