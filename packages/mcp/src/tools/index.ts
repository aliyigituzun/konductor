import type { TokenPermission } from "@konductor/schema";
import type { Backend, ToolAuthorization } from "../types.js";
import { approvalTools } from "./approvals.js";
import { assetTools } from "./assets.js";
import { decisionTools } from "./decisions.js";
import type { ToolDefinition } from "./define.js";
import { memoryTools } from "./memory.js";
import { sessionTools } from "./sessions.js";
import { statusTools } from "./status.js";
import { todoTools } from "./todos.js";

export * from "./define.js";
export { CONSOLIDATION_PROFILE_ID } from "./memory.js";

/**
 * Every Konductor MCP tool, in the order agents see them. A new tool family is one
 * module exporting `ToolDefinition[]` plus one entry here; a tool that depends on an
 * optional backend capability declares `available` instead of being left out.
 */
export const TOOLS: ToolDefinition[] = [
  ...statusTools,
  ...todoTools,
  ...decisionTools,
  ...assetTools,
  ...memoryTools,
  ...sessionTools,
  ...approvalTools,
];

const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export function findTool(name: string): ToolDefinition | undefined {
  return BY_NAME.get(name);
}

export function availableTools(backend: Backend): ToolDefinition[] {
  return TOOLS.filter((tool) => !tool.available || tool.available(backend));
}

/** Tool name to required capability, for audit and documentation. */
export const MCP_TOOL_PERMISSIONS: Record<string, TokenPermission> = Object.fromEntries(
  TOOLS.map((tool) => [tool.name, tool.permission]),
);

export function toolAuthorization(tool: ToolDefinition): ToolAuthorization {
  return {
    name: tool.name,
    permission: tool.permission,
    assets: tool.assets ?? false,
    local: tool.local ?? false,
  };
}
