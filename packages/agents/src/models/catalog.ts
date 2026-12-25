import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GLOBAL_DIR } from "@konductor/store";
import { ModelCatalogSchema, offeredModels, type AdapterProvider, type ModelCatalog, type ModelOption } from "@konductor/schema";

/**
 * The public model catalog, models.dev: which models each provider currently
 * serves. It needs no key and the request carries nothing about this install.
 *
 * The reduced copy is kept in <KONDUCTOR_HOME>/cache/model-catalog.json. A stale copy is
 * served at once and refreshed behind the request, so a slow or missing network
 * never holds up the dashboard; with no copy at all the manifest's own list stands.
 *
 * KONDUCTOR_MODEL_CATALOG_URL points elsewhere, or "off" disables the lookup.
 */
const DEFAULT_URL = "https://models.dev/api.json";
const FRESH_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 15_000;
/** How long a first-ever request waits before answering from the manifests. */
const FIRST_WAIT_MS = 4_000;

/** The fields read from a models.dev entry; everything else there is ignored. */
type RemoteModel = {
  id?: unknown;
  name?: unknown;
  tool_call?: unknown;
  status?: unknown;
  release_date?: unknown;
  modalities?: { output?: unknown } | null;
  limit?: { context?: unknown } | null;
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Text out and tool calls. Audio out means a realtime model, which no harness drives. */
function isRunnable(model: RemoteModel): boolean {
  if (model.tool_call !== true) return false;
  const output = model.modalities?.output;
  return !Array.isArray(output) || (output.includes("text") && !output.includes("audio"));
}

/** The ids `reduceCatalog` leaves out, so a provider's own list can be told apart from news. */
export function excludedModels(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(Object.entries(raw as Record<string, { models?: Record<string, RemoteModel | null> } | null>)
    .map(([id, provider]) => [id, Object.values(provider?.models ?? {})
      .filter((model): model is RemoteModel => Boolean(model && text(model.id)) && !isRunnable(model!))
      .map((model) => text(model.id))] as const)
    .filter(([, ids]) => ids.length > 0));
}

/** Keep what a coding agent can run, newest first, retiring last. */
export function reduceCatalog(raw: unknown): Record<string, ModelOption[]> {
  const providers: Record<string, ModelOption[]> = {};
  if (!raw || typeof raw !== "object") return providers;
  for (const [providerId, provider] of Object.entries(raw as Record<string, { models?: Record<string, RemoteModel | null> } | null>)) {
    const models = Object.values(provider?.models ?? {})
      .filter((model): model is RemoteModel => Boolean(model && text(model.id)) && isRunnable(model!))
      .sort((a, b) =>
        Number(a.status === "deprecated") - Number(b.status === "deprecated")
        || text(b.release_date).localeCompare(text(a.release_date))
        || text(a.id).localeCompare(text(b.id)));
    if (models.length === 0) continue;
    providers[providerId] = models.map((model) => {
      const context = model.limit?.context;
      return {
        id: text(model.id),
        ...(text(model.name) ? { title: text(model.name) } : {}),
        ...(typeof context === "number" && Number.isInteger(context) && context > 0 ? { context_window: context } : {}),
        ...(model.status === "deprecated" ? { deprecated: true } : {}),
      };
    });
  }
  return providers;
}

const cacheFile = () => join(GLOBAL_DIR, "cache", "model-catalog.json");
let memory: ModelCatalog | null = null;
let refreshing: Promise<ModelCatalog | null> | null = null;
let lastFailure = 0;

async function readCache(url: string): Promise<ModelCatalog | null> {
  if (memory?.url === url) return memory;
  try {
    const parsed = ModelCatalogSchema.parse(JSON.parse(await readFile(cacheFile(), "utf-8")));
    if (parsed.url === url) return (memory = parsed);
  } catch { /* Missing or unreadable: fetched again. */ }
  return null;
}

function refresh(url: string): Promise<ModelCatalog | null> {
  refreshing ??= (async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const raw: unknown = await response.json();
      const providers = reduceCatalog(raw);
      if (Object.keys(providers).length === 0) throw new Error("The catalog lists no models.");
      memory = { version: 2, url, fetched_at: new Date().toISOString(), providers, excluded: excludedModels(raw) };
      lastFailure = 0;
      // The host and the dev server may both refresh; a rename keeps the file whole.
      const file = cacheFile();
      const temporary = `${file}.${process.pid}.tmp`;
      await mkdir(join(GLOBAL_DIR, "cache"), { recursive: true });
      await writeFile(temporary, JSON.stringify(memory), "utf-8");
      await rename(temporary, file);
    } catch {
      // A failed write still leaves the fetched copy usable from memory.
      if (memory?.url !== url || Date.now() - Date.parse(memory.fetched_at) > FRESH_MS) lastFailure = Date.now();
    } finally {
      refreshing = null;
    }
    return memory?.url === url ? memory : null;
  })();
  return refreshing;
}

/** The current catalog, or null when it is off or has never been reachable. */
export async function modelCatalog(): Promise<ModelCatalog | null> {
  const url = process.env["KONDUCTOR_MODEL_CATALOG_URL"]?.trim() || DEFAULT_URL;
  if (url === "off") return null;
  const cached = await readCache(url);
  if (cached && Date.now() - Date.parse(cached.fetched_at) < FRESH_MS) return cached;
  if (Date.now() - lastFailure < RETRY_MS) return cached;
  const pending = refresh(url);
  if (cached) return cached;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FIRST_WAIT_MS); });
  return Promise.race([pending, waited]).finally(() => clearTimeout(timer));
}

/** A manifest's providers with the catalog's lists in place of the built-in ones. */
export function withCatalogModels(providers: AdapterProvider[], catalog: ModelCatalog | null): AdapterProvider[] {
  return providers.map((provider) => {
    const listed = provider.models_catalog ? catalog?.providers[provider.models_catalog] : undefined;
    return listed
      ? { ...provider, models: offeredModels(provider, listed), models_source: { kind: "catalog", fetched_at: catalog!.fetched_at } }
      : { ...provider, models_source: { kind: "manifest", fetched_at: null } };
  });
}
