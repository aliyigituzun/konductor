import { zodToJsonSchema } from "zod-to-json-schema";
import { StatusSnapshotSchema } from "@konductor/schema";
import type { WriteUpdateInput } from "../types.js";
import { compactError, input, textResult, type ToolDefinition } from "./define.js";

export const statusTools: ToolDefinition[] = [
  {
    name: "get_status_schema",
    description:
      "Returns the JSON Schema for the Konductor StatusSnapshot format. Use this to understand the required structure before calling write_status.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
    permission: "project.read",
    local: true,
    handler: async () => textResult(zodToJsonSchema(StatusSnapshotSchema, {
      name: "StatusSnapshot",
      errorMessages: false,
    })),
  },
  {
    name: "get_current_status",
    description:
      "Returns the current full project status snapshot from .konductor/status/current.json, plus the 20 most recent update feed entries. Call this before writing status so you can see the latest state and recent agent activity.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
    permission: "status.read",
    handler: async (backend, _args, ctx) => {
      const current = await backend.getStatus(ctx);
      if (!current) return textResult({ error: "No current status found", hint: "Run konductor init first" }, true);
      return textResult({ status: current.status, recent_updates: current.recent_updates });
    },
  },
  {
    name: "get_project_context",
    description:
      "Returns what a run brief does not already carry: important Konductor file paths, open decisions, managed-asset access, and the prompt packs that can be loaded with get_prompt_pack. Selected to-dos, features and their decisions are already in the brief.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
    permission: "project.read",
    handler: async (backend, _args, ctx) => textResult(await backend.getProjectContext(ctx)),
  },
  {
    name: "get_prompt_pack",
    description:
      "Returns one prompt pack's instructions and file references by id. The brief lists the packs available for this project with a one-line description; load one only when it fits the task.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The prompt pack id, as listed in the brief or by get_project_context." },
      },
      required: ["id"],
    },
    permission: "project.read",
    handler: async (backend, args, ctx) => {
      const id = typeof args["id"] === "string" ? args["id"] : "";
      if (!id) return compactError({ error: "Missing id field" });
      const packs = (await backend.getConfig(ctx))?.agents?.prompt_packs ?? [];
      const pack = packs.find((candidate) => candidate.id === id);
      if (!pack) return compactError({ error: `Prompt pack ${id} not found`, available: packs.map((candidate) => candidate.id) });
      return textResult({
        id: pack.id,
        title: pack.title,
        instructions: pack.instructions,
        file_refs: pack.file_refs,
        ...(pack.file_refs.length > 0 ? { hint: "Read the file_refs from the repository if the instructions rely on them." } : {}),
      });
    },
  },
  {
    name: "get_run_context",
    description:
      "Returns the current Konductor run metadata injected by the host or caller, including every selected feature, run_id, profile_id, and source.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
    permission: "project.read",
    local: true,
    handler: async (_backend, _args, ctx) => textResult(ctx.run),
  },
  {
    name: "write_update",
    description:
      "Optional. Append a short note to the project's update feed, for something the operator should see that no other tool records: a blocker, a scope change, or a finding. Konductor already logs run activity, to-do and status changes, and git pushes, so do not use it for routine progress. Keep the message to 1–3 sentences.",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "1–3 sentences describing what just happened or was found.",
        },
        kind: {
          type: "string",
          enum: ["brief", "milestone"],
          description: "brief = routine progress note (default). milestone = significant state change that may also warrant a write_status call.",
        },
        subject: {
          type: "string",
          enum: ["feature", "todo", "decision", "agent", "review", "preview"],
          description: "What the update is about, so the dashboard can filter the feed. Omit it for general progress notes; they are filed under agent automatically.",
        },
        action: {
          type: "string",
          enum: ["created", "edited", "deleted", "failure", "success"],
          description: "What happened: created/edited/deleted for changes to a thing, success/failure for outcomes of a task or check.",
        },
        phase_id: {
          type: "string",
          description: "The id of the current phase from the status snapshot, if applicable.",
        },
        session_id: {
          type: "string",
          description: "Claude Code session id, if known.",
        },
      },
      required: ["message"],
    },
    permission: "updates.write",
    handler: async (backend, args, ctx) => {
      const a = input<WriteUpdateInput>(args);
      if (!a.message) return compactError({ error: "Missing message field" });
      const entry = await backend.writeUpdate(a, ctx);
      return textResult({ success: true, id: entry.id, at: entry.at });
    },
  },
  {
    name: "write_status",
    description:
      "Validates and writes a full StatusSnapshot to .konductor/status/current.json, and automatically appends a milestone entry to the update feed. Use this only when project state changes significantly: a phase transitions to done or blocked, a new blocker is added or resolved, or a major milestone is reached. For routine progress notes use write_update instead. For decisions the operator must make, use create_decision rather than issues.decisions_needed. The payload must conform to the schema returned by get_status_schema.",
    inputSchema: {
      type: "object",
      properties: {
        payload: {
          type: "object",
          description: "A valid StatusSnapshot object.",
        },
      },
      required: ["payload"],
    },
    permission: "status.write",
    handler: async (backend, args, ctx) => {
      const payload = (args as { payload?: unknown })?.payload;
      if (!payload) return compactError({ error: "Missing payload field" });
      return textResult(await backend.writeStatus(payload, ctx));
    },
  },
];
