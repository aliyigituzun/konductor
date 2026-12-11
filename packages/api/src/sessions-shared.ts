import type {
  AuthPrincipal,
  EnvironmentRecord,
  MemoryEntry,
  MemoryKind,
  MemoryStatus,
  RunSummary,
  Session,
  SessionEvent,
  SessionEventPayload,
  SessionEventType,
  SessionStatus,
  SessionVisibility,
  TransportCapabilities,
  TransportKind,
} from "@konductor/schema";
import { MemoryKindSchema, MemoryStatusSchema, SessionStatusSchema, userProjectPermissions, type Actor } from "@konductor/schema";
import {
  getEnvironment,
  getSession,
  listEvents,
  listEventsWithAncestry,
  listMemory,
  listRunsForSession,
  listSessions,
  readBlob,
  readRunLog,
  searchMemory,
} from "@konductor/store";
import {
  ACP_CAPABILITIES,
  CLAUDE_AGENT_SDK_CAPABILITIES,
  CODEX_APP_SERVER_CAPABILITIES,
  MANAGED_AGENTS_CAPABILITIES,
  TMUX_CAPABILITIES,
} from "@konductor/agents";
import { ApiError } from "./router.js";

/**
 * Session, event, and memory reads shared by the dashboard API (`/api/...`) and the
 * host's native routes, so both answer with the same shapes.
 */

export type PendingPermission = Extract<SessionEventPayload, { type: "permission.requested" }> & { seq: number };

export type SessionDetail = {
  session: Session;
  runs: RunSummary[];
  environment: EnvironmentRecord | null;
  capabilities: TransportCapabilities | null;
  pending_permissions: PendingPermission[];
};

const CAPABILITIES: Partial<Record<TransportKind, TransportCapabilities>> = {
  claude_agent_sdk: CLAUDE_AGENT_SDK_CAPABILITIES,
  codex_app_server: CODEX_APP_SERVER_CAPABILITIES,
  acp: ACP_CAPABILITIES,
  managed_agents: MANAGED_AGENTS_CAPABILITIES,
  tmux: TMUX_CAPABILITIES,
};

export function transportCapabilities(kind: TransportKind): TransportCapabilities | null {
  return CAPABILITIES[kind] ?? null;
}

/**
 * Whether a viewer may see a session. Without authentication everything is
 * visible; with it, a private session belongs to its owner and admins.
 */
/**
 * Steerers (R4): the requester, administrators, and members holding
 * `agents.remote.steer` on the project. Steering is message, interrupt, resume,
 * takeover, hand-back, permission answers, stop, archive, and sharing changes.
 */
export function canSteerSession(session: Session, principal: AuthPrincipal | null, authRequired: boolean): boolean {
  if (!authRequired) return true;
  if (!principal || principal.user.status === "disabled") return false;
  if (principal.user.role === "admin") return true;
  if (session.owner_user_id && session.owner_user_id === principal.user.id) return true;
  return userProjectPermissions(principal.user, session.project_id).has("agents.remote.steer");
}

/** Project-visible sessions are readable by the space; private ones only by steerers. */
export function canSeeSession(session: Session, principal: AuthPrincipal | null, authRequired: boolean): boolean {
  if (session.visibility === "project") return true;
  return canSteerSession(session, principal, authRequired);
}

/** R3 actor for a dashboard user; null when authentication is off. */
export function humanActor(principal: AuthPrincipal | null): Actor | null {
  if (!principal) return null;
  return {
    kind: "human",
    user_id: principal.user.id,
    token_id: null,
    on_behalf_of_user_id: null,
    label: principal.user.display_name || principal.user.email,
  };
}

/** Permission requests of the attached run that have not been answered. */
export async function pendingPermissions(session: Session): Promise<PendingPermission[]> {
  if (!session.active_run_id) return [];
  const events = await listEvents(session.id, { types: ["permission.requested", "permission.resolved", "run.ended"] });
  const open = new Map<string, PendingPermission>();
  for (const event of events) {
    const payload = event.payload;
    if (event.run_id !== session.active_run_id) continue;
    if (payload.type === "permission.requested") open.set(payload.request_id, { ...payload, seq: event.seq });
    if (payload.type === "permission.resolved") open.delete(payload.request_id);
    if (payload.type === "run.ended") open.clear();
  }
  return [...open.values()];
}

export async function sessionDetail(session: Session): Promise<SessionDetail> {
  const [runs, environment, pending] = await Promise.all([
    listRunsForSession(session.id),
    session.environment_id ? getEnvironment(session.environment_id) : Promise.resolve(null),
    pendingPermissions(session),
  ]);
  return { session, runs, environment, capabilities: transportCapabilities(session.transport), pending_permissions: pending };
}

/** Characters of each run log returned; the end of a log is the part worth reading. */
const RUN_LOG_TAIL = 200_000;

/**
 * Host logs of a session's runs, oldest first. Sessions migrated from pre-v2 runs
 * have no events, so this is the only history they carry.
 */
export async function sessionRunLogs(session: Session): Promise<Array<{ run_id: string; log: string }>> {
  const runs = await listRunsForSession(session.id);
  return Promise.all(runs.map(async (run) => ({ run_id: run.id, log: (await readRunLog(run.id)).slice(-RUN_LOG_TAIL) })));
}

export async function requireSessionRecord(id: string): Promise<Session> {
  const session = await getSession(id);
  if (!session) throw new ApiError(`Session ${id} not found.`, { status: 404, code: "SESSION_NOT_FOUND" });
  return session;
}

function csv(value: string | null): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

/** `?status=&visibility=&owner=` over a project's sessions. */
export async function querySessions(projectId: string, url: URL): Promise<Session[]> {
  const statuses = csv(url.searchParams.get("status")).filter((status): status is SessionStatus => SessionStatusSchema.safeParse(status).success);
  const visibility = url.searchParams.get("visibility");
  const owner = url.searchParams.get("owner");
  return listSessions(projectId, {
    ...(statuses.length ? { status: statuses } : {}),
    ...(visibility === "private" || visibility === "project" ? { visibility: visibility as SessionVisibility } : {}),
    ...(owner ? { owner: owner === "none" ? null : owner } : {}),
  });
}

/** `?after=&limit=&types=&ancestry=1`. */
export async function queryEvents(sessionId: string, url: URL): Promise<SessionEvent[]> {
  const after = Math.max(0, Number.parseInt(url.searchParams.get("after") ?? "0", 10) || 0);
  const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 5000) : undefined;
  const types = csv(url.searchParams.get("types")) as SessionEventType[];
  if (url.searchParams.get("ancestry") === "1") {
    // Inherited events keep their own session ids and seqs; `after` applies to this
    // session's own events only, so ancestry is a whole-log read.
    let events = await listEventsWithAncestry(sessionId);
    if (types.length) events = events.filter((event) => types.includes(event.payload.type));
    events = events.filter((event) => event.session_id !== sessionId || event.seq > after);
    return limit ? events.slice(0, limit) : events;
  }
  return listEvents(sessionId, { after, ...(limit ? { limit } : {}), ...(types.length ? { types } : {}) });
}

/** A truncated tool output, only for refs inside this session or its fork ancestry. */
export async function sessionBlob(session: Session, ref: string | null): Promise<string> {
  if (!ref) throw new ApiError("ref is required.", { status: 400, code: "REF_REQUIRED" });
  const owners = new Set<string>([session.id]);
  let parent = session.forked_from?.session_id ?? null;
  while (parent && !owners.has(parent)) {
    owners.add(parent);
    parent = (await getSession(parent))?.forked_from?.session_id ?? null;
  }
  const owner = ref.split("/")[0] ?? "";
  if (!owners.has(owner)) throw new ApiError("That blob does not belong to this session.", { status: 404, code: "BLOB_NOT_FOUND" });
  try {
    return await readBlob(ref);
  } catch {
    throw new ApiError("Blob not found.", { status: 404, code: "BLOB_NOT_FOUND" });
  }
}

/** `?q=&kinds=&tags=&status=` (status `all`, or one status; default active). */
export async function queryMemory(projectId: string, url: URL): Promise<MemoryEntry[]> {
  const q = url.searchParams.get("q")?.trim() ?? "";
  const kinds = csv(url.searchParams.get("kinds")).filter((kind): kind is MemoryKind => MemoryKindSchema.safeParse(kind).success);
  const tags = csv(url.searchParams.get("tags"));
  const statusParam = url.searchParams.get("status") ?? "active";
  const status = statusParam === "all" ? null : MemoryStatusSchema.safeParse(statusParam).success ? statusParam as MemoryStatus : "active";
  if (q) {
    const found = await searchMemory(projectId, { query: q, kinds, tags, include_inactive: status !== "active", limit: 100 });
    return status ? found.filter((entry) => entry.status === status) : found;
  }
  const entries = await listMemory(projectId, status ? { status } : {});
  return entries
    .filter((entry) => kinds.length === 0 || kinds.includes(entry.kind))
    .filter((entry) => tags.every((tag) => entry.tags.includes(tag)))
    // Pinned first, then most recently updated.
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at));
}

/** PATCH semantics for a memory entry: a partial MemoryWrite plus `pinned`. */
export async function patchMemoryEntry(
  projectId: string,
  id: string,
  body: Record<string, unknown>,
  author: string | null,
): Promise<MemoryEntry> {
  const { getMemory, pinMemory, writeMemory } = await import("@konductor/store");
  const existing = await getMemory(projectId, id);
  if (!existing) throw new ApiError(`Memory entry ${id} not found.`, { status: 404, code: "MEMORY_NOT_FOUND" });
  const { pinned, id: _id, ...fields } = body;
  let entry = existing;
  if (Object.keys(fields).length > 0) {
    try {
      entry = await writeMemory(projectId, {
        id,
        kind: existing.kind,
        title: existing.title,
        body: existing.body,
        tags: existing.tags,
        confidence: existing.confidence,
        supersedes: [],
        ...(fields as Record<string, never>),
      }, { author });
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "MEMORY_INVALID" });
    }
  }
  if (pinned !== undefined) {
    if (typeof pinned !== "boolean") throw new ApiError("pinned must be a boolean.", { status: 400, code: "MEMORY_INVALID" });
    entry = (await pinMemory(projectId, id, pinned)) ?? entry;
  }
  return entry;
}

/** Create a memory entry from an operator. */
export async function createMemoryEntry(projectId: string, body: unknown, author: string | null, authorUserId: string | null = null): Promise<MemoryEntry> {
  const { writeMemory } = await import("@konductor/store");
  const { MemoryWriteSchema } = await import("@konductor/schema");
  const parsed = MemoryWriteSchema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new ApiError("Memory entry is invalid.", { status: 400, code: "MEMORY_INVALID", details: parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`) });
  }
  try {
    return await writeMemory(projectId, parsed.data, { author, author_user_id: authorUserId });
  } catch (error) {
    throw new ApiError(error instanceof Error ? error.message : String(error), { status: 400, code: "MEMORY_INVALID" });
  }
}

export type EnvironmentProviderInfo = {
  kind: EnvironmentRecord["kind"];
  available: boolean;
  reason?: string;
  capabilities: import("@konductor/schema").EnvironmentCapabilities;
};

/** Availability of every environment kind, with the public-URL requirement applied. */
export async function environmentProviders(
  registry: import("@konductor/environments").EnvironmentRegistry,
): Promise<EnvironmentProviderInfo[]> {
  const { readEnvironmentProviderSettings, readInstanceSettings, readSecret } = await import("@konductor/store");
  const settings = readEnvironmentProviderSettings();
  let publicUrl: string | null = null;
  try {
    publicUrl = readInstanceSettings().public_url;
  } catch {
    // No host database yet.
  }
  return Promise.all(registry.list().map(async (provider) => {
    let availability: { ok: boolean; reason?: string };
    try {
      availability = await provider.available(settings, (ref) => readSecret(ref));
    } catch (error) {
      availability = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (availability.ok && provider.capabilities.requires_public_mcp && !publicUrl) {
      availability = { ok: false, reason: "Needs the instance's public URL so the agent can reach Konductor's MCP endpoint." };
    }
    return {
      kind: provider.kind,
      available: availability.ok,
      ...(availability.reason ? { reason: availability.reason } : {}),
      capabilities: provider.capabilities,
    };
  }));
}
