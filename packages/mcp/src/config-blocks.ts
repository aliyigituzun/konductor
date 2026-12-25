/**
 * Per-adapter MCP configuration for an agent that reaches a host's `/mcp` endpoint
 * over Streamable HTTP. Tokens are referenced through `KONDUCTOR_ACCESS_TOKEN` so the
 * printed blocks can be committed or shared without leaking a secret.
 */
export type McpConfigBlock = {
  adapter: "claude_code" | "codex" | "gemini" | "opencode" | "stdio";
  title: string;
  /** Where the block goes. */
  file: string;
  format: "json" | "toml" | "shell";
  text: string;
};

export const TOKEN_ENV = "KONDUCTOR_ACCESS_TOKEN";

/** A shell word, single-quoted when it holds anything but plain characters (e.g. an author's name). */
function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function mcpEndpoint(baseUrl: string, projectId: string | null): string {
  const url = `${baseUrl.replace(/\/+$/, "")}/mcp`;
  return projectId ? `${url}?project=${encodeURIComponent(projectId)}` : url;
}

export function mcpConfigBlocks(options: {
  endpoint: string;
  /** `konductor mcp serve` arguments for the stdio alternative, e.g. `--remote team`. */
  stdioArgs: string[];
}): McpConfigBlock[] {
  const { endpoint } = options;
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  return [
    {
      adapter: "claude_code",
      title: "Claude Code",
      file: ".mcp.json",
      format: "json",
      text: json({
        mcpServers: {
          konductor: { type: "http", url: endpoint, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } },
        },
      }),
    },
    {
      adapter: "codex",
      title: "Codex",
      file: "~/.codex/config.toml",
      format: "toml",
      text: [
        "[mcp_servers.konductor]",
        `url = ${JSON.stringify(endpoint)}`,
        `bearer_token_env_var = "${TOKEN_ENV}"`,
      ].join("\n"),
    },
    {
      adapter: "gemini",
      title: "Gemini CLI",
      file: "~/.gemini/settings.json",
      format: "json",
      text: json({
        mcpServers: {
          konductor: { httpUrl: endpoint, headers: { Authorization: `Bearer $${TOKEN_ENV}` } },
        },
      }),
    },
    {
      adapter: "opencode",
      title: "OpenCode",
      file: "opencode.json",
      format: "json",
      text: json({
        mcp: {
          konductor: {
            type: "remote",
            url: endpoint,
            enabled: true,
            headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` },
          },
        },
      }),
    },
    {
      adapter: "stdio",
      title: "Any MCP client (stdio, through the local CLI)",
      file: "command",
      format: "shell",
      text: ["konductor", "mcp", "serve", ...options.stdioArgs].map(shellWord).join(" "),
    },
  ];
}
