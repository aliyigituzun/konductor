import type { TodoInput } from "../types.js";
import { input, textResult, type ToolDefinition } from "./define.js";

export const todoTools: ToolDefinition[] = [
  {
    name: "create_todo",
    description:
      "Creates a to-do in Konductor's SQLite work list. Use this for work that is not represented by a feature snapshot; write_status cannot create to-dos. New to-dos are independent work by default and do not create a feature.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short, actionable to-do title." },
        description: { type: "string" },
        status: { type: "string", enum: ["todo", "needs_revision", "blocked", "done"] },
        related_feature_item_ids: { type: "array", items: { type: "string" } },
        related_phase_ids: { type: "array", items: { type: "string" } },
        related_asset_ids: { type: "array", items: { type: "string" } },
        feature_item_id: { type: ["string", "null"], description: "The primary feature this work supports, if any." },
        imminent: { type: "boolean" },
      },
      required: ["title"],
    },
    permission: "status.write",
    handler: async (backend, args, ctx) => textResult({ todo: await backend.createTodo(input<TodoInput>(args), ctx) }),
  },
  {
    name: "update_todo",
    description:
      "Updates a to-do in Konductor's SQLite work list. Set status to done to close a to-do; write_status cannot close it. Supply only the fields that changed.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        status: { type: "string", enum: ["todo", "needs_revision", "blocked", "done"] },
        related_feature_item_ids: { type: "array", items: { type: "string" } },
        related_phase_ids: { type: "array", items: { type: "string" } },
        related_asset_ids: { type: "array", items: { type: "string" } },
        feature_item_id: { type: ["string", "null"] },
        imminent: { type: "boolean" },
      },
      required: ["id"],
    },
    permission: "status.write",
    handler: async (backend, args, ctx) => {
      const a = input<TodoInput & { id?: string }>(args);
      if (!a.id?.trim()) return textResult({ error: "id is required" }, true);
      return textResult({ todo: await backend.updateTodo(a.id.trim(), a, ctx) });
    },
  },
];
