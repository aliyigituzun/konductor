import { bareModelId, findModel, isSameModel, type ConnectionModels, type ModelListSource, type ModelOption, type Session } from "@konductor/schema";
import type { AdapterInfo, AdapterProvider } from "./registry.js";
import type { AgentProfile, ProviderConnection } from "./types.js";
import { timeAgo } from "./labels.js";

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic", openai: "OpenAI", google: "Google", openrouter: "OpenRouter", xai: "xAI",
  opencode: "OpenCode Zen", ollama: "Ollama", "github-copilot": "GitHub Copilot",
};

export function providerLabel(id: string | null | undefined): string {
  return id ? PROVIDER_LABELS[id] ?? id : "";
}

/** The provider a profile runs on: the one it names, or the harness's first. */
export function profileProvider(profile: Pick<AgentProfile, "provider">, adapter: AdapterInfo | null): AdapterProvider | null {
  if (profile.provider) return adapter?.providers.find((item) => item.id === profile.provider) ?? null;
  return adapter?.providers[0] ?? null;
}

/** A model's display name; its id when no list names it. */
export function modelName(models: readonly ModelOption[], id: string, provider?: string | null): string {
  return findModel(models, id, provider)?.title ?? id;
}

/** "Anthropic · Claude Sonnet 5.5", or "Anthropic · harness default". */
export function describeModel(profile: Pick<AgentProfile, "provider" | "model">, adapter: AdapterInfo | null): string {
  const provider = profileProvider(profile, adapter);
  const model = profile.model?.trim();
  return [
    provider?.title ?? providerLabel(profile.provider),
    model ? modelName(provider?.models ?? [], model, provider?.id) : "harness default",
  ].filter(Boolean).join(" · ");
}

/** The connection a launch would use: the one named, or the first that fits. */
export function activeConnection(
  connections: ProviderConnection[],
  adapterId: string | undefined,
  providerId: string | undefined,
  connectionId: string | undefined,
): ProviderConnection | null {
  if (connectionId) return connections.find((item) => item.id === connectionId) ?? null;
  return connections.find((item) => item.enabled && item.provider === providerId && item.compatible_adapters.includes(adapterId ?? "")) ?? null;
}

/** What the profile editor's connection picker says when none is pinned. */
export function automaticConnectionLabel(available: Pick<ProviderConnection, "title">[]): string {
  return available[0] ? `Automatic (${available[0].title})` : "No connection available";
}

/**
 * Whether the list knows a model id. Null when that cannot be said: no id, or a
 * provider whose models are not listed anywhere (a local server).
 */
export function isListed(provider: Pick<AdapterProvider, "id" | "models" | "model_aliases"> | null, id: string): boolean | null {
  const model = id.trim();
  if (!model || !provider || provider.models.length === 0) return null;
  return provider.model_aliases?.includes(bareModelId(model, provider.id)) || findModel(provider.models, model, provider.id) !== null;
}

/** "1M context", "200k context", or "". */
export function contextWindowLabel(tokens: number | undefined): string {
  if (!tokens) return "";
  return tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M context`
    : `${Math.round(tokens / 1000)}k context`;
}

/** Where a list came from, e.g. "models.dev, 2h ago". */
export function listSourceLabel(source: ModelListSource | undefined, connection?: Pick<ProviderConnection, "title"> | null): string {
  if (source?.kind === "connection") return `From ${connection?.title ?? "the provider"}`;
  if (source?.kind === "catalog") return `models.dev${source.fetched_at ? `, ${timeAgo(source.fetched_at)}` : ""}`;
  return "Built-in list, may be out of date";
}

export type SessionModel = {
  /** Provider and model as they run, or as asked for until the harness says. */
  label: string;
  /** The model alone, for compact rows; "" when only the default is known. */
  model: string;
  /** Set when the harness runs something other than what was asked for. */
  mismatch: string | null;
};

export function sessionModel(session: Pick<Session, "provider" | "model"> & { reported_model?: string | null | undefined }): SessionModel {
  const { provider, model: requested } = session;
  const reported = session.reported_model ?? null;
  const prefix = providerLabel(provider);
  if (!reported) {
    const label = [prefix, requested ? bareModelId(requested, provider) : "harness default"].filter(Boolean).join(" · ");
    return { label, model: requested ? bareModelId(requested, provider) : "", mismatch: null };
  }
  const running = bareModelId(reported, provider);
  // `opencode/big-pickle` on an Anthropic session names its own provider.
  const otherProvider = running.includes("/") && provider !== "openrouter";
  const label = [otherProvider ? "" : prefix, running].filter(Boolean).join(" · ");
  const matches = !requested || isSameModel(requested, reported, provider);
  return { label, model: running, mismatch: matches ? null : `Running ${running}, not ${bareModelId(requested, provider)}` };
}

const LIVE_FRESH_MS = 5 * 60 * 1000;
const live = new Map<string, { at: number; list: Promise<ConnectionModels> }>();

/** A connection's own model list, asked for once per few minutes. */
export function connectionModels(projectId: string, connection: ProviderConnection, load: (projectId: string, connectionId: string) => Promise<ConnectionModels>): Promise<ConnectionModels> {
  const key = `${projectId}:${connection.id}:${connection.endpoint}`;
  const known = live.get(key);
  if (known && Date.now() - known.at < LIVE_FRESH_MS) return known.list;
  const list = load(projectId, connection.id);
  live.set(key, { at: Date.now(), list });
  list.catch(() => live.delete(key));
  return list;
}
