import { textResult, type ToolDefinition } from "./define.js";

/**
 * `task_report` ends a task-template run. The host reads the call's input from the
 * session's `tool.started` event (the run is pinned there), runs the template's
 * checks, and posts the run report where the run started; the tool itself only
 * acknowledges, so it needs no backend and works the same locally and remotely.
 */
export const TASK_REPORT_TOOL = "task_report";

export const taskTools: ToolDefinition[] = [
  {
    name: TASK_REPORT_TOOL,
    description:
      "Finish a Konductor task run: call once when the work is done, with a short summary, every output you produced, and evidence for each check in the brief. Konductor then runs the template's command checks and reports back; if a check fails you will be told what to fix.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Two or three sentences a reviewer reads first." },
        outputs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["todo", "doc_page", "pull_request", "chat_message", "decision", "preview", "asset_variation"] },
              ref: { type: "string", description: "Id of the Konductor object (to-do id, decision id), PR number, or docs/ path for a doc page." },
              title: { type: "string" },
              url: { type: "string" },
              text: { type: "string", description: "Body of a chat_message, or the Markdown of a doc_page Konductor should write." },
            },
            required: ["kind"],
          },
        },
        checks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "The check exactly as the brief lists it." },
              ok: { type: "boolean" },
              evidence: { type: "string", description: "Quote, id, or command output that shows the check holds." },
            },
            required: ["name", "ok", "evidence"],
          },
        },
      },
      required: ["summary", "outputs", "checks"],
    },
    permission: "project.read",
    local: true,
    handler: async () => textResult({ recorded: true, next: "Konductor is checking the run. Stop here unless you are told a check failed." }),
  },
];
