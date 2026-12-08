import type { AssetBackend, AssetMetadataUpdate, AssetRequestInput, AssetSource, Backend, CreateAssetInput } from "../types.js";
import { input, textResult, type ToolDefinition, type ToolResult } from "./define.js";

/** Asset tools run only where the backend carries asset operations. */
async function withAssets(
  backend: Backend,
  work: (assets: AssetBackend) => Promise<ToolResult>,
): Promise<ToolResult> {
  if (!backend.assets) return textResult({ error: "Asset management is not available here." }, true);
  return work(backend.assets);
}

export const assetTools: ToolDefinition[] = [
  {
    name: "get_asset_context",
    description:
      "Returns asset folders (buckets nest via parent_id; null is the root), logical assets, all variations, and open asset requests (to-dos asking for an asset that is missing or needs a better version). Folder and asset metadata is included only when its expose_to_agents switch is enabled.",
    inputSchema: { type: "object", properties: {}, required: [] },
    permission: "assets.read",
    assets: true,
    handler: async (backend, _args, ctx) => withAssets(backend, async (assets) =>
      textResult(await assets.context(ctx))),
  },
  {
    name: "request_asset",
    description:
      "Asks the operator for an asset you need: creates an empty logical asset in a folder and an asset-request to-do (optionally placed in feature phases). Use it instead of inventing placeholder files; the request closes when the operator uploads or resolves it.",
    inputSchema: {
      type: "object",
      properties: {
        bucket_id: { type: "string" },
        name: { type: "string", description: "Short asset name, e.g. \"Checkout hero\"." },
        note: { type: "string", description: "What is needed and why." },
        phase_ids: { type: "array", items: { type: "string" } },
      },
      required: ["bucket_id", "name"],
    },
    permission: "assets.write",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) =>
      textResult(await assets.request(input<AssetRequestInput>(args), ctx))),
  },
  {
    name: "create_asset",
    description:
      "Uploads a project file as the first variation of a new logical asset in an existing folder (bucket_id may be any folder id, including nested ones). Agent uploads start pending approval.",
    inputSchema: {
      type: "object",
      properties: {
        bucket_id: { type: "string" },
        name: { type: "string" },
        source_project_path: { type: "string" },
        variation_name: { type: "string" },
        media_type: { type: "string" },
        used: { type: "boolean" },
        metadata: { type: "object" },
      },
      required: ["bucket_id", "name", "source_project_path"],
    },
    permission: "assets.write",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) => {
      const a = input<CreateAssetInput>(args);
      if (!a.bucket_id || !a.name || !a.source_project_path) {
        return textResult({ error: "bucket_id, name, and source_project_path are required" }, true);
      }
      return textResult(await assets.create(a, ctx));
    }),
  },
  {
    name: "add_asset_variation",
    description:
      "Uploads a project file as another A/B or design variation of an existing logical asset.",
    inputSchema: {
      type: "object",
      properties: {
        asset_id: { type: "string" },
        source_project_path: { type: "string" },
        variation_name: { type: "string" },
        media_type: { type: "string" },
        used: { type: "boolean" },
      },
      required: ["asset_id", "source_project_path"],
    },
    permission: "assets.write",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) => {
      const a = input<AssetSource & { asset_id?: string }>(args);
      if (!a.asset_id || !a.source_project_path) {
        return textResult({ error: "asset_id and source_project_path are required" }, true);
      }
      const { asset_id: assetId, ...source } = a;
      return textResult(await assets.addVariation(assetId, source, ctx));
    }),
  },
  {
    name: "set_asset_variation_used",
    description:
      "Marks one asset variation as used or not used. Multiple variations of the same asset may be used simultaneously.",
    inputSchema: {
      type: "object",
      properties: {
        asset_id: { type: "string" },
        variation_id: { type: "string" },
        used: { type: "boolean" },
      },
      required: ["asset_id", "variation_id", "used"],
    },
    permission: "assets.write",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) => {
      const a = input<{ asset_id?: string; variation_id?: string; used?: boolean }>(args);
      if (!a.asset_id || !a.variation_id || typeof a.used !== "boolean") {
        return textResult({ error: "asset_id, variation_id, and used are required" }, true);
      }
      return textResult(await assets.setVariationUsed(a.asset_id, a.variation_id, a.used, ctx));
    }),
  },
  {
    name: "delete_asset_variation",
    description: "Deletes one managed variation and its uploaded copy.",
    inputSchema: {
      type: "object",
      properties: {
        asset_id: { type: "string" },
        variation_id: { type: "string" },
      },
      required: ["asset_id", "variation_id"],
    },
    permission: "assets.delete",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) => {
      const a = input<{ asset_id?: string; variation_id?: string }>(args);
      if (!a.asset_id || !a.variation_id) {
        return textResult({ error: "asset_id and variation_id are required" }, true);
      }
      await assets.deleteVariation(a.asset_id, a.variation_id, ctx);
      return textResult({ success: true, deleted: a.variation_id });
    }),
  },
  {
    name: "delete_asset",
    description: "Deletes a logical asset and all of its managed variations.",
    inputSchema: {
      type: "object",
      properties: { asset_id: { type: "string" } },
      required: ["asset_id"],
    },
    permission: "assets.delete",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) => {
      const a = input<{ asset_id?: string }>(args);
      if (!a.asset_id) return textResult({ error: "asset_id is required" }, true);
      await assets.delete(a.asset_id, ctx);
      return textResult({ success: true, deleted: a.asset_id });
    }),
  },
  {
    name: "update_asset_metadata",
    description:
      "Updates optional metadata for an asset or folder (target_type \"category\" targets a folder). Set expose_to_agents to control whether future agents receive that metadata.",
    inputSchema: {
      type: "object",
      properties: {
        target_type: { type: "string", enum: ["asset", "category"] },
        target_id: { type: "string" },
        description: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        fields: { type: "object", additionalProperties: { type: "string" } },
        expose_to_agents: { type: "boolean" },
      },
      required: ["target_type", "target_id", "expose_to_agents"],
    },
    permission: "assets.write",
    assets: true,
    handler: async (backend, args, ctx) => withAssets(backend, async (assets) =>
      textResult(await assets.updateMetadata(input<AssetMetadataUpdate>(args), ctx))),
  },
];
