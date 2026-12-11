import { textResult, type ToolDefinition } from "./define.js";

/**
 * Boundary actions and their approvals. Agents ask; people decide. Nothing here
 * resolves an approval.
 */
export const approvalTools: ToolDefinition[] = [
  {
    name: "request_action",
    description:
      "Asks Konductor to run a boundary action for this session: push the session's branch (git.push.branch), open a pull request from it (git.pull_request), start a customer preview (review.publish), or write to the to-do's linked GitHub issue (external.write with payload.kind issue.comment or issue.update). You hold no GitHub credentials; Konductor acts for the person who started the session. Pushes are bound to the branch's current commit, so commit first. On a shared server the request may need someone's approval; you get its id back and are told when it is decided, so continue with other work meanwhile. Never push to the default branch.",
    inputSchema: {
      type: "object",
      properties: {
        class: { type: "string", enum: ["git.push.branch", "git.pull_request", "review.publish", "external.write"] },
        summary: { type: "string", description: "One line for the approver: what and why." },
        payload: {
          type: "object",
          description: "git.pull_request: title, body, base. review.publish: branch (defaults to the session's). external.write: kind (issue.comment with body, or issue.update with state open|closed, state_reason completed|not_planned, title), todo_id (defaults to the session's to-do).",
        },
      },
      required: ["class"],
    },
    permission: "runs.read",
    available: (backend) => Boolean(backend.approvals),
    handler: async (backend, args, ctx) => textResult({ approval: await backend.approvals!.request(args, ctx) }),
  },
  {
    name: "approval_status",
    description: "Reads one of this session's approval requests: pending, approved, denied, expired, cancelled, or superseded, and what happened when it ran.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    permission: "runs.read",
    available: (backend) => Boolean(backend.approvals),
    handler: async (backend, args, ctx) => {
      const id = typeof args["id"] === "string" ? args["id"] : "";
      if (!id) return textResult({ error: "id is required" }, true);
      return textResult({ approval: await backend.approvals!.status(id, ctx) });
    },
  },
];
