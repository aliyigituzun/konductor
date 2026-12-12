import type { ToolDefinition } from "./define.js";
import { textResult } from "./define.js";

/** Tools the Usage module adds. */
export const usageTools: ToolDefinition[] = [
  {
    name: "usage_report",
    module: "usage",
    description: "Token and cost totals for this project for one month (default: this month), by profile and model, and where spend stands against the monthly budget.",
    inputSchema: {
      type: "object",
      properties: { period: { type: "string", description: "Month as YYYY-MM. Defaults to the current month." } },
      required: [],
    },
    permission: "runs.read",
    available: (backend) => Boolean(backend.usageReport),
    handler: async (backend, args, ctx) => {
      const period = typeof args["period"] === "string" ? args["period"] : null;
      if (period !== null && !/^\d{4}-\d{2}$/.test(period)) return textResult({ error: "period must look like 2026-12." }, true);
      return textResult(await backend.usageReport!(period, ctx));
    },
  },
];
