import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { KonductorConfig } from "@konductor/schema";
import { createMcpServer } from "../server.js";
import type { Backend } from "../types.js";
import { findTool, projectTools, toolModuleOff } from "./index.js";

/** Just enough backend for listing and module checks; nothing here is called for data. */
function fakeBackend(config: Partial<KonductorConfig> | null, fail = false): Backend {
  return {
    kind: "local",
    projectId: () => "p1",
    getConfig: async () => {
      if (fail) throw new Error("no access");
      return config as KonductorConfig | null;
    },
    authorize: async () => ({}) as never,
    assets: {} as never,
    memory: {} as never,
    usageReport: async () => ({ ok: true }),
  } as unknown as Backend;
}

const modules = (on: string[]) => Object.fromEntries(
  ["assets", "wiki", "previews", "memory", "github", "usage"].map((id) => [id, { enabled: on.includes(id), settings: {} }]),
) as KonductorConfig["modules"];

test("module tools are tagged with their module", () => {
  expect(findTool("request_asset")?.module).toBe("assets");
  expect(findTool("memory_search")?.module).toBe("memory");
  expect(findTool("usage_report")?.module).toBe("usage");
  expect(findTool("write_status")?.module).toBeUndefined();
});

test("tools are listed only where their module is on", async () => {
  const names = async (config: Partial<KonductorConfig> | null, fail = false) =>
    (await projectTools(fakeBackend(config, fail))).map((tool) => tool.name);

  const allOff = await names({ modules: modules([]) });
  expect(allOff).toContain("write_status");
  expect(allOff).not.toContain("request_asset");
  expect(allOff).not.toContain("memory_search");
  expect(allOff).not.toContain("usage_report");

  const assetsOn = await names({ modules: modules(["assets", "usage"]) });
  expect(assetsOn).toContain("request_asset");
  expect(assetsOn).toContain("usage_report");
  expect(assetsOn).not.toContain("memory_search");

  // A config this identity cannot read does not hide anything; the host checks calls.
  expect(await names(null, true)).toContain("request_asset");
});

test("calling a tool whose module is off is refused", async () => {
  expect(toolModuleOff(findTool("usage_report")!, { modules: modules([]) } as KonductorConfig)).toBe(true);
  const server = createMcpServer(fakeBackend({ modules: modules([]) }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(clientSide);
  const result = await client.callTool({ name: "usage_report", arguments: {} });
  expect(result.isError).toBe(true);
  expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).code).toBe("MODULE_DISABLED");
  await client.close();
});
