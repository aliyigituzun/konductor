import { isModuleEnabled, type KonductorConfig, type ModuleId, type TokenPermission } from "@konductor/schema";
import type { Backend, ToolAuthorization } from "../types.js";
import { approvalTools } from "./approvals.js";
import { assetTools } from "./assets.js";
import { decisionTools } from "./decisions.js";
import type { ToolDefinition } from "./define.js";
import { memoryTools } from "./memory.js";
import { sessionTools } from "./sessions.js";
import { statusTools } from "./status.js";
import { taskTools } from "./tasks.js";
import { todoTools } from "./todos.js";
import { usageTools } from "./usage.js";

export * from "./define.js";
export { CONSOLIDATION_PROFILE_ID } from "./memory.js";
export { TASK_REPORT_TOOL } from "./tasks.js";

/**
 * Every Konductor MCP tool, in the order agents see them. A new tool family is one
 * module exporting `ToolDefinition[]` plus one entry here; a tool that depends on an
 * optional backend capability declares `available` instead of being left out.
 */
function ofModule(module: ModuleId, tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => ({ ...tool, module }));
}

export const TOOLS: ToolDefinition[] = [
  ...statusTools,
  ...todoTools,
  ...decisionTools,
  ...ofModule("assets", assetTools),
  ...ofModule("memory", memoryTools),
  ...usageTools,
  ...sessionTools,
  ...approvalTools,
  ...taskTools,
];

const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export function findTool(name: string): ToolDefinition | undefined {
  return BY_NAME.get(name);
}

export function availableTools(backend: Backend): ToolDefinition[] {
  return TOOLS.filter((tool) => !tool.available || tool.available(backend));
}

/** Whether a tool's module is off in this project. Core tools are never off. */
export function toolModuleOff(tool: Pick<ToolDefinition, "module">, config: KonductorConfig | null): boolean {
  return Boolean(tool.module && config && !isModuleEnabled(config.modules, tool.module));
}

/**
 * The project's configuration for module checks, or null when this identity cannot
 * read it; the host enforces the same check on its side for remote backends.
 */
export async function moduleConfig(backend: Backend): Promise<KonductorConfig | null> {
  try {
    return await backend.getConfig();
  } catch {
    return null;
  }
}

/** Tools listed to agents in this project: available ones whose module is on. */
export async function projectTools(backend: Backend): Promise<ToolDefinition[]> {
  const config = await moduleConfig(backend);
  return availableTools(backend).filter((tool) => !toolModuleOff(tool, config));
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
