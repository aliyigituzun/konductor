import { readFile, writeFile, copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoLocal } from "./paths.js";
import { StatusSnapshotSchema, type StatusSnapshot } from "@konductor/schema";
import { listTodos } from "./todos.js";
import { listFeatureIssueLinks } from "./github.js";

/**
 * To-dos are owned by the project database (see todos.ts). The snapshot file is
 * the interchange for everything else, so reads overlay the to-do table and the
 * feature → to-do links derived from it, and writes never persist `todos`.
 */
async function overlayTodos(cwd: string, snapshot: StatusSnapshot): Promise<StatusSnapshot> {
  const todos = await listTodos(cwd);
  // Issue links live in the project database for the same reason as to-dos.
  const issues = await listFeatureIssueLinks(cwd);
  const todoIdByFeature = new Map<string, string>();
  for (const todo of todos) {
    if (todo.feature_item_id && !todoIdByFeature.has(todo.feature_item_id)) todoIdByFeature.set(todo.feature_item_id, todo.id);
  }
  const features = snapshot.features?.map((category) => ({
    ...category,
    items: category.items.map(({ todo_id: _stale, github_issue: _staleIssue, ...item }) => {
      const todoId = todoIdByFeature.get(item.id);
      const issue = issues.get(item.id);
      return { ...item, ...(todoId ? { todo_id: todoId } : {}), ...(issue ? { github_issue: issue } : {}) };
    }),
  }));
  return { ...snapshot, ...(features ? { features } : {}), todos };
}

export async function readStatus(cwd: string): Promise<StatusSnapshot | null> {
  const paths = repoLocal(cwd);
  if (!existsSync(paths.currentStatus)) return null;
  const raw = await readFile(paths.currentStatus, "utf-8");
  return overlayTodos(cwd, StatusSnapshotSchema.parse(JSON.parse(raw)));
}

export async function writeStatus(
  cwd: string,
  snapshot: StatusSnapshot
): Promise<void> {
  // Callers may originate outside TypeScript's type boundary (for example, MCP
  // and HTTP request handlers), so validate the complete snapshot before backing
  // up or replacing the current status file.
  const { todos: _ownedByDatabase, ...parsedSnapshot } = StatusSnapshotSchema.parse(snapshot);
  // Issue links are owned by the project database too (github.ts).
  const validatedSnapshot = parsedSnapshot.features
    ? { ...parsedSnapshot, features: parsedSnapshot.features.map((category) => ({ ...category, items: category.items.map(({ github_issue: _owned, ...item }) => item) })) }
    : parsedSnapshot;
  const paths = repoLocal(cwd);
  // Import any legacy `todos` still in the file before this write drops them.
  await listTodos(cwd);
  await mkdir(paths.statusDir, { recursive: true });
  await mkdir(paths.backupsDir, { recursive: true });

  if (existsSync(paths.currentStatus)) {
    const ts = new Date().toISOString().replace(/:/g, "-").replace(/\./g, "-");
    const backupFile = join(paths.backupsDir, `current-${ts}.json`);
    await copyFile(paths.currentStatus, backupFile);
  }

  await writeFile(paths.currentStatus, JSON.stringify(validatedSnapshot, null, 2), "utf-8");
}

export async function readRawStatus(cwd: string): Promise<string | null> {
  const paths = repoLocal(cwd);
  if (!existsSync(paths.currentStatus)) return null;
  return readFile(paths.currentStatus, "utf-8");
}
