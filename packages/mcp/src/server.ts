import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ToolError, type Backend } from "./types.js";
import { availableTools, compactError, findTool, textResult, toolAuthorization } from "./tools/index.js";

export const MCP_SERVER_INFO = { name: "konductor", version: "0.2.0" } as const;

/**
 * The Konductor MCP server for one backend, transport-agnostic: the CLI connects it
 * to stdio, the host to Streamable HTTP.
 */
export function createMcpServer(backend: Backend): Server {
  const server = new Server(
    { ...MCP_SERVER_INFO },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: availableTools(backend).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = findTool(name);
    if (!tool || (tool.available && !tool.available(backend))) {
      return compactError({ error: `Unknown tool: ${name}` });
    }
    try {
      const ctx = await backend.authorize(toolAuthorization(tool));
      return await tool.handler(backend, (args ?? {}) as Record<string, unknown>, ctx);
    } catch (error) {
      if (error instanceof ToolError) {
        return error.compact ? compactError(error.body) : textResult(error.body, true);
      }
      throw error;
    }
  });

  return server;
}
