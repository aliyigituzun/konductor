import type { TodoInput } from "../types.js";
import { TODO_STATUSES } from "@konductor/schema";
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
        status: { type: "string", enum: [...TODO_STATUSES] },
        related_feature_item_ids: { type: "array", items: { type: "string" } },
        related_phase_ids: { type: "array", items: { type: "string" } },
        related_asset_ids: { type: "array", items: { type: "string" } },
        feature_item_id: { type: ["string", "null"], description: "The primary feature this work supports, if any." },
        imminent: { type: "boolean" },
        requires_manual_check: { type: "boolean", description: "Set when a person must verify the result, e.g. visual, data or production behaviour." },
        check_notes: { type: "string" },
      },
      required: ["title"],
    },
    permission: "status.write",
    handler: async (backend, args, ctx) => textResult({ todo: await backend.createTodo(input<TodoInput>(args), ctx) }),
  },
  {
    name: "update_todo",
    description:
      "Updates a to-do in Konductor's SQLite work list. Set status to done to close a to-do, or awaiting_check if it requires_manual_check; write_status cannot close it. Supply only the fields that changed.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        status: { type: "string", enum: [...TODO_STATUSES] },
        related_feature_item_ids: { type: "array", items: { type: "string" } },
        related_phase_ids: { type: "array", items: { type: "string" } },
        related_asset_ids: { type: "array", items: { type: "string" } },
        feature_item_id: { type: ["string", "null"] },
        imminent: { type: "boolean" },
        requires_manual_check: { type: "boolean" },
        check_notes: { type: "string", description: "What a person should verify; required with awaiting_check." },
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
