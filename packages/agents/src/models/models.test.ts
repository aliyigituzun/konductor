import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reduceCatalog, withCatalogModels } from "./catalog.js";
import { listConnectionModels, modelsUrl, parseModelList } from "./connection.js";

const remote = {
  anthropic: {
    models: {
      old: { id: "old", name: "Old", tool_call: true, release_date: "2026-12-01", status: "deprecated" },
      a: { id: "a", name: "A", tool_call: true, release_date: "2026-01-01", limit: { context: 200000 } },
      b: { id: "b", name: "B", tool_call: true, release_date: "2026-06-01", modalities: { output: ["text"] } },
      image: { id: "image", tool_call: true, modalities: { output: ["image"] } },
      embed: { id: "embed", tool_call: false },
      broken: null,
    },
  },
  empty: { models: {} },
};

describe("model catalog", () => {
  test("keeps models an agent can run, newest first, retiring last", () => {
    expect(reduceCatalog(remote)).toEqual({
      anthropic: [
        { id: "b", title: "B" },
        { id: "a", title: "A", context_window: 200000 },
        { id: "old", title: "Old", deprecated: true },
      ],
    });
    expect(reduceCatalog("nonsense")).toEqual({});
  });

  test("replaces only lists that name a catalog provider", () => {
    const catalog = { version: 1 as const, url: "x", fetched_at: "2026-12-11T00:00:00.000Z", providers: reduceCatalog(remote) };
    const providers = [
      { id: "anthropic", title: "Anthropic", models: [{ id: "static" }], models_catalog: "anthropic" },
      { id: "local", title: "Local", models: [{ id: "mine" }] },
    ];
    const [vendor, local] = withCatalogModels(providers, catalog);
    expect(vendor!.models.map((model) => model.id)).toEqual(["b", "a", "old"]);
    expect(vendor!.models_source?.kind).toBe("catalog");
    expect(local).toMatchObject({ models: [{ id: "mine" }], models_source: { kind: "manifest" } });
    expect(withCatalogModels(providers, null)[0]).toMatchObject({ models: [{ id: "static" }], models_source: { kind: "manifest" } });
  });

  test("is fetched once, cached on disk, and survives the source going away", async () => {
    const home = await mkdtemp(join(tmpdir(), "konductor-models-"));
    let hits = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits += 1; return Response.json(remote); } });
    const url = `http://127.0.0.1:${server.port}/`;
    const read = async () => {
      const child = Bun.spawn([process.execPath, "-e", `
        const { modelCatalog } = await import(${JSON.stringify(fileURLToPath(new URL("./catalog.ts", import.meta.url)))});
        const [first, second] = await Promise.all([modelCatalog(), modelCatalog()]);
        console.log(JSON.stringify([first?.providers.anthropic.length ?? null, second?.providers.anthropic.length ?? null]));
      `], { env: { ...process.env, KONDUCTOR_HOME: home, KONDUCTOR_MODEL_CATALOG_URL: url }, stdout: "pipe", stderr: "inherit" });
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return JSON.parse(out) as unknown;
    };
    try {
      expect(await read()).toEqual([3, 3]);
      expect(hits).toBe(1);
      server.stop(true);
      expect(await read()).toEqual([3, 3]);
    } finally {
      server.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("connection models", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  afterEach(() => { server?.stop(true); server = null; });

  test("the list address follows the endpoint's own version segment", () => {
    expect(modelsUrl({ endpoint: "https://api.anthropic.com", provider: "anthropic" })).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(modelsUrl({ endpoint: "https://api.openai.com/v1/", provider: "openai" })).toBe("https://api.openai.com/v1/models");
    expect(modelsUrl({ endpoint: "http://127.0.0.1:11434", provider: "ollama" })).toBe("http://127.0.0.1:11434/v1/models");
    expect(modelsUrl({ endpoint: "https://generativelanguage.googleapis.com", provider: "google" })).toContain("/v1beta/models");
  });

  test("reads Anthropic, OpenAI-style and Google lists", () => {
    expect(parseModelList({ data: [{ id: "claude-x", display_name: "Claude X", max_input_tokens: 1000000, lifecycle: "active" }, { id: "qwen:7b" }] }))
      .toEqual([{ id: "claude-x", title: "Claude X", context_window: 1000000 }, { id: "qwen:7b" }]);
    expect(parseModelList({ models: [
      { name: "models/gemini-x", displayName: "Gemini X", supportedGenerationMethods: ["generateContent"] },
      { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
    ] })).toEqual([{ id: "gemini-x", title: "Gemini X" }]);
    expect(parseModelList({ error: "no" })).toBeNull();
  });

  test("sends the key in the provider's header and never follows a redirect with it", async () => {
    const seen: Array<[string, string | null, string | null]> = [];
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
      const url = new URL(request.url);
      seen.push([url.pathname, request.headers.get("x-api-key"), request.headers.get("authorization")]);
      if (url.pathname.startsWith("/moved")) return Response.redirect(new URL("/elsewhere", url).toString(), 302);
      if (url.pathname.startsWith("/denied")) return new Response("secret detail", { status: 401 });
      return Response.json({ data: [{ id: "m" }] });
    } });
    const base = `http://127.0.0.1:${server.port}`;
    const result = await listConnectionModels({ title: "A", endpoint: base, provider: "anthropic" }, "k1");
    expect(result).toMatchObject({ models: [{ id: "m" }], source: { kind: "connection" } });
    await listConnectionModels({ title: "B", endpoint: base, provider: "openai" }, "k2");
    expect(seen).toEqual([["/v1/models", "k1", null], ["/v1/models", null, "Bearer k2"]]);

    await expect(listConnectionModels({ title: "C", endpoint: `${base}/moved`, provider: "openai" }, "k3")).rejects.toThrow('"C" could not be reached.');
    expect(seen.some(([path]) => path === "/elsewhere")).toBe(false);
    await expect(listConnectionModels({ title: "D", endpoint: `${base}/denied`, provider: "openai" }, "k4")).rejects.toThrow('"D" rejected its API key.');
  });
});
