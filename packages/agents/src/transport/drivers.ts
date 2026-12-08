import type { TransportKind } from "@konductor/schema";
import { AcpDriver } from "./acp.js";
import { ClaudeAgentSdkDriver, type ClaudeAgentSdkDriverOptions } from "./claude-agent-sdk.js";
import { CodexAppServerDriver } from "./codex-app-server.js";
import { ManagedAgentsDriver, type ManagedAgentsDriverOptions } from "./managed-agents.js";
import { TmuxTransportDriver, type TmuxDriverOptions } from "./tmux-driver.js";
import type { AgentTransportDriver } from "./types.js";

export type DefaultDriverOptions = {
  claude?: ClaudeAgentSdkDriverOptions;
  managed?: ManagedAgentsDriverOptions;
  /** Omit to leave tmux out (no fallback). */
  tmux?: TmuxDriverOptions;
};

/** One driver per transport kind, ready for `selectTransport`. */
export function defaultTransportDrivers(
  options: DefaultDriverOptions = {},
): Partial<Record<TransportKind, AgentTransportDriver>> {
  const drivers: Partial<Record<TransportKind, AgentTransportDriver>> = {
    claude_agent_sdk: new ClaudeAgentSdkDriver(options.claude),
    codex_app_server: new CodexAppServerDriver(),
    acp: new AcpDriver(),
    managed_agents: new ManagedAgentsDriver(options.managed),
  };
  if (options.tmux) drivers.tmux = new TmuxTransportDriver(options.tmux);
  return drivers;
}
