import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import {
  AGENT_UNVERSIONED_FIELDS,
  ChatBotSchema,
  ChatLinkSchema,
  ChatThreadSchema,
  PersistentAgentSchema,
  PersistentAgentVersionSchema,
  TaskRunSchema,
  TaskTemplateSchema,
  canonicalJson,
  type ChannelKind,
  type ChatBot,
  type ChatLink,
  type ChatThread,
  type PersistentAgent,
  type PersistentAgentInput,
  type PersistentAgentVersion,
  type TaskRun,
  type TaskRunStatus,
  type TaskTemplate,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { CHANNEL_SECRETS_DIR, GLOBAL_DATABASE } from "./paths.js";

/**
 * Host-database records for persistent agents (PERSISTENT_AGENTS_IMPLEMENTATION.md):
 * agents and their published versions, task runs and the template bodies they were
 * pinned to, the chat bots the instance owns, linked chat accounts, one-time link
 * tokens, the chat threads mapped to sessions, and each bot's update cursor.
 * Bot tokens are secrets and live in files under `secrets/channels`, never here.
 */

const now = () => new Date().toISOString();

// ---- agents -------------------------------------------------------------------------

function readAgent(db: Database, id: string): PersistentAgent | null {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM persistent_agents WHERE id = ?").get(id);
  return row ? PersistentAgentSchema.parse(JSON.parse(row.body)) : null;
}

function putAgent(db: Database, agent: PersistentAgent): void {
  db.query(`
    INSERT INTO persistent_agents (id, project_id, status, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, status = excluded.status, body = excluded.body
  `).run(agent.id, agent.project_id, agent.status, JSON.stringify(agent));
}

export class PersistentAgentExistsError extends Error {}

export async function createPersistentAgent(input: Omit<PersistentAgentInput, "created_at" | "updated_at">): Promise<PersistentAgent> {
  const stamp = now();
  const agent = PersistentAgentSchema.parse({ ...input, status: "draft", version: 1, published_version: null, created_at: stamp, updated_at: stamp });
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    if (readAgent(db, agent.id)) throw new PersistentAgentExistsError(`An agent named ${agent.id} already exists.`);
    putAgent(db, agent);
    return agent;
  }).immediate());
}

export async function getPersistentAgent(id: string): Promise<PersistentAgent | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => readAgent(db, id));
}

export async function listPersistentAgents(filter: { project_id?: string } = {}): Promise<PersistentAgent[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => {
    const rows = filter.project_id
      ? db.query<{ body: string }, [string]>("SELECT body FROM persistent_agents WHERE project_id = ? ORDER BY id").all(filter.project_id)
      : db.query<{ body: string }, []>("SELECT body FROM persistent_agents ORDER BY id").all();
    return rows.map((row) => PersistentAgentSchema.parse(JSON.parse(row.body)));
  });
}

/** Shallow patch; identity and bookkeeping fields are refused. */
export async function updatePersistentAgent(id: string, patch: Partial<PersistentAgent>): Promise<PersistentAgent | null> {
  for (const key of ["id", "project_id", "created_at"] as const) {
    if (key in patch) throw new Error(`Agent field ${key} cannot be changed.`);
  }
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = readAgent(db, id);
    if (!current) return null;
    const next = PersistentAgentSchema.parse({ ...current, ...patch, updated_at: now() });
    putAgent(db, next);
    return next;
  }).immediate());
}

export async function deletePersistentAgent(id: string): Promise<boolean> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    db.query("DELETE FROM persistent_agent_versions WHERE agent_id = ?").run(id);
    return db.query("DELETE FROM persistent_agents WHERE id = ?").run(id).changes > 0;
  }).immediate());
}

/** The versioned part of an agent, for comparing a draft with what is published. */
export function agentVersionBody(agent: PersistentAgent): Record<string, unknown> {
  const body: Record<string, unknown> = { ...agent };
  for (const key of AGENT_UNVERSIONED_FIELDS) delete body[key];
  return body;
}

/**
 * Snapshot the current definition as the next published version and switch the
 * agent to `published`. Every version is kept so a bad change rolls back.
 */
export async function publishPersistentAgent(id: string, byUserId: string | null): Promise<PersistentAgent> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = readAgent(db, id);
    if (!current) throw new Error(`Agent ${id} not found.`);
    const latest = db.query<{ version: number }, [string]>("SELECT MAX(version) AS version FROM persistent_agent_versions WHERE agent_id = ?").get(id)?.version ?? 0;
    const version = latest + 1;
    const published = PersistentAgentSchema.parse({ ...current, version, published_version: version, status: "published", suspended_reason: null, updated_at: now() });
    const record = PersistentAgentVersionSchema.parse({ agent_id: id, version, published_at: now(), published_by_user_id: byUserId, agent: published });
    db.query("INSERT INTO persistent_agent_versions (agent_id, version, body) VALUES (?, ?, ?)").run(id, version, JSON.stringify(record));
    putAgent(db, published);
    return published;
  }).immediate());
}

export async function listPersistentAgentVersions(id: string): Promise<PersistentAgentVersion[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>(
    "SELECT body FROM persistent_agent_versions WHERE agent_id = ? ORDER BY version DESC",
  ).all(id).map((row) => PersistentAgentVersionSchema.parse(JSON.parse(row.body))));
}

/** Restore a published version's definition as a new published version. */
export async function rollbackPersistentAgent(id: string, version: number, byUserId: string | null): Promise<PersistentAgent> {
  const snapshot = withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string, number]>(
    "SELECT body FROM persistent_agent_versions WHERE agent_id = ? AND version = ?",
  ).get(id, version));
  if (!snapshot) throw new Error(`Agent ${id} has no version ${version}.`);
  const { agent } = PersistentAgentVersionSchema.parse(JSON.parse(snapshot.body));
  const body = agentVersionBody(agent);
  delete body["id"];
  delete body["project_id"];
  delete body["created_at"];
  await updatePersistentAgent(id, body as Partial<PersistentAgent>);
  return publishPersistentAgent(id, byUserId);
}

// ---- task template versions -----------------------------------------------------------

export function taskTemplateHash(template: TaskTemplate): string {
  return createHash("sha256").update(canonicalJson(template)).digest("hex");
}

/** Remember the exact body a run was pinned to. Idempotent per hash. */
export async function recordTaskTemplateVersion(projectId: string, template: TaskTemplate): Promise<string> {
  const hash = taskTemplateHash(template);
  withDatabase(GLOBAL_DATABASE, (db) => db.query(`
    INSERT INTO task_template_versions (project_id, template_id, hash, version, seen_at, body) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, template_id, hash) DO NOTHING
  `).run(projectId, template.id, hash, template.version, Date.now(), JSON.stringify(template)));
  return hash;
}

export async function getTaskTemplateVersion(projectId: string, templateId: string, hash: string): Promise<TaskTemplate | null> {
  const row = withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string, string, string]>(
    "SELECT body FROM task_template_versions WHERE project_id = ? AND template_id = ? AND hash = ?",
  ).get(projectId, templateId, hash));
  return row ? TaskTemplateSchema.parse(JSON.parse(row.body)) : null;
}

// ---- task runs ------------------------------------------------------------------------

function readRun(db: Database, id: string): TaskRun | null {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM task_runs WHERE id = ?").get(id);
  return row ? TaskRunSchema.parse(JSON.parse(row.body)) : null;
}

function putRun(db: Database, run: TaskRun): void {
  db.query(`
    INSERT INTO task_runs (id, project_id, template_id, agent_id, session_id, status, created_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, status = excluded.status, body = excluded.body
  `).run(run.id, run.project_id, run.template_id, run.agent_id, run.session_id, run.status, Date.parse(run.created_at), JSON.stringify(run));
}

export async function createTaskRun(input: Omit<typeof TaskRunSchema._input, "id" | "created_at"> & { id?: string }): Promise<TaskRun> {
  const run = TaskRunSchema.parse({ ...input, id: input.id ?? `trn_${randomUUID().replace(/-/g, "").slice(0, 20)}`, created_at: now() });
  withDatabase(GLOBAL_DATABASE, (db) => putRun(db, run));
  return run;
}

export async function getTaskRun(id: string): Promise<TaskRun | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => readRun(db, id));
}

export async function getTaskRunBySession(sessionId: string): Promise<TaskRun | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => {
    const row = db.query<{ body: string }, [string]>("SELECT body FROM task_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1").get(sessionId);
    return row ? TaskRunSchema.parse(JSON.parse(row.body)) : null;
  });
}

export async function updateTaskRun(id: string, patch: Partial<Omit<TaskRun, "id" | "project_id" | "created_at">>): Promise<TaskRun | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = readRun(db, id);
    if (!current) return null;
    const next = TaskRunSchema.parse({ ...current, ...patch });
    putRun(db, next);
    return next;
  }).immediate());
}

export async function listTaskRuns(filter: { project_id?: string; agent_id?: string; template_id?: string; status?: TaskRunStatus[]; since?: string; limit?: number } = {}): Promise<TaskRun[]> {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.project_id) { clauses.push("project_id = ?"); params.push(filter.project_id); }
  if (filter.agent_id) { clauses.push("agent_id = ?"); params.push(filter.agent_id); }
  if (filter.template_id) { clauses.push("template_id = ?"); params.push(filter.template_id); }
  if (filter.status?.length) { clauses.push(`status IN (${filter.status.map(() => "?").join(", ")})`); params.push(...filter.status); }
  if (filter.since) { clauses.push("created_at >= ?"); params.push(Date.parse(filter.since)); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(Math.min(filter.limit ?? 200, 1000));
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, (string | number)[]>(
    `SELECT body FROM task_runs ${where} ORDER BY created_at DESC LIMIT ?`,
  ).all(...params).map((row) => TaskRunSchema.parse(JSON.parse(row.body))));
}

// ---- chat bots ------------------------------------------------------------------------

export async function saveChatBot(input: Omit<typeof ChatBotSchema._input, "created_at" | "updated_at"> & { created_at?: string }): Promise<ChatBot> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const existing = db.query<{ body: string }, [string]>("SELECT body FROM chat_bots WHERE id = ?").get(input.id);
    const created = existing ? ChatBotSchema.parse(JSON.parse(existing.body)).created_at : input.created_at ?? now();
    const bot = ChatBotSchema.parse({ ...input, created_at: created, updated_at: now() });
    db.query("INSERT INTO chat_bots (id, kind, body) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body")
      .run(bot.id, bot.kind, JSON.stringify(bot));
    return bot;
  }).immediate());
}

export async function getChatBot(id: string): Promise<ChatBot | null> {
  const row = withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>("SELECT body FROM chat_bots WHERE id = ?").get(id));
  return row ? ChatBotSchema.parse(JSON.parse(row.body)) : null;
}

export async function listChatBots(kind?: ChannelKind): Promise<ChatBot[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => (kind
    ? db.query<{ body: string }, [string]>("SELECT body FROM chat_bots WHERE kind = ? ORDER BY id").all(kind)
    : db.query<{ body: string }, []>("SELECT body FROM chat_bots ORDER BY id").all()
  ).map((row) => ChatBotSchema.parse(JSON.parse(row.body))));
}

export async function patchChatBot(id: string, patch: Partial<Omit<ChatBot, "id" | "kind" | "created_at">>): Promise<ChatBot | null> {
  const current = await getChatBot(id);
  return current ? saveChatBot({ ...current, ...patch }) : null;
}

export async function deleteChatBot(id: string): Promise<void> {
  withDatabase(GLOBAL_DATABASE, (db) => {
    db.query("DELETE FROM chat_bots WHERE id = ?").run(id);
    db.query("DELETE FROM chat_cursors WHERE bot_id = ?").run(id);
  });
  await removeChannelSecret(id);
}

// ---- bot secrets (files, 0600) ---------------------------------------------------------

function secretFile(botId: string, name: string): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(botId) || !/^[a-z_]+$/.test(name)) throw new Error("Invalid channel secret reference.");
  return join(CHANNEL_SECRETS_DIR, botId, name);
}

/** `name` is `token` (Telegram bot token, Slack bot token), `app_token` (Slack) or `webhook_secret`. */
export async function writeChannelSecret(botId: string, name: string, value: string): Promise<void> {
  const directory = join(CHANNEL_SECRETS_DIR, botId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = secretFile(botId, name);
  await writeFile(path, `${value.trim()}\n`, { encoding: "utf-8", mode: 0o600 });
  await chmod(path, 0o600);
}

export async function readChannelSecret(botId: string, name: string): Promise<string | null> {
  try { return (await readFile(secretFile(botId, name), "utf-8")).trim() || null; } catch { return null; }
}

export async function removeChannelSecret(botId: string): Promise<void> {
  for (const name of ["token", "app_token", "webhook_secret"]) {
    try { await unlink(secretFile(botId, name)); } catch { /* absent */ }
  }
}

// ---- cursors ---------------------------------------------------------------------------

export async function readChatCursor(botId: string): Promise<string | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ cursor: string }, [string]>("SELECT cursor FROM chat_cursors WHERE bot_id = ?").get(botId)?.cursor ?? null);
}

export async function writeChatCursor(botId: string, cursor: string): Promise<void> {
  withDatabase(GLOBAL_DATABASE, (db) => db.query(
    "INSERT INTO chat_cursors (bot_id, cursor) VALUES (?, ?) ON CONFLICT(bot_id) DO UPDATE SET cursor = excluded.cursor",
  ).run(botId, cursor));
}

// ---- account links -------------------------------------------------------------------

const LINK_TOKEN_TTL_MS = 15 * 60 * 1000;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * A one-time token for `/start <token>`. Telegram deep-link payloads allow
 * `A-Za-z0-9_-` up to 64 characters.
 */
export async function createChatLinkToken(userId: string | null, label: string): Promise<{ token: string; expires_at: string }> {
  const token = `lnk_${randomBytes(18).toString("base64url")}`;
  const expires = Date.now() + LINK_TOKEN_TTL_MS;
  withDatabase(GLOBAL_DATABASE, (db) => {
    db.query("DELETE FROM chat_link_tokens WHERE expires_at < ?").run(Date.now());
    db.query("INSERT INTO chat_link_tokens (token_hash, user_id, label, expires_at) VALUES (?, ?, ?, ?)").run(hashToken(token), userId, label, expires);
  });
  return { token, expires_at: new Date(expires).toISOString() };
}

/** Spend a link token: the chat account now acts as that member. Null if invalid or expired. */
export async function redeemChatLinkToken(token: string, account: { channel: ChannelKind; external_user_id: string; external_username: string | null }): Promise<ChatLink | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const row = db.query<{ user_id: string | null; label: string; expires_at: number }, [string]>(
      "SELECT user_id, label, expires_at FROM chat_link_tokens WHERE token_hash = ?",
    ).get(hashToken(token));
    db.query("DELETE FROM chat_link_tokens WHERE token_hash = ?").run(hashToken(token));
    if (!row || row.expires_at < Date.now()) return null;
    const link = ChatLinkSchema.parse({ ...account, user_id: row.user_id, label: row.label, linked_at: now() });
    db.query(`
      INSERT INTO chat_links (channel, external_user_id, user_id, body) VALUES (?, ?, ?, ?)
      ON CONFLICT(channel, external_user_id) DO UPDATE SET user_id = excluded.user_id, body = excluded.body
    `).run(link.channel, link.external_user_id, link.user_id, JSON.stringify(link));
    return link;
  }).immediate());
}

export async function getChatLink(channel: ChannelKind, externalUserId: string): Promise<ChatLink | null> {
  const row = withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string, string]>(
    "SELECT body FROM chat_links WHERE channel = ? AND external_user_id = ?",
  ).get(channel, externalUserId));
  return row ? ChatLinkSchema.parse(JSON.parse(row.body)) : null;
}

export async function listChatLinks(filter: { user_id?: string | null } = {}): Promise<ChatLink[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, []>("SELECT body FROM chat_links ORDER BY channel, external_user_id").all()
    .map((row) => ChatLinkSchema.parse(JSON.parse(row.body)))
    .filter((link) => filter.user_id === undefined || link.user_id === filter.user_id));
}

export async function removeChatLink(channel: ChannelKind, externalUserId: string): Promise<boolean> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query("DELETE FROM chat_links WHERE channel = ? AND external_user_id = ?").run(channel, externalUserId).changes > 0);
}

/** Offboarding: a removed member's chat accounts stop acting for them. */
export async function removeChatLinksForUser(userId: string): Promise<number> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query("DELETE FROM chat_links WHERE user_id = ?").run(userId).changes);
}

// ---- chat threads ------------------------------------------------------------------------

/** One key per chat place: bot, chat, and thread (or the whole chat). */
export function chatPlace(botId: string, chatId: string, threadId: string | null): string {
  return `${botId}|${chatId}|${threadId ?? "-"}`;
}

function putThread(db: Database, thread: ChatThread): void {
  db.query(`
    INSERT INTO chat_threads (id, place, session_id, task_run_id, body) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, task_run_id = excluded.task_run_id, body = excluded.body
  `).run(thread.id, chatPlace(thread.bot_id, thread.chat_id, thread.thread_id), thread.session_id, thread.task_run_id, JSON.stringify(thread));
}

export async function saveChatThread(input: Omit<typeof ChatThreadSchema._input, "id" | "created_at" | "updated_at"> & { id?: string }): Promise<ChatThread> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const place = chatPlace(input.bot_id, input.chat_id, input.thread_id ?? null);
    const existing = db.query<{ body: string }, [string]>("SELECT body FROM chat_threads WHERE place = ?").get(place);
    const previous = existing ? ChatThreadSchema.parse(JSON.parse(existing.body)) : null;
    const thread = ChatThreadSchema.parse({
      ...previous,
      ...input,
      id: previous?.id ?? input.id ?? `cth_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
      created_at: previous?.created_at ?? now(),
      updated_at: now(),
    });
    putThread(db, thread);
    return thread;
  }).immediate());
}

export async function findChatThread(botId: string, chatId: string, threadId: string | null): Promise<ChatThread | null> {
  const row = withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>("SELECT body FROM chat_threads WHERE place = ?")
    .get(chatPlace(botId, chatId, threadId)));
  return row ? ChatThreadSchema.parse(JSON.parse(row.body)) : null;
}

export async function listChatThreadsForSession(sessionId: string): Promise<ChatThread[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>("SELECT body FROM chat_threads WHERE session_id = ?")
    .all(sessionId).map((row) => ChatThreadSchema.parse(JSON.parse(row.body))));
}

export async function listChatThreadsForTaskRun(taskRunId: string): Promise<ChatThread[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, [string]>("SELECT body FROM chat_threads WHERE task_run_id = ?")
    .all(taskRunId).map((row) => ChatThreadSchema.parse(JSON.parse(row.body))));
}

export async function listChatThreads(filter: { agent_id?: string } = {}): Promise<ChatThread[]> {
  return withDatabase(GLOBAL_DATABASE, (db) => db.query<{ body: string }, []>("SELECT body FROM chat_threads").all()
    .map((row) => ChatThreadSchema.parse(JSON.parse(row.body)))
    .filter((thread) => !filter.agent_id || thread.agent_id === filter.agent_id));
}
