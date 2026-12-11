import type { EnvironmentCapabilities, EnvironmentState } from "@konductor/schema";
import type { EnvProcess, ExecResult } from "./process.js";
import {
  EnvironmentError,
  attachUnsupported,
  type Availability,
  type EnvironmentHandle,
  type EnvironmentProvider,
  type ProvisionContext,
  type ReattachContext,
  type SecretReader,
  type SyncBackResult,
} from "./types.js";

/*
 * Claude Managed Agents runs the agent loop and its sandbox in Anthropic's
 * infrastructure. This provider only owns the hosted *environment* (the sandbox
 * configuration sessions reference); the `managed_agents` transport creates the
 * sessions, streams events, and gets work out. Verified against the Managed Agents
 * docs (platform.claude.com/docs/en/managed-agents/environments): `POST /v1/environments`,
 * `GET/DELETE /v1/environments/{id}`, `POST /v1/environments/{id}/archive`, beta header
 * `managed-agents-2026-04-01`.
 */
export const MANAGED_API_URL = "https://api.anthropic.com";
export const MANAGED_BETA = "managed-agents-2026-04-01";
export const ANTHROPIC_VERSION = "2026-10-21";

export const MANAGED_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: false,
  requires_public_mcp: true,
  remote: true,
};

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export class ManagedEnvironmentClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetcher: FetchLike,
    private readonly baseUrl = MANAGED_API_URL,
  ) {}

  private async request(method: string, path: string, body?: unknown) {
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "anthropic-beta": MANAGED_BETA,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return response;
  }

  async create(name: string): Promise<{ id: string }> {
    const response = await this.request("POST", "/v1/environments", {
      name,
      config: {
        type: "cloud",
        // Package managers cover git hosts for clones; MCP servers on the agent (the
        // host's /mcp) are allowed explicitly.
        networking: { type: "limited", allow_package_managers: true, allow_mcp_servers: true },
      },
    });
    if (!response.ok) {
      throw new EnvironmentError(`Creating a managed environment failed (${response.status}): ${(await response.text()).slice(0, 300)}`, "managed");
    }
    const created = (await response.json()) as { id?: unknown };
    if (typeof created.id !== "string") throw new EnvironmentError("The managed environment response had no id.", "managed");
    return { id: created.id };
  }

  async retrieve(id: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const response = await this.request("GET", `/v1/environments/${encodeURIComponent(id)}`);
    return { status: response.status, body: response.ok ? ((await response.json()) as Record<string, unknown>) : null };
  }

  async remove(id: string): Promise<void> {
    const response = await this.request("DELETE", `/v1/environments/${encodeURIComponent(id)}`);
    if (response.ok || response.status === 404) return;
    // An environment still referenced by sessions may refuse deletion; archiving stops new sessions.
    const archived = await this.request("POST", `/v1/environments/${encodeURIComponent(id)}/archive`);
    if (!archived.ok && archived.status !== 404) {
      throw new EnvironmentError(`Deleting the managed environment failed (${response.status}).`, "managed");
    }
  }

  async check(): Promise<{ ok: boolean; status: number }> {
    const response = await this.request("GET", "/v1/environments?limit=1");
    return { ok: response.ok, status: response.status };
  }
}

const NOT_A_PROCESS =
  "Claude Managed Agents runs the agent loop in Anthropic's infrastructure; there is no process to start. " +
  "Use the managed_agents transport.";

export class ManagedEnvironmentHandle implements EnvironmentHandle {
  readonly kind = "managed" as const;
  /** Provider-managed: the checkout lives in each session's hosted sandbox. */
  readonly workdir = "";

  constructor(
    readonly id: string,
    readonly external_id: string,
    private readonly client: ManagedEnvironmentClient,
  ) {}

  spawn(): EnvProcess {
    throw new EnvironmentError(NOT_A_PROCESS, "managed");
  }

  async exec(): Promise<ExecResult> {
    throw new EnvironmentError(NOT_A_PROCESS, "managed");
  }

  async syncBack(): Promise<SyncBackResult> {
    return { pushed: false, detail: "A managed agent pushes its branch from its own sandbox; there is nothing to sync from Konductor." };
  }

  /** Hosted sessions idle on their own; there is nothing to suspend at the environment level. */
  async suspend(): Promise<void> {}
  async resume(): Promise<void> {}

  destroy(): Promise<void> {
    return this.client.remove(this.external_id);
  }

  async status(): Promise<EnvironmentState> {
    const { status, body } = await this.client.retrieve(this.external_id);
    if (status === 404) return "destroyed";
    if (!body) return "failed";
    return body.archived_at ? "destroyed" : "ready";
  }

  takeoverCommand(): null {
    return null;
  }

  async attachSupport(): Promise<Availability> {
    return attachUnsupported(this.kind);
  }
}

export type ManagedDeps = { fetch?: FetchLike; baseUrl?: string };

async function apiKey(settingsRef: string | null, secrets: SecretReader): Promise<string | null> {
  return settingsRef ? secrets(settingsRef) : null;
}

export function createManagedProvider(deps: ManagedDeps = {}): EnvironmentProvider {
  const fetcher: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const clientFor = async (ctx: ProvisionContext) => {
    const key = await apiKey(ctx.settings.managed.api_key_secret_ref, ctx.secrets);
    if (!key) throw new EnvironmentError("No Anthropic API key is configured for managed environments.", "managed");
    return new ManagedEnvironmentClient(key, fetcher, deps.baseUrl);
  };

  return {
    kind: "managed",
    capabilities: MANAGED_CAPABILITIES,

    async available(settings, secrets) {
      if (!settings.managed.enabled) return { ok: false, reason: "Managed environments are turned off in settings." };
      const key = await apiKey(settings.managed.api_key_secret_ref, secrets);
      if (!key) return { ok: false, reason: "No Anthropic API key secret is configured for managed environments." };
      try {
        const check = await new ManagedEnvironmentClient(key, fetcher, deps.baseUrl).check();
        if (check.ok) return { ok: true };
        return {
          ok: false,
          reason: check.status === 401 || check.status === 403
            ? "The Anthropic API key was rejected or lacks Managed Agents access."
            : `The Managed Agents API answered ${check.status}.`,
        };
      } catch (error) {
        return { ok: false, reason: `The Managed Agents API is unreachable: ${error instanceof Error ? error.message : String(error)}` };
      }
    },

    async provision(ctx) {
      const client = await clientFor(ctx);
      const created = await client.create(`konductor-${ctx.spec.project_id}-${ctx.id}`.slice(0, 128));
      ctx.onLog?.(`Created managed environment ${created.id}`);
      return new ManagedEnvironmentHandle(ctx.id, created.id, client);
    },

    async reattach(ctx: ReattachContext) {
      if (!ctx.external_id) throw new EnvironmentError("The managed environment has no provider id to reattach to.", "managed");
      return new ManagedEnvironmentHandle(ctx.id, ctx.external_id, await clientFor(ctx));
    },
  };
}
