import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ToolError, type Backend } from "./types.js";
import { compactError, findTool, moduleConfig, projectTools, textResult, toolAuthorization, toolModuleOff } from "./tools/index.js";
import { gateToolCall } from "./approvals.js";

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
    tools: (await projectTools(backend)).map((tool) => ({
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
    if (toolModuleOff(tool, await moduleConfig(backend))) {
      return compactError({ error: `${name} belongs to the ${tool.module} module, which is switched off in this project.`, code: "MODULE_DISABLED" });
    }
    try {
      const ctx = await backend.authorize(toolAuthorization(tool));
      const input = (args ?? {}) as Record<string, unknown>;
      // A remote backend's host gates the same call on its side.
      if (backend.kind === "local" && backend.workdir) await gateToolCall(tool.name, input, ctx, backend.workdir());
      return await tool.handler(backend, input, ctx);
    } catch (error) {
      if (error instanceof ToolError) {
        return error.compact ? compactError(error.body) : textResult(error.body, true);
      }
      throw error;
    }
  });

  return server;
}
