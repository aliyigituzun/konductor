import { TransportError } from "./types.js";

export type PermissionAnswer = {
  decision: "allow" | "deny" | "cancelled";
  option_id: string | null;
  /** Told to the harness with a denial, when its protocol carries one. */
  message?: string | null;
};

/**
 * Open permission requests awaiting an operator decision. A transport registers
 * one when the harness asks, emits `permission.requested`, and awaits the promise;
 * `respondPermission` settles it.
 */
export class PermissionBroker {
  private readonly open = new Map<string, (answer: PermissionAnswer) => void>();

  wait(requestId: string): Promise<PermissionAnswer> {
    return new Promise((resolve) => this.open.set(requestId, resolve));
  }

  has(requestId: string): boolean {
    return this.open.has(requestId);
  }

  get size(): number {
    return this.open.size;
  }

  resolve(requestId: string, decision: "allow" | "deny" | "cancelled", optionId: string | null = null, message: string | null = null): void {
    const settle = this.open.get(requestId);
    if (!settle) throw new TransportError(`No open permission request "${requestId}".`);
    this.open.delete(requestId);
    settle({ decision, option_id: optionId, message });
  }

  /** Settles every open request as cancelled; returns their ids. */
  cancelAll(): string[] {
    const ids = [...this.open.keys()];
    for (const id of ids) this.resolve(id, "cancelled");
    return ids;
  }
}
