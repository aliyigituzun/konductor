export * from "./adapter.js";
export * from "./signals.js";

/** Absolute path to the receiver script — use to spawn the daemon */
export const RECEIVER_SCRIPT = new URL("./receiver.ts", import.meta.url).pathname;

/**
 * OTLP collection and run attribution apply to terminal (tmux) runs only.
 * Structured transports report exact per-run usage as session events, so a
 * harness started by one (KONDUCTOR_TRANSPORT set to anything but tmux) must not
 * also be counted through the receiver.
 */
export function otlpAppliesTo(env: Record<string, string | undefined>): boolean {
  const transport = env["KONDUCTOR_TRANSPORT"];
  return !transport || transport === "tmux" || transport === "headless";
}
