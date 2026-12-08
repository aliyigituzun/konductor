import type { SessionEvent } from "@konductor/schema";

/** Upper bound on the replayed transcript handed to a fresh harness. */
export const TRANSCRIPT_LIMIT = 24_000;

function clip(text: string, limit: number): string {
  const flat = text.trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

/**
 * A plain-text transcript of a session's log, used to prime a fresh harness when a
 * fork or resume cannot reuse the harness's own session. Keeps user and assistant
 * messages and one line per tool call; the newest material wins when over budget.
 */
export function transcriptSummary(events: SessionEvent[], limit = TRANSCRIPT_LIMIT): string {
  const lines: string[] = [];
  for (const event of events) {
    const payload = event.payload;
    switch (payload.type) {
      case "message.user":
        lines.push(`[user${payload.author ? ` ${payload.author}` : ""}] ${clip(payload.text, 4000)}`);
        break;
      case "message.assistant":
        lines.push(`[assistant] ${clip(payload.text, 4000)}`);
        break;
      case "tool.started":
        lines.push(`[tool] ${payload.name}${payload.paths.length ? ` ${payload.paths.join(", ")}` : ""}`);
        break;
      case "tool.completed":
        if (!payload.ok) lines.push(`[tool failed] ${payload.name}${payload.output ? `: ${clip(payload.output, 300)}` : ""}`);
        break;
      case "error":
        lines.push(`[error] ${clip(payload.message, 500)}`);
        break;
      default:
        break;
    }
  }
  let text = lines.join("\n");
  if (text.length > limit) text = `…(earlier transcript omitted)\n${text.slice(text.length - limit)}`;
  return text;
}

/** The first message of a primed harness: the transcript, then what to do next. */
export function primedPrompt(transcript: string, next: string | null): string {
  return [
    "You are continuing an earlier Konductor session. Its transcript so far:",
    "<transcript>",
    transcript || "(empty)",
    "</transcript>",
    next?.trim()
      ? `Continue from there. The operator's next instruction:\n\n${next.trim()}`
      : "Continue from there. Wait for the operator's next instruction if the task was finished.",
  ].join("\n\n");
}

/** Recent assistant/tool lines, for `agent read` on a structured session. */
export function recentText(events: SessionEvent[], lines = 40): string {
  return transcriptSummary(events, 1_000_000).split("\n").slice(-lines).join("\n");
}
