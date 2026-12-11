import type { ApprovalRequest, EnvironmentKind } from "@konductor/schema";

/**
 * Following a launch that needs approval: what was asked for, where it stands, and
 * the pacing that keeps each stage on screen long enough to read.
 */

/** Shortest time a start button reads "Starting…", so a quick reply does not flicker. */
export const START_HOLD_MS = 600;
/** Shortest time "Approving…" shows. */
export const APPROVE_HOLD_MS = 500;

/** Resolves with the result, but not before `ms`. Errors are never held back. */
export async function atLeast<T>(ms: number, work: Promise<T>): Promise<T> {
  const held = new Promise<void>((resolve) => setTimeout(resolve, ms));
  const result = await work;
  await held;
  return result;
}

export type LaunchStage = "waiting" | "starting" | "started" | "failed" | "denied" | "expired" | "cancelled";

/** The store's placeholder while the host is still running an approved request. */
const RUNNING = "running";

export function launchStage(approval: Pick<ApprovalRequest, "status" | "execution">): LaunchStage {
  if (approval.status === "pending") return "waiting";
  if (approval.status === "denied") return "denied";
  if (approval.status === "expired") return "expired";
  if (approval.status !== "approved") return "cancelled";
  if (!approval.execution || (!approval.execution.ok && approval.execution.detail === RUNNING)) return "starting";
  return approval.execution.ok ? "started" : "failed";
}

/** Shortest time a stage stays on screen before the next one replaces it. */
const STAGE_HOLD_MS: Partial<Record<LaunchStage, number>> = { starting: 1100 };

/** The next stage to show on the way to `target`, and how long to wait; null when there. */
export function nextStage(shown: LaunchStage, target: LaunchStage, shownForMs: number): { stage: LaunchStage; inMs: number } | null {
  if (shown === target) return null;
  // A fast launch can finish between two reads; it still passes through "starting".
  const stage = shown === "waiting" && (target === "started" || target === "failed") ? "starting" : target;
  return { stage, inMs: Math.max(0, (STAGE_HOLD_MS[shown] ?? 0) - shownForMs) };
}

export interface LaunchRequest {
  prompt: string;
  profileId: string | null;
  model: string | null;
  environment: EnvironmentKind | null;
}

/** The launch an approval holds, read from its payload. */
export function launchRequest(approval: Pick<ApprovalRequest, "payload">): LaunchRequest {
  const body = (approval.payload["body"] ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return {
    prompt: text(body["prompt"]) ?? "",
    profileId: text(body["profile_id"]),
    model: text(body["model"]),
    environment: text(approval.payload["environment_kind"]) as EnvironmentKind | null,
  };
}
