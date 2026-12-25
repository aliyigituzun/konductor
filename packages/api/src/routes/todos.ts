import { appendUpdate, createTodo, diffStatusSnapshots, readAssetLibrary, readStatus, readTodo, updateTodo, writeStatus } from "@konductor/store";
import { TODO_STATUSES, type StatusSnapshot, type TodoStatus } from "@konductor/schema";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { requireProject } from "./projects.js";
import { createFeatureItem } from "./features.js";

type CreateTodoBody = {
  title?: string;
  description?: string;
  status?: TodoStatus;
  related_feature_item_ids?: string[];
  related_phase_ids?: string[];
  related_asset_ids?: string[];
  creates_feature?: boolean;
  category_id?: string;
  phase_ids?: string[];
  imminent?: boolean;
  requires_manual_check?: boolean;
  check_notes?: string;
};

function assertStatus(status: unknown): TodoStatus {
  if (status === undefined) return "todo";
  if ((TODO_STATUSES as readonly string[]).includes(String(status))) return status as TodoStatus;
  throw new ApiError("To-do status is invalid.", { status: 400, code: "INVALID_TODO_STATUS" });
}

function requireStatus(snapshot: StatusSnapshot | null): StatusSnapshot {
  if (!snapshot) throw new ApiError("Project has no status snapshot yet.", { status: 400, code: "STATUS_MISSING" });
  return snapshot;
}

function validateFeatureIds(status: StatusSnapshot, ids: unknown): string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new ApiError("Related features must be a list of feature IDs.", { status: 400, code: "INVALID_FEATURE_IDS" });
  }
  const known = new Set((status.features ?? []).flatMap((category) => category.items.map((item) => item.id)));
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length) throw new ApiError(`Unknown feature: ${missing.join(", ")}.`, { status: 400, code: "FEATURE_NOT_FOUND" });
  return unique;
}

export function validatePhaseIds(status: Pick<StatusSnapshot, "feature_phases">, ids: unknown): string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new ApiError("Related phases must be a list of phase IDs.", { status: 400, code: "INVALID_PHASE_IDS" });
  }
  const known = new Set((status.feature_phases ?? []).map((phase) => phase.id));
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length) throw new ApiError(`Unknown phase: ${missing.join(", ")}.`, { status: 400, code: "PHASE_NOT_FOUND" });
  return unique;
}

async function validateAssetIds(repoPath: string, ids: unknown): Promise<string[]> {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new ApiError("Related assets must be a list of asset IDs.", { status: 400, code: "INVALID_ASSET_IDS" });
  }
  const known = new Set((await readAssetLibrary(repoPath)).assets.map((asset) => asset.id));
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length) throw new ApiError(`Unknown asset: ${missing.join(", ")}.`, { status: 400, code: "ASSET_NOT_FOUND" });
  return unique;
}

export function registerTodoRoutes(router: Router): void {
  router.post("/api/project/:id/todos", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<CreateTodoBody>(request);
    const title = body.title?.trim();
    if (!title) throw new ApiError("A to-do title is required.", { status: 400, code: "TITLE_REQUIRED" });

    let status = requireStatus(await readStatus(entry.repo_path));
    const relatedFeatureIds = validateFeatureIds(status, body.related_feature_item_ids);
    const relatedPhaseIds = validatePhaseIds(status, body.related_phase_ids);
    const relatedAssetIds = await validateAssetIds(entry.repo_path, body.related_asset_ids);
    // A to-do is independent work by default. Creating it must never silently
    // add a feature; the legacy explicit opt-in remains available to API clients.
    const createsFeature = body.creates_feature === true;
    let featureItemId: string | null = null;
    if (createsFeature) {
      const created = await createFeatureItem(entry.repo_path, {
        title,
        ...(body.description ? { description: body.description } : {}),
        ...(body.category_id ? { category_id: body.category_id } : {}),
        ...(body.phase_ids ? { phase_ids: body.phase_ids } : {}),
        // Features have no awaiting_check; the work is still open until it is checked.
        ...(body.status ? { status: body.status === "awaiting_check" ? "needs_revision" : body.status } : {}),
        create_todo: false,
      });
      featureItemId = created.feature_item_id;
      status = requireStatus(await readStatus(entry.repo_path));
    }

    const todo = await createTodo(entry.repo_path, {
      title,
      status: assertStatus(body.status),
      related_feature_item_ids: [...new Set([...relatedFeatureIds, ...(featureItemId ? [featureItemId] : [])])],
      related_phase_ids: relatedPhaseIds,
      related_asset_ids: relatedAssetIds,
      feature_item_id: featureItemId,
      creates_feature: createsFeature,
      imminent: body.imminent === true,
      requires_manual_check: body.requires_manual_check === true || body.status === "awaiting_check",
      ...(body.check_notes?.trim() ? { check_notes: body.check_notes.trim() } : {}),
      ...(body.description?.trim() ? { description: body.description.trim() } : {}),
    });
    const todoId = todo.id;
    if (todo.status !== "done" && relatedFeatureIds.length > 0) {
      const relatedFeatureIdSet = new Set(relatedFeatureIds);
      const nextStatus: StatusSnapshot = {
        ...status,
        features: (status.features ?? []).map((category) => ({
          ...category,
          items: category.items.map((item) => (
            relatedFeatureIdSet.has(item.id) ? { ...item, status: "needs_revision" } : item
          )),
        })),
      };
      await writeStatus(entry.repo_path, nextStatus);
      for (const update of diffStatusSnapshots(status, nextStatus)) {
        await appendUpdate(entry.repo_path, { ...update, agent: "dashboard", source: "dashboard" });
      }
    }
    await appendUpdate(entry.repo_path, {
      kind: "milestone",
      subject: "todo",
      action: "created",
      message: featureItemId ? `To-do added "${title}" → Feature added "${title}"` : `To-do added "${title}"`,
      agent: "dashboard",
      source: "dashboard",
      ...(featureItemId ? { feature_item_id: featureItemId } : {}),
    });
    return json({ todo_id: todoId, feature_item_id: featureItemId });
  });

  router.put("/api/project/:id/todos/:todoId", async ({ params, request }) => {
    const entry = await requireProject(params["id"]!);
    const body = await readJsonBody<Pick<CreateTodoBody, "title" | "description" | "status" | "related_feature_item_ids" | "related_phase_ids" | "related_asset_ids" | "creates_feature" | "imminent" | "requires_manual_check" | "check_notes"> & { feature_item_id?: string | null }>(request);
    const status = requireStatus(await readStatus(entry.repo_path));
    const todoId = params["todoId"]!;
    const existing = await readTodo(entry.repo_path, todoId);
    if (!existing) throw new ApiError("To-do not found.", { status: 404, code: "TODO_NOT_FOUND" });
    if (body.title !== undefined && (typeof body.title !== "string" || !body.title.trim())) {
      throw new ApiError("A to-do title is required.", { status: 400, code: "TITLE_REQUIRED" });
    }
    if (body.description !== undefined && typeof body.description !== "string") {
      throw new ApiError("To-do description must be text.", { status: 400, code: "INVALID_DESCRIPTION" });
    }
    if (body.check_notes !== undefined && typeof body.check_notes !== "string") {
      throw new ApiError("Check notes must be text.", { status: 400, code: "INVALID_CHECK_NOTES" });
    }
    const related = body.related_feature_item_ids === undefined ? undefined : validateFeatureIds(status, body.related_feature_item_ids);
    const relatedPhases = body.related_phase_ids === undefined ? undefined : validatePhaseIds(status, body.related_phase_ids);
    const relatedAssets = body.related_asset_ids === undefined ? undefined : await validateAssetIds(entry.repo_path, body.related_asset_ids);
    let featureItemId: string | null | undefined;
    if (body.feature_item_id !== undefined) {
      if (body.feature_item_id === null) featureItemId = null;
      else if (typeof body.feature_item_id === "string") {
        const [validated] = validateFeatureIds(status, [body.feature_item_id]);
        if (!validated) throw new ApiError("Feature ID is invalid.", { status: 400, code: "INVALID_FEATURE_ID" });
        featureItemId = validated;
      } else {
        throw new ApiError("Feature ID is invalid.", { status: 400, code: "INVALID_FEATURE_ID" });
      }
    }
    await updateTodo(entry.repo_path, todoId, {
      ...(body.title === undefined ? {} : { title: body.title.trim() }),
      ...(body.description === undefined ? {} : { description: body.description.trim() || undefined }),
      ...(body.status === undefined ? {} : { status: assertStatus(body.status) }),
      ...(related === undefined ? {} : { related_feature_item_ids: related }),
      ...(relatedPhases === undefined ? {} : { related_phase_ids: relatedPhases }),
      ...(relatedAssets === undefined ? {} : { related_asset_ids: relatedAssets }),
      ...(featureItemId === undefined ? {} : { feature_item_id: featureItemId }),
      ...(body.creates_feature === undefined ? {} : { creates_feature: body.creates_feature }),
      ...(body.imminent === undefined ? {} : { imminent: body.imminent === true }),
      ...(body.requires_manual_check === undefined ? {} : { requires_manual_check: body.requires_manual_check === true }),
      ...(body.status === "awaiting_check" ? { requires_manual_check: true } : {}),
      ...(body.check_notes === undefined ? {} : { check_notes: body.check_notes.trim() || undefined }),
    });
    const nextStatus = body.status === undefined ? existing.status : assertStatus(body.status);
    await appendUpdate(entry.repo_path, {
      kind: "brief",
      subject: "todo",
      action: nextStatus === existing.status ? "edited" : nextStatus === "done" ? "success" : nextStatus === "blocked" ? "failure" : "edited",
      message: nextStatus !== existing.status
        ? `To-do "${existing.title}" marked ${nextStatus}`
        : `To-do "${existing.title}" updated`,
      agent: "dashboard",
      source: "dashboard",
      ...(existing.feature_item_id ? { feature_item_id: existing.feature_item_id } : {}),
    });
    return json({ todo_id: params["todoId"] });
  });
}
