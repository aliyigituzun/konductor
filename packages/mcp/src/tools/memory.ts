import { MemorySearchSchema, MemoryWriteSchema } from "@konductor/schema";
import type { Backend, MemoryBackend } from "../types.js";
import { textResult, type ToolDefinition, type ToolResult } from "./define.js";

/**
 * Project memory tools.
 *
 * Registered now, listed only once a backend carries `memory` (see `MemoryBackend`
 * in `../types.ts`). The next wave implements `MemoryBackend` on `LocalBackend` and
 * `RemoteBackend` plus the `/agent/v1/projects/:id/memory/*` routes; this file then
 * needs no change unless the tool surface itself changes.
 *
 * Reads need `memory.read`, writes `memory.write`, and forgetting `memory.manage`
 * (operators). `memory_write_digest` is listed only to the consolidation session's
 * own identity (`CONSOLIDATION_PROFILE_ID`).
 */

/** Agent profile id of the short-lived identity a memory consolidation session runs as. */
export const CONSOLIDATION_PROFILE_ID = "konductor-memory-consolidation";

const available = (backend: Backend): boolean => Boolean(backend.memory);

async function withMemory(
  backend: Backend,
  work: (memory: MemoryBackend) => Promise<ToolResult>,
): Promise<ToolResult> {
  if (!backend.memory) return textResult({ error: "Project memory is not available here." }, true);
  return work(backend.memory);
}

export const memoryTools: ToolDefinition[] = [
  {
    name: "memory_search",
    description:
      "Searches project memory: facts, conventions, decisions, gotchas, and preferences earlier agents and operators recorded. Check it before re-discovering something about this project.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free text. Empty lists the most relevant entries." },
        kinds: { type: "array", items: { type: "string", enum: ["fact", "convention", "decision", "gotcha", "preference"] } },
        tags: { type: "array", items: { type: "string" } },
        include_inactive: { type: "boolean" },
        limit: { type: "number" },
      },
      required: [],
    },
    permission: "memory.read",
    available,
    handler: async (backend, args, ctx) => withMemory(backend, async (memory) => {
      const parsed = MemorySearchSchema.safeParse(args ?? {});
      if (!parsed.success) return textResult({ error: "Invalid search", details: parsed.error.errors }, true);
      return textResult({ entries: await memory.search(parsed.data, ctx) });
    }),
  },
  {
    name: "memory_get",
    description: "Returns one project memory entry by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    permission: "memory.read",
    available,
    handler: async (backend, args, ctx) => withMemory(backend, async (memory) => {
      const id = typeof args["id"] === "string" ? args["id"] : "";
      if (!id) return textResult({ error: "id is required" }, true);
      const entry = await memory.get(id, ctx);
      return entry ? textResult({ entry }) : textResult({ error: `Memory entry ${id} not found` }, true);
    }),
  },
  {
    name: "memory_write",
    description:
      "Records or updates a durable project fact, convention, decision, gotcha, or preference so later agents can rely on it. Keep entries short and specific; pass id to update one.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["fact", "convention", "decision", "gotcha", "preference"] },
        title: { type: "string" },
        body: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        confidence: { type: "number" },
        supersedes: { type: "array", items: { type: "string" } },
        expires_at: { type: ["string", "null"] },
      },
      required: ["kind", "title", "body"],
    },
    permission: "memory.write",
    available,
    handler: async (backend, args, ctx) => withMemory(backend, async (memory) => {
      const parsed = MemoryWriteSchema.safeParse(args ?? {});
      if (!parsed.success) return textResult({ error: "Invalid memory entry", details: parsed.error.errors }, true);
      return textResult({ entry: await memory.write(parsed.data, ctx) });
    }),
  },
  {
    name: "memory_forget",
    description: "Archives a project memory entry that is wrong or no longer applies.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, reason: { type: "string" } },
      required: ["id"],
    },
    permission: "memory.manage",
    available,
    handler: async (backend, args, ctx) => withMemory(backend, async (memory) => {
      const id = typeof args["id"] === "string" ? args["id"] : "";
      if (!id) return textResult({ error: "id is required" }, true);
      await memory.forget(id, typeof args["reason"] === "string" ? args["reason"] : null, ctx);
      return textResult({ success: true, forgotten: id });
    }),
  },
  {
    name: "memory_write_digest",
    description:
      "Consolidation only: stores the new project memory digest (Markdown, concise) that every later brief carries, with the ids of the entries it covers. Call it once, last.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "The digest in Markdown." },
        entry_ids: { type: "array", items: { type: "string" } },
      },
      required: ["body"],
    },
    permission: "memory.write",
    available: (backend) => Boolean(backend.memory?.writeDigest) && backend.callerProfileId?.() === CONSOLIDATION_PROFILE_ID,
    handler: async (backend, args, ctx) => withMemory(backend, async (memory) => {
      if (ctx.identity.kind !== "internal" || ctx.identity.agent_profile_id !== CONSOLIDATION_PROFILE_ID || !memory.writeDigest) {
        return textResult({ error: "Only the memory consolidation session may write the digest." }, true);
      }
      const body = typeof args["body"] === "string" ? args["body"].trim() : "";
      if (!body) return textResult({ error: "body is required" }, true);
      const ids = Array.isArray(args["entry_ids"]) ? args["entry_ids"].filter((id): id is string => typeof id === "string") : [];
      return textResult({ digest: await memory.writeDigest(body, ids, ctx) });
    }),
  },
];
