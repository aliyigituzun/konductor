import { SessionStatusSchema, type SessionStatus } from "@konductor/schema";
import type { Backend, SessionBackend } from "../types.js";
import { textResult, type ToolDefinition, type ToolResult } from "./define.js";

/**
 * Read-only session tools: agents may look at the project's shared sessions and
 * their event logs (to pick up where another agent left off), never drive them.
 */

const available = (backend: Backend): boolean => Boolean(backend.sessions);

async function withSessions(backend: Backend, work: (sessions: SessionBackend) => Promise<ToolResult>): Promise<ToolResult> {
  if (!backend.sessions) return textResult({ error: "Sessions are not available here." }, true);
  return work(backend.sessions);
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(n, max));
}

export const sessionTools: ToolDefinition[] = [
  {
    name: "session_list",
    description:
      "Lists this project's agent sessions shared with the project (newest activity first): title, status, profile, transport, and token usage.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "array", items: { type: "string", enum: SessionStatusSchema.options } },
        limit: { type: "number" },
      },
      required: [],
    },
    permission: "runs.read",
    available,
    handler: async (backend, args, ctx) => withSessions(backend, async (sessions) => {
      const status = Array.isArray(args["status"])
        ? args["status"].filter((value): value is SessionStatus => SessionStatusSchema.safeParse(value).success)
        : undefined;
      return textResult({ sessions: await sessions.list({ ...(status?.length ? { status } : {}), limit: clampLimit(args["limit"], 20, 100) }, ctx) });
    }),
  },
  {
    name: "session_events",
    description:
      "Reads a session's event log (messages, tool calls, status changes) after a sequence number. Use it to see what another agent did.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        after: { type: "number", description: "Only events with a higher seq." },
        limit: { type: "number" },
        types: { type: "array", items: { type: "string" } },
      },
      required: ["session_id"],
    },
    permission: "runs.read",
    available,
    handler: async (backend, args, ctx) => withSessions(backend, async (sessions) => {
      const id = typeof args["session_id"] === "string" ? args["session_id"] : "";
      if (!id) return textResult({ error: "session_id is required" }, true);
      const after = typeof args["after"] === "number" && args["after"] >= 0 ? Math.floor(args["after"]) : 0;
      const types = Array.isArray(args["types"]) ? args["types"].filter((t): t is string => typeof t === "string") : [];
      return textResult({
        events: await sessions.events(id, { after, limit: clampLimit(args["limit"], 100, 500), ...(types.length ? { types } : {}) }, ctx),
      });
    }),
  },
];
