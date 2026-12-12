import type { ModuleId, TokenPermission } from "@konductor/schema";
import type { Backend, CallContext } from "../types.js";

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
};

export type ToolInputSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
};

/**
 * One MCP tool: what agents see (`name`, `description`, `inputSchema`), what it
 * needs (`permission`, `assets`), and a handler written only against `Backend`.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  permission: TokenPermission;
  /** The module that adds this tool: listed and callable only where it is on. */
  module?: ModuleId;
  /** Also gated by the project's asset policy for this identity. */
  assets?: boolean;
  /** Answers without a backend data call; a remote backend asks the host to authorize it. */
  local?: boolean;
  /** Listed only when the backend can serve it (memory tools before memory lands). */
  available?: (backend: Backend) => boolean;
  handler: (backend: Backend, args: Record<string, unknown>, ctx: CallContext) => Promise<ToolResult>;
}

export const textResult = (value: unknown, isError = false): ToolResult => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true as const } : {}),
});

export const compactError = (value: unknown): ToolResult => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  isError: true,
});

/** Narrow untyped MCP arguments to the loose input shape a backend method validates. */
export function input<T>(args: Record<string, unknown>): T {
  return args as T;
}
