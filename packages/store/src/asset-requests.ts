import type { TodoItem } from "@konductor/schema";
import { createTodo, deleteTodo, listTodos, updateTodo } from "./todos.js";

/**
 * An asset request is a to-do (`kind: "asset_request"`) that points at a managed
 * asset. The asset library never stores request state: an asset is "requested"
 * exactly while an open request to-do names it. This module only depends on
 * todos.ts so assets.ts can import it without a cycle; callers pass the asset name.
 */

export type CreateAssetRequestInput = {
  asset_id: string;
  asset_name: string;
  note?: string;
  phase_ids?: string[];
};

export function isOpenAssetRequest(todo: TodoItem, assetId?: string): boolean {
  return todo.kind === "asset_request"
    && todo.status !== "done"
    && (assetId === undefined || todo.requested_asset_id === assetId);
}

/** Every asset-request to-do, open or done, in creation order. */
export async function listAssetRequests(cwd: string): Promise<TodoItem[]> {
  return (await listTodos(cwd)).filter((todo) => todo.kind === "asset_request");
}

/** Open asset-request to-dos, the ones the library and agents treat as pending. */
export async function listOpenAssetRequests(cwd: string): Promise<TodoItem[]> {
  return (await listTodos(cwd)).filter((todo) => isOpenAssetRequest(todo));
}

export async function findOpenAssetRequest(cwd: string, assetId: string): Promise<TodoItem | null> {
  return (await listTodos(cwd)).find((todo) => isOpenAssetRequest(todo, assetId)) ?? null;
}

/** Raises a request for an asset. At most one request per asset may be open. */
export async function createAssetRequest(cwd: string, input: CreateAssetRequestInput): Promise<TodoItem> {
  if (await findOpenAssetRequest(cwd, input.asset_id)) {
    throw new Error(`Asset "${input.asset_name}" already has an open request.`);
  }
  const note = input.note?.trim();
  return createTodo(cwd, {
    title: `Asset request: ${input.asset_name}`,
    status: "todo",
    kind: "asset_request",
    requested_asset_id: input.asset_id,
    related_feature_item_ids: [],
    related_phase_ids: [...new Set(input.phase_ids ?? [])],
    related_asset_ids: [input.asset_id],
    feature_item_id: null,
    creates_feature: false,
    imminent: false,
    ...(note ? { description: note } : {}),
  });
}

/** Closes the open request for an asset. Returns null when none was open. */
export async function resolveAssetRequest(cwd: string, assetId: string): Promise<TodoItem | null> {
  const open = await findOpenAssetRequest(cwd, assetId);
  if (!open) return null;
  return updateTodo(cwd, open.id, { status: "done" });
}

/** Removes every request to-do for an asset; used when the asset itself is deleted. */
export async function deleteAssetRequests(cwd: string, assetId: string): Promise<number> {
  const requests = (await listAssetRequests(cwd)).filter((todo) => todo.requested_asset_id === assetId);
  for (const todo of requests) await deleteTodo(cwd, todo.id);
  return requests.length;
}
