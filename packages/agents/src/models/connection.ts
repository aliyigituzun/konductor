import type { ConnectionModels, ModelOption, ProviderConnection } from "@konductor/schema";
import { loadAdapters } from "../adapters/registry.js";
import { modelCatalog } from "./catalog.js";

/** The connection's endpoint did not answer with a model list. Carries no response body. */
export class ConnectionModelsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionModelsError";
  }
}

type Connection = Pick<ProviderConnection, "title" | "endpoint" | "provider"> & Partial<Pick<ProviderConnection, "auth_env">>;

/** What is known about a provider apart from its endpoint's answer. */
export type KnownProvider = {
  models: ModelOption[];
  /** Ids known to be something other than a model an agent can run. */
  excluded: string[];
  /** The provider's usual base URL. */
  endpoint: string | null;
};

const ANTHROPIC_VERSION = "2023-06-01";
const TIMEOUT_MS = 10_000;

const basePath = (url: URL): string => url.pathname.replace(/\/+$/, "");

/** `https://host`, `https://host/v1` and `https://host/v1/` all list at `/v1/models`. */
export function modelsUrl(connection: Pick<ProviderConnection, "endpoint" | "provider">): string {
  const url = new URL(connection.endpoint);
  const version = connection.provider === "google" ? "v1beta" : "v1";
  const path = basePath(url);
  if (/\/models$/.test(path)) url.pathname = path;
  // Copilot's API carries no version segment.
  else if (connection.provider === "github-copilot" || /\/v\d+(beta|alpha)?$/.test(path)) url.pathname = `${path}/models`;
  else url.pathname = `${path}/${version}/models`;
  if (connection.provider === "anthropic") url.searchParams.set("limit", "1000");
  if (connection.provider === "google") url.searchParams.set("pageSize", "1000");
  return url.toString();
}

function authHeaders(connection: Connection, key: string | null): Record<string, string> {
  const { provider } = connection;
  // MiniMax and others serve Anthropic's protocol, headers included, under `/anthropic`.
  if (provider === "anthropic" || /\/anthropic(\/v\d+)?$/.test(basePath(new URL(connection.endpoint)))) {
    return { "anthropic-version": ANTHROPIC_VERSION, ...(key ? { "x-api-key": key } : {}) };
  }
  if (!key) return {};
  if (provider === "google") return { "x-goog-api-key": key };
  if (provider === "azure") return { "api-key": key };
  return { Authorization: `Bearer ${key}` };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const CHAT_TYPES = new Set(["chat", "language", "model"]);
/** Ids of models that are not for chat, for lists that say nothing but the id. */
const NOT_CHAT = /embed|whisper|tts|dall-e|image|moderation|realtime|transcri|audio|sora|rerank|guard|speech|[:-]batch$|-live(-|$)/i;

/**
 * Whether a listed model can drive an agent: text out, with tool calls. Null when the
 * row does not say. Each gateway describes this in its own shape.
 */
function runnable(row: Record<string, unknown>): boolean | null {
  const capabilities = asRecord(row["capabilities"]);
  const type = row["type"] ?? capabilities["type"];
  if (typeof type === "string" && !CHAT_TYPES.has(type)) return false;
  const output = asRecord(row["architecture"])["output_modalities"] ?? asRecord(row["modalities"])["output"];
  if (Array.isArray(output) && (!output.includes("text") || output.includes("audio"))) return false;
  const methods = row["supportedGenerationMethods"];
  if (Array.isArray(methods) && !methods.includes("generateContent")) return false;

  const parameters = row["supported_parameters"];
  if (Array.isArray(parameters)) return parameters.includes("tools");
  if (type === "language" && Array.isArray(row["tags"])) return row["tags"].includes("tool-use");
  if (Array.isArray(row["providers"])) return row["providers"].some((item) => asRecord(item)["supports_tools"] === true);
  for (const flag of [
    row["supports_tools"],
    capabilities["function_calling"],
    asRecord(capabilities["tools"])["supported"],
    asRecord(capabilities["supports"])["tool_calls"],
  ]) if (typeof flag === "boolean") return flag;
  return null;
}

/**
 * Google's rows do not mention tools. Its general models think over a 1M context; the
 * image, robotics and computer-use ones that also answer `generateContent` have less.
 */
const isNewGemini = (row: Record<string, unknown>): boolean =>
  /^models\/gemini-/.test(String(row["name"])) && row["thinking"] === true && typeof row["inputTokenLimit"] === "number" && row["inputTokenLimit"] >= 1_000_000;

function isFree(row: Record<string, unknown>): boolean {
  const text = asRecord(asRecord(row["cost"])["text"]);
  return asRecord(text["input"])["price"] === 0 && asRecord(text["output"])["price"] === 0;
}

/**
 * Reads the OpenAI-style and Anthropic `data` lists, Google's `models`, and Together's
 * bare array, keeping what an agent can run. Models already known come first, in their
 * known order and with whatever the row leaves out. `knownOnly` drops the unknown ones a
 * row says nothing about, except fine-tunes and new Gemini models.
 */
export function parseModelList(
  body: unknown,
  known: KnownProvider | null = null,
  { freeOnly = false, knownOnly = false }: { freeOnly?: boolean; knownOnly?: boolean } = {},
): ModelOption[] | null {
  const root = asRecord(body);
  const rows = [body, root["data"], root["models"]].find((item) => Array.isArray(item)) as unknown[] | undefined;
  if (!rows) return null;
  const catalog = new Map((known?.models ?? []).map((model) => [model.id, model]));
  const excluded = new Set(known?.excluded);
  const models = new Map<string, ModelOption>();
  for (const row of rows.map(asRecord)) {
    const name = typeof row["name"] === "string" ? row["name"].replace(/^models\//, "") : "";
    const id = typeof row["id"] === "string" ? row["id"] : name;
    if (!id || (freeOnly && !isFree(row))) continue;
    const listed = catalog.get(id);
    const verdict = runnable(row) ?? (listed ? true : excluded.has(id) ? false : null);
    if (verdict === false || (!listed && NOT_CHAT.test(id))) continue;
    if (knownOnly && verdict === null && !id.startsWith("ft:") && !isNewGemini(row)) continue;
    const title = row["display_name"] ?? row["displayName"] ?? (name !== id ? name : undefined);
    const context = [
      row["max_input_tokens"], row["inputTokenLimit"], row["context_length"], row["context_window"],
      asRecord(row["limit"])["context"], row["max_context_length"],
      asRecord(asRecord(row["capabilities"])["limits"])["max_context_window_tokens"],
    ].find((value) => typeof value === "number" && Number.isInteger(value) && value > 0) as number | undefined;
    models.set(id, {
      ...listed,
      id,
      ...(typeof title === "string" && title ? { title } : {}),
      ...(context ? { context_window: context } : {}),
      ...(row["lifecycle"] === "deprecated" ? { deprecated: true } : {}),
    });
  }
  // Anthropic lists `claude-haiku-4-5-20251001` but also runs `claude-haiku-4-5`.
  const dated = new Set([...models.keys()].map((id) => id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "")));
  for (const [id, model] of catalog) if (!models.has(id) && dated.has(id)) models.set(id, model);
  const order = new Map([...catalog.keys()].map((id, index) => [id, index]));
  return [...models.values()].sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
}

/** The manifests' and public catalog's knowledge of a connection's provider. */
export async function knownProvider(
  connection: Pick<ProviderConnection, "provider" | "compatible_adapters">,
  repoPath?: string,
): Promise<KnownProvider | null> {
  const [{ adapters }, catalog] = await Promise.all([loadAdapters(repoPath), modelCatalog()]);
  const provider = adapters
    .map(({ manifest }) => manifest)
    .sort((a, b) => Number(connection.compatible_adapters.includes(b.id)) - Number(connection.compatible_adapters.includes(a.id)))
    .flatMap((manifest) => manifest.providers)
    .find((item) => item.id === connection.provider);
  if (!provider) return null;
  const source = provider.models_catalog;
  return {
    models: (source ? catalog?.providers[source] : undefined) ?? provider.models,
    excluded: (source ? catalog?.excluded[source] : undefined) ?? [],
    endpoint: provider.endpoint ?? null,
  };
}

/**
 * Ask a provider connection which models its key can use. The key goes only to the
 * endpoint it was saved for: redirects are refused rather than followed with it.
 */
export async function listConnectionModels(
  connection: Connection,
  key: string | null,
  known: KnownProvider | null = null,
): Promise<ConnectionModels> {
  const url = modelsUrl(connection);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json", ...authHeaders(connection, key) },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ConnectionModelsError(`"${connection.title}" could not be reached.`);
  }
  // Google, xAI and Copilot answer a missing or wrong key with 400.
  if ([400, 401, 403].includes(response.status)) {
    throw new ConnectionModelsError(`"${connection.title}" ${key ? "rejected its API key" : "needs an API key"}.`);
  }
  if (response.status === 404) {
    const usual = known?.endpoint && known.endpoint !== connection.endpoint.replace(/\/+$/, "") ? ` Its usual base URL is ${known.endpoint}.` : "";
    const { host, pathname } = new URL(url);
    throw new ConnectionModelsError(`"${connection.title}" has no model list at ${host}${pathname}.${usual}`);
  }
  if (!response.ok) throw new ConnectionModelsError(`"${connection.title}" does not list its models (HTTP ${response.status}).`);
  // OpenCode Zen lists every model to anyone, but without a key runs only the free ones.
  const freeOnly = connection.provider === "opencode" && !key && !connection.auth_env;
  // At the provider's own address the catalog knows the models, so a bare unknown id is an
  // old or special-purpose one. A proxy names its models as it likes, and keeps them all.
  const knownOnly = Boolean(known?.endpoint && known.models.length > 0 && new URL(known.endpoint).host === new URL(url).host);
  const models = parseModelList(await response.json().catch(() => null), known, { freeOnly, knownOnly });
  if (!models) throw new ConnectionModelsError(`"${connection.title}" does not list its models.`);
  return { models, source: { kind: "connection", fetched_at: new Date().toISOString() } };
}
