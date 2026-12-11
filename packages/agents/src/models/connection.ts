import type { ConnectionModels, ModelOption, ProviderConnection } from "@konductor/schema";

/** The connection's endpoint did not answer with a model list. Carries no response body. */
export class ConnectionModelsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionModelsError";
  }
}

const ANTHROPIC_VERSION = "2023-06-01";
const TIMEOUT_MS = 10_000;

/** `https://host`, `https://host/v1` and `https://host/v1/` all list at `/v1/models`. */
export function modelsUrl(connection: Pick<ProviderConnection, "endpoint" | "provider">): string {
  const url = new URL(connection.endpoint);
  const version = connection.provider === "google" ? "v1beta" : "v1";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = /\/v\d+(beta|alpha)?$/.test(path) ? `${path}/models` : `${path}/${version}/models`;
  if (connection.provider === "anthropic") url.searchParams.set("limit", "1000");
  if (connection.provider === "google") url.searchParams.set("pageSize", "1000");
  return url.toString();
}

function authHeaders(provider: string, key: string | null): Record<string, string> {
  if (provider === "anthropic") return { "anthropic-version": ANTHROPIC_VERSION, ...(key ? { "x-api-key": key } : {}) };
  if (!key) return {};
  return provider === "google" ? { "x-goog-api-key": key } : { Authorization: `Bearer ${key}` };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Reads the OpenAI-style and Anthropic `data` lists, and Google's `models`. */
export function parseModelList(body: unknown): ModelOption[] | null {
  const root = asRecord(body);
  const rows = Array.isArray(root["data"]) ? root["data"] : Array.isArray(root["models"]) ? root["models"] : null;
  if (!rows) return null;
  const models = new Map<string, ModelOption>();
  for (const row of rows.map(asRecord)) {
    const methods = row["supportedGenerationMethods"];
    if (Array.isArray(methods) && !methods.includes("generateContent")) continue;
    const raw = typeof row["id"] === "string" ? row["id"] : typeof row["name"] === "string" ? row["name"].replace(/^models\//, "") : "";
    if (!raw) continue;
    const title = row["display_name"] ?? row["displayName"];
    const context = row["max_input_tokens"] ?? row["inputTokenLimit"] ?? row["context_length"];
    models.set(raw, {
      id: raw,
      ...(typeof title === "string" && title ? { title } : {}),
      ...(typeof context === "number" && Number.isInteger(context) && context > 0 ? { context_window: context } : {}),
      ...(row["lifecycle"] === "deprecated" ? { deprecated: true } : {}),
    });
  }
  return [...models.values()];
}

/**
 * Ask a provider connection which models its key can use. The key goes only to the
 * endpoint it was saved for: redirects are refused rather than followed with it.
 */
export async function listConnectionModels(
  connection: Pick<ProviderConnection, "title" | "endpoint" | "provider">,
  key: string | null,
): Promise<ConnectionModels> {
  let response: Response;
  try {
    response = await fetch(modelsUrl(connection), {
      headers: { Accept: "application/json", ...authHeaders(connection.provider, key) },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ConnectionModelsError(`"${connection.title}" could not be reached.`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new ConnectionModelsError(`"${connection.title}" ${key ? "rejected its API key" : "needs an API key"}.`);
  }
  if (!response.ok) throw new ConnectionModelsError(`"${connection.title}" does not list its models (HTTP ${response.status}).`);
  const models = parseModelList(await response.json().catch(() => null));
  if (!models) throw new ConnectionModelsError(`"${connection.title}" does not list its models.`);
  return { models, source: { kind: "connection", fetched_at: new Date().toISOString() } };
}
