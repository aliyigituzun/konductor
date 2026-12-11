import type { DecisionFilter, DecisionInput, DecisionResolution } from "../types.js";
import { input, textResult, type ToolDefinition } from "./define.js";

export const decisionTools: ToolDefinition[] = [
  {
    name: "list_decisions",
    description:
      "Lists project decisions from the Konductor database: open decisions awaiting the operator and resolved decisions with their chosen option, rationale, and linked feature items. Check this before making an architectural or product choice; if a relevant decision is resolved, follow it.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["open", "resolved"],
          description: "Only return decisions in this state. Omit for all.",
        },
        feature_item_id: {
          type: "string",
          description: "Only return decisions linked to this feature item.",
        },
      },
      required: [],
    },
    permission: "decisions.read",
    handler: async (backend, args, ctx) => textResult({
      decisions: await backend.listDecisions(input<DecisionFilter>(args), ctx),
    }),
  },
  {
    name: "create_decision",
    description:
      "Records a decision the operator needs to make, with the options you see. Use this instead of choosing yourself when a choice materially changes scope, architecture, cost, or user-facing behavior. When there is no clear set of options, set kind to open_ended and describe the problem instead; the operator answers in free text. The operator resolves it in the dashboard and may hand the chosen option back to an agent. Re-using an existing id is a no-op.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional stable id (kebab-case). Omit to derive one from the title." },
        title: { type: "string", description: "Short name for the decision." },
        question: { type: "string", description: "The choice to make, as one sentence." },
        context: { type: "string", description: "Background the operator needs. Markdown allowed." },
        impact: { type: "string", enum: ["low", "medium", "high"] },
        kind: { type: "string", enum: ["options", "open_ended"], description: "Defaults to options." },
        problem: { type: "string", description: "For open_ended decisions: the problem the operator should think through. Markdown allowed." },
        options: {
          type: "array",
          description: "Two or more options (required unless kind is open_ended). Each may list features that resolving with it should create.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              description: { type: "string" },
              consequences: { type: "string" },
              creates_features: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    description: { type: "string" },
                    category_id: { type: "string", description: "An existing feature category id from the status snapshot." },
                    phase_ids: { type: "array", items: { type: "string" } },
                  },
                  required: ["title", "category_id"],
                },
              },
            },
            required: ["title"],
          },
        },
        feature_item_ids: {
          type: "array",
          items: { type: "string" },
          description: "Feature items this decision affects. Defaults to the run's selected feature.",
        },
      },
      required: ["title", "question", "impact"],
    },
    permission: "decisions.write",
    handler: async (backend, args, ctx) => textResult({
      decision: await backend.createDecision(input<DecisionInput>(args), ctx),
    }),
  },
  {
    name: "resolve_decision",
    description:
      "Resolves an open decision with one of its options, or with a free-text answer for open-ended decisions. Only call this when the operator has explicitly told you what to do; otherwise leave the decision open for the dashboard.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        option_id: { type: "string", description: "Required for options decisions." },
        answer: { type: "string", description: "Required for open_ended decisions." },
        rationale: { type: "string" },
      },
      required: ["id"],
    },
    permission: "decisions.resolve",
    handler: async (backend, args, ctx) => {
      const a = input<DecisionResolution & { id?: string }>(args);
      if (!a.id) return textResult({ error: "id is required" }, true);
      return textResult({ decision: await backend.resolveDecision(a.id, a, ctx) });
    },
  },
];
