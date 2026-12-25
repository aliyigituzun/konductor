import { AssetBucketColorSchema, AssetManagerConfigSchema, AssetMetadataSchema } from "@konductor/schema";
import { readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  addAssetVariation,
  appendUpdate,
  createAssetBucket,
  createAssetRequest,
  createManagedAsset,
  deleteAssetVariation,
  deleteManagedAsset,
  deleteAssetBucket,
  findOpenAssetRequest,
  listOpenAssetRequests,
  moveAssetBucket,
  moveManagedAsset,
  readAssetLibrary,
  readConfig,
  readStatus,
  repoLocal,
  resolveAssetRequest,
  updateAssetVariation,
  updateAssetBucketMetadata,
  updateAssetBucketSettings,
  updateManagedAssetMetadata,
  writeConfig,
  type AssetUploadInput,
} from "@konductor/store";
import type { ManagedAsset, RegistryEntry, TodoItem } from "@konductor/schema";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { requireProject } from "./projects.js";
import { validatePhaseIds } from "./todos.js";

function badRequest(error: unknown): never {
  throw new ApiError(error instanceof Error ? error.message : String(error), {
    status: 400,
    code: "ASSET_REQUEST_INVALID",
  });
}

const defaultSettings = () => AssetManagerConfigSchema.parse({});

type AssetRequestBody = { note?: unknown; phase_ids?: unknown };

/** Phase ids are checked against the snapshot before anything is written. */
async function validateRequestBody(repoPath: string, body: AssetRequestBody | undefined): Promise<{ note?: string; phase_ids: string[] }> {
  if (body === undefined) return { phase_ids: [] };
  if (typeof body !== "object" || body === null) badRequest(new Error("request must be an object."));
  if (body.note !== undefined && typeof body.note !== "string") badRequest(new Error("Request note must be text."));
  const phaseIds = body.phase_ids === undefined
    ? []
    : validatePhaseIds((await readStatus(repoPath)) ?? { feature_phases: [] }, body.phase_ids);
  return { ...(typeof body.note === "string" ? { note: body.note } : {}), phase_ids: phaseIds };
}

async function raiseAssetRequest(entry: RegistryEntry, asset: ManagedAsset, request: { note?: string; phase_ids: string[] }): Promise<TodoItem> {
  const todo = await createAssetRequest(entry.repo_path, { asset_id: asset.id, asset_name: asset.name, ...request });
  await appendUpdate(entry.repo_path, {
    kind: "milestone",
    subject: "todo",
    action: "created",
    message: `Asset requested "${asset.name}"`,
    agent: "dashboard",
    source: "dashboard",
  });
  return todo;
}

export function registerAssetRoutes(router: Router): void {
  router.get("/api/project/:id/assets", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    const [config, library, requests] = await Promise.all([
      readConfig(entry.repo_path),
      readAssetLibrary(entry.repo_path),
      listOpenAssetRequests(entry.repo_path),
    ]);
    return json({ settings: config?.assets ?? defaultSettings(), library, requests });
  });

  router.put("/api/project/:id/assets/settings", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const current = await readConfig(entry.repo_path);
    if (!current) {
      throw new ApiError("Project has no konductor.config.json.", {
        status: 400,
        code: "CONFIG_MISSING",
      });
    }
    const body = await readJsonBody<unknown>(request);
    const parsed = AssetManagerConfigSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError("Asset settings are invalid.", {
        status: 400,
        code: "ASSET_SETTINGS_INVALID",
        details: parsed.error.errors.map((item) => `${item.path.join(".")}: ${item.message}`),
      });
    }
    await writeConfig(entry.repo_path, { ...current, assets: parsed.data });
    return json({ settings: parsed.data, library: await readAssetLibrary(entry.repo_path) });
  });

  router.get("/api/project/:id/assets/items/:assetId/variations/:variationId/content", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const library = await readAssetLibrary(entry.repo_path);
    const asset = library.assets.find((item) => item.id === params["assetId"]!);
    const variation = asset?.variations.find((item) => item.id === params["variationId"]!);
    if (!variation) {
      throw new ApiError("Asset variation was not found.", { status: 404, code: "ASSET_VARIATION_NOT_FOUND" });
    }
    const root = resolve(repoLocal(entry.repo_path).assetsFilesDir);
    const filePath = resolve(entry.repo_path, variation.storage_path);
    if (filePath !== root && !filePath.startsWith(root + sep)) {
      throw new ApiError("Asset variation is outside managed storage.", { status: 400, code: "ASSET_STORAGE_INVALID" });
    }
    try {
      return serveVariationContent(request, filePath, variation.media_type, variation.content_hash);
    } catch {
      throw new ApiError("Asset file is no longer available.", { status: 404, code: "ASSET_FILE_MISSING" });
    }
  });

  router.post("/api/project/:id/assets/buckets", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<Parameters<typeof createAssetBucket>[1]>(request);
    try {
      return json(await createAssetBucket(entry.repo_path, body), 201);
    } catch (error) {
      return badRequest(error);
    }
  });

  router.put("/api/project/:id/assets/buckets/:bucketId/metadata", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<unknown>(request);
    const metadata = AssetMetadataSchema.safeParse(body);
    if (!metadata.success) return badRequest(metadata.error);
    try {
      return json(await updateAssetBucketMetadata(entry.repo_path, params["bucketId"]!, metadata.data));
    } catch (error) {
      return badRequest(error);
    }
  });

  router.put("/api/project/:id/assets/buckets/:bucketId/settings", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<unknown>(request);
    if (typeof body !== "object" || body === null) return badRequest(new Error("Folder settings must be an object."));
    const candidate = body as { prevent_agent_uploads?: unknown; color?: unknown };
    const includesUploadLock = "prevent_agent_uploads" in candidate;
    const includesColor = "color" in candidate;
    if (!includesUploadLock && !includesColor) return badRequest(new Error("Provide prevent_agent_uploads or color."));
    if (includesUploadLock && typeof candidate.prevent_agent_uploads !== "boolean") {
      return badRequest(new Error("prevent_agent_uploads must be a boolean."));
    }
    const color = includesColor ? AssetBucketColorSchema.safeParse(candidate.color) : null;
    if (color && !color.success) return badRequest(color.error);
    try {
      return json(await updateAssetBucketSettings(entry.repo_path, params["bucketId"]!, {
        ...(includesUploadLock ? { prevent_agent_uploads: candidate.prevent_agent_uploads as boolean } : {}),
        ...(color?.success ? { color: color.data } : {}),
      }));
    } catch (error) {
      return badRequest(error);
    }
  });

  router.put("/api/project/:id/assets/buckets/:bucketId/parent", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<{ parent_id?: unknown }>(request);
    if (body.parent_id !== null && typeof body.parent_id !== "string") {
      return badRequest(new Error("parent_id must be a folder id or null."));
    }
    try {
      return json(await moveAssetBucket(entry.repo_path, params["bucketId"]!, body.parent_id));
    } catch (error) {
      return badRequest(error);
    }
  });

  router.delete("/api/project/:id/assets/buckets/:bucketId", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    try {
      return json(await deleteAssetBucket(entry.repo_path, params["bucketId"]!));
    } catch (error) {
      return badRequest(error);
    }
  });

  router.post("/api/project/:id/assets/items", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<{
      bucket_id?: string;
      name?: string;
      metadata?: unknown;
      upload?: AssetUploadInput;
      request?: AssetRequestBody;
    }>(request);
    // An asset may start empty: a request (or a plain placeholder) needs no file.
    if (!body.bucket_id || !body.name) {
      throw new ApiError("bucket_id and name are required.", {
        status: 400,
        code: "ASSET_FIELDS_REQUIRED",
      });
    }
    const metadata = AssetMetadataSchema.safeParse(body.metadata ?? {});
    if (!metadata.success) return badRequest(metadata.error);
    const requestInput = body.request === undefined ? null : await validateRequestBody(entry.repo_path, body.request);
    try {
      const asset = await createManagedAsset(
        entry.repo_path,
        { bucket_id: body.bucket_id, name: body.name, metadata: metadata.data, ...(body.upload ? { upload: body.upload } : {}) },
        { kind: "user" },
      );
      const requestTodo = requestInput ? await raiseAssetRequest(entry, asset, requestInput) : null;
      return json({ ...asset, ...(requestTodo ? { request: requestTodo } : {}) }, 201);
    } catch (error) {
      return badRequest(error);
    }
  });

  router.post("/api/project/:id/assets/items/:assetId/request", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<AssetRequestBody>(request);
    const library = await readAssetLibrary(entry.repo_path);
    const asset = library.assets.find((item) => item.id === params["assetId"]!);
    if (!asset) throw new ApiError("Asset was not found.", { status: 404, code: "ASSET_NOT_FOUND" });
    const requestInput = await validateRequestBody(entry.repo_path, body);
    try {
      return json(await raiseAssetRequest(entry, asset, requestInput), 201);
    } catch (error) {
      return badRequest(error);
    }
  });

  router.post("/api/project/:id/assets/items/:assetId/request/resolve", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    const library = await readAssetLibrary(entry.repo_path);
    const asset = library.assets.find((item) => item.id === params["assetId"]!);
    if (!asset) throw new ApiError("Asset was not found.", { status: 404, code: "ASSET_NOT_FOUND" });
    const resolved = await resolveAssetRequest(entry.repo_path, asset.id);
    if (!resolved) throw new ApiError("Asset has no open request.", { status: 404, code: "ASSET_REQUEST_NOT_FOUND" });
    await appendUpdate(entry.repo_path, {
      kind: "brief",
      subject: "todo",
      action: "success",
      message: `Asset request "${asset.name}" resolved`,
      agent: "dashboard",
      source: "dashboard",
    });
    return json(resolved);
  });

  router.put("/api/project/:id/assets/items/:assetId/metadata", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<unknown>(request);
    const metadata = AssetMetadataSchema.safeParse(body);
    if (!metadata.success) return badRequest(metadata.error);
    try {
      return json(await updateManagedAssetMetadata(entry.repo_path, params["assetId"]!, metadata.data));
    } catch (error) {
      return badRequest(error);
    }
  });

  router.put("/api/project/:id/assets/items/:assetId/bucket", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<{ bucket_id?: unknown }>(request);
    if (typeof body.bucket_id !== "string" || !body.bucket_id) {
      return badRequest(new Error("bucket_id must be a folder id."));
    }
    try {
      return json(await moveManagedAsset(entry.repo_path, params["assetId"]!, body.bucket_id));
    } catch (error) {
      return badRequest(error);
    }
  });

  router.delete("/api/project/:id/assets/items/:assetId", async ({ params }) => {
    const entry = await requireProject(params["id"]!);
    try {
      await deleteManagedAsset(entry.repo_path, params["assetId"]!);
      return json({ deleted: params["assetId"] });
    } catch (error) {
      return badRequest(error);
    }
  });

  router.post("/api/project/:id/assets/items/:assetId/variations", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<AssetUploadInput>(request);
    const assetId = params["assetId"]!;
    // The store closes the open request on an operator upload; log that here.
    const openRequest = await findOpenAssetRequest(entry.repo_path, assetId);
    try {
      const variation = await addAssetVariation(entry.repo_path, assetId, body, { kind: "user" });
      if (openRequest) {
        await appendUpdate(entry.repo_path, {
          kind: "brief",
          subject: "todo",
          action: "success",
          message: `${openRequest.title} resolved by upload`,
          agent: "dashboard",
          source: "dashboard",
        });
      }
      return json(variation, 201);
    } catch (error) {
      return badRequest(error);
    }
  });

  router.put(
    "/api/project/:id/assets/items/:assetId/variations/:variationId",
    async ({ params, request }) => {
      const entry = await requireProject(params["id"]!);
      const body = await readJsonBody<{ used?: boolean; approval?: string }>(request);
      if (body.used !== undefined && typeof body.used !== "boolean") {
        throw new ApiError("used must be a boolean.", {
          status: 400,
          code: "ASSET_USED_REQUIRED",
        });
      }
      if (body.approval !== undefined && body.approval !== "approved" && body.approval !== "refused" && body.approval !== "pending") {
        throw new ApiError("approval must be approved, refused or pending.", {
          status: 400,
          code: "ASSET_APPROVAL_INVALID",
        });
      }
      if (body.used === undefined && body.approval === undefined) {
        throw new ApiError("Send used or approval.", {
          status: 400,
          code: "ASSET_USED_REQUIRED",
        });
      }
      try {
        return json(
          await updateAssetVariation(
            entry.repo_path,
            params["assetId"]!,
            params["variationId"]!,
            {
              ...(body.used !== undefined ? { used: body.used } : {}),
              ...(body.approval !== undefined ? { approval: body.approval as "approved" | "refused" | "pending" } : {}),
            },
          ),
        );
      } catch (error) {
        return badRequest(error);
      }
    },
  );

  router.delete(
    "/api/project/:id/assets/items/:assetId/variations/:variationId",
    async ({ params }) => {
      const entry = await requireProject(params["id"]!);
      try {
        await deleteAssetVariation(
          entry.repo_path,
          params["assetId"]!,
          params["variationId"]!,
        );
        return json({ deleted: params["variationId"] });
      } catch (error) {
        return badRequest(error);
      }
    },
  );
}

/**
 * Serves stored asset bytes with byte-range support and hash-based revalidation.
 * Video and audio elements stream and seek through `Range` requests (Safari will
 * not play media at all without them), and the ETag lets thumbnails, the side
 * panel and loops reuse the cached file instead of downloading it again.
 */
async function serveVariationContent(request: Request, filePath: string, mediaType: string, contentHash: string): Promise<Response> {
  const size = (await stat(filePath)).size;
  const etag = `"${contentHash}"`;
  const headers: Record<string, string> = {
    "Content-Type": mediaType,
    "Cache-Control": "private, no-cache",
    "Accept-Ranges": "bytes",
    ETag: etag,
  };
  if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("Range")?.trim() ?? "");
  if (range && (range[1] || range[2])) {
    let start: number;
    let end: number;
    if (range[1]) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    } else {
      start = Math.max(0, size - Number(range[2]));
      end = size - 1;
    }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }
    const body = Bun.file(filePath).slice(start, end + 1);
    return new Response(body, {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
    });
  }
  return new Response(await readFile(filePath), { headers: { ...headers, "Content-Length": String(size) } });
}
