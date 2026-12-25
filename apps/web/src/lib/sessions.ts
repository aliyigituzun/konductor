import type {
  ConfigurationState,
  EnvironmentCapabilities,
  EnvironmentKind,
  EnvironmentProviderSettings,
  EnvironmentRecord,
  MemoryDigest,
  MemoryEntry,
  MemoryKind,
  MemoryStatus,
  MemoryWrite,
  RunSummary,
  Session,
  SessionEvent,
  SessionEventPayload,
  SessionStatus,
  SessionVisibility,
  TakeoverAttach,
  TakeoverStatus,
  TransportCapabilities,
  TransportKind,
} from "@konductor/schema";
import { HOST_SCOPE, SESSION_REQUIRED_EVENT, isApprovalRequired, type StartRunPayload } from "./registry.js";
import { ApiError, apiErrorFromResponse, apiFetch } from "./errors.js";

/**
 * Client for the v2 session, memory, and environment routes.
 *
 * Kept apart from registry.ts so the session surfaces can be read (and mocked)
 * on their own. Errors use the same ApiError shape as every other call.
 */

async function request<T>(input: string, init: RequestInit | undefined, fallback: string): Promise<T> {
  const res = await apiFetch(input, init);
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  // A 202 APPROVAL_REQUIRED is thrown too: the launch has not happened yet.
  if (!res.ok || isApprovalRequired(res.status, parsed)) {
    const error = apiErrorFromResponse(res.status, parsed, fallback);
    if (res.status === 401 && error.code === "SESSION_REQUIRED") window.dispatchEvent(new Event(SESSION_REQUIRED_EVENT));
    throw error;
  }
  return parsed as T;
}

function post<T>(path: string, body: unknown, fallback: string): Promise<T> {
  return request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  }, fallback);
}

function sessionPath(id: string, suffix = ""): string {
  return `/api/sessions/${encodeURIComponent(id)}${suffix}`;
}

/** True when the route is missing, i.e. the host predates sessions. */
export function isMissingRoute(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  // The dev server answers an unknown route with a 500 "No API route for …".
  if (error.message.startsWith("No API route")) return true;
  return (error.status === 404 || error.status === 405) && !error.code?.endsWith("_NOT_FOUND");
}

// ---- sessions ------------------------------------------------------------------

export interface SessionListFilter {
  status?: SessionStatus[];
  visibility?: SessionVisibility;
  owner?: string;
}

export async function listSessions(projectId: string, filter: SessionListFilter = {}): Promise<Session[]> {
  const params = new URLSearchParams();
  if (filter.status?.length) params.set("status", filter.status.join(","));
  if (filter.visibility) params.set("visibility", filter.visibility);
  if (filter.owner) params.set("owner", filter.owner);
  const query = params.toString();
  return request<Session[]>(
    `/api/projects/${encodeURIComponent(projectId)}/sessions${query ? `?${query}` : ""}`,
    undefined,
    "Failed to load sessions",
  );
}

export type CreateSessionPayload = StartRunPayload & {
  environment_kind?: EnvironmentKind;
  transport?: TransportKind;
  visibility?: SessionVisibility;
  title?: string;
};

export async function createSession(projectId: string, payload: CreateSessionPayload): Promise<Session> {
  return post<Session>(`/api/projects/${encodeURIComponent(projectId)}/sessions`, payload, "Failed to start the session");
}

export type PendingPermission = Extract<SessionEventPayload, { type: "permission.requested" }> & { seq: number };

export interface SessionDetail {
  session: Session;
  runs: RunSummary[];
  environment: EnvironmentRecord | null;
  capabilities: TransportCapabilities | null;
  pending_permissions: PendingPermission[];
}

export async function fetchSession(id: string): Promise<SessionDetail> {
  return request<SessionDetail>(sessionPath(id), undefined, "Failed to load the session");
}

export interface EventQuery {
  after?: number;
  limit?: number;
  types?: string[];
  /** Include the fork parent's events up to the fork point. */
  ancestry?: boolean;
}

export async function fetchSessionEvents(id: string, query: EventQuery = {}): Promise<SessionEvent[]> {
  const params = new URLSearchParams();
  if (query.after !== undefined) params.set("after", String(query.after));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.types?.length) params.set("types", query.types.join(","));
  if (query.ancestry) params.set("ancestry", "1");
  return request<SessionEvent[]>(sessionPath(id, `/events?${params.toString()}`), undefined, "Failed to load events");
}

/** WebSocket URL for the live event stream, relative to the page's origin. */
export function sessionStreamUrl(id: string, after: number): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${sessionPath(id, `/stream?after=${after}`)}`;
}

export type SessionStreamMessage = { events: SessionEvent[] } | { session: Session };

export async function sendSessionMessage(id: string, text: string): Promise<void> {
  await post(sessionPath(id, "/messages"), { text }, "Failed to send the message");
}

export async function interruptSession(id: string): Promise<void> {
  await post(sessionPath(id, "/interrupt"), {}, "Failed to interrupt");
}

export async function stopSession(id: string): Promise<void> {
  await post(sessionPath(id, "/stop"), {}, "Failed to stop");
}

export async function archiveSession(id: string): Promise<void> {
  await post(sessionPath(id, "/archive"), {}, "Failed to archive");
}

export async function answerPermission(
  id: string,
  requestId: string,
  decision: "allow" | "deny",
  optionId?: string,
): Promise<void> {
  await post(
    sessionPath(id, `/permissions/${encodeURIComponent(requestId)}`),
    { decision, ...(optionId ? { option_id: optionId } : {}) },
    "Failed to answer the request",
  );
}

export async function resumeSession(id: string, prompt?: string): Promise<Session> {
  return post<Session>(sessionPath(id, "/resume"), prompt ? { prompt } : {}, "Failed to resume");
}

export async function forkSession(
  id: string,
  input: { seq: number; title?: string; prompt?: string; start?: boolean },
): Promise<Session> {
  return post<Session>(sessionPath(id, "/fork"), input, "Failed to fork");
}

export interface TakeoverResult {
  run: RunSummary;
  attach: TakeoverAttach;
}

/** Whether a takeover can start, or the attach command of one already running. Starts nothing. */
export async function fetchTakeover(id: string): Promise<TakeoverStatus> {
  return request<TakeoverStatus>(sessionPath(id, "/takeover"), undefined, "Failed to read the takeover");
}

export async function takeOverSession(id: string): Promise<TakeoverResult> {
  return post<TakeoverResult>(sessionPath(id, "/takeover"), {}, "Failed to take over");
}

export async function handBackSession(id: string): Promise<Session> {
  return post<Session>(sessionPath(id, "/handback"), {}, "Failed to hand back");
}

export async function updateSession(id: string, patch: { title?: string; visibility?: SessionVisibility }): Promise<Session> {
  return request<Session>(sessionPath(id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }, "Failed to update the session");
}

export async function fetchSessionBlob(id: string, ref: string): Promise<string> {
  const res = await apiFetch(sessionPath(id, `/blobs?ref=${encodeURIComponent(ref)}`));
  if (!res.ok) throw apiErrorFromResponse(res.status, await res.json().catch(() => null), "Couldn't load the full output.");
  return res.text();
}

export interface SessionRunLog {
  run_id: string;
  log: string;
}

export async function fetchSessionLogs(id: string): Promise<SessionRunLog[]> {
  return request<SessionRunLog[]>(sessionPath(id, "/logs"), undefined, "Failed to load the run log");
}

// ---- memory --------------------------------------------------------------------

export interface MemoryQuery {
  q?: string;
  kinds?: MemoryKind[];
  tags?: string[];
  status?: MemoryStatus | "all";
}

function memoryPath(projectId: string, suffix = ""): string {
  return `/api/projects/${encodeURIComponent(projectId)}/memory${suffix}`;
}

export async function listMemory(projectId: string, query: MemoryQuery = {}): Promise<MemoryEntry[]> {
  const params = new URLSearchParams();
  if (query.q?.trim()) params.set("q", query.q.trim());
  if (query.kinds?.length) params.set("kinds", query.kinds.join(","));
  if (query.tags?.length) params.set("tags", query.tags.join(","));
  if (query.status) params.set("status", query.status);
  const qs = params.toString();
  return request<MemoryEntry[]>(memoryPath(projectId, qs ? `?${qs}` : ""), undefined, "Failed to load memory");
}

export async function createMemory(projectId: string, entry: MemoryWrite): Promise<MemoryEntry> {
  return post<MemoryEntry>(memoryPath(projectId), entry, "Failed to save the entry");
}

export async function updateMemory(
  projectId: string,
  entryId: string,
  patch: Partial<Omit<MemoryWrite, "id">> & { pinned?: boolean },
): Promise<MemoryEntry> {
  return request<MemoryEntry>(memoryPath(projectId, `/${encodeURIComponent(entryId)}`), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }, "Failed to update the entry");
}

export async function archiveMemory(projectId: string, entryId: string): Promise<MemoryEntry> {
  return post<MemoryEntry>(memoryPath(projectId, `/${encodeURIComponent(entryId)}/archive`), {}, "Failed to archive the entry");
}

export async function fetchMemoryDigest(projectId: string): Promise<MemoryDigest | null> {
  return request<MemoryDigest | null>(memoryPath(projectId, "/digest"), undefined, "Failed to load the digest");
}

export interface ConsolidationResult {
  digest: MemoryDigest | null;
  archived: number;
  merged: number;
  session_id: string | null;
}

export async function consolidateMemory(projectId: string): Promise<ConsolidationResult> {
  return post<ConsolidationResult>(memoryPath(projectId, "/consolidate"), {}, "Consolidation failed");
}

// ---- environments ----------------------------------------------------------------

export interface EnvironmentProviderInfo {
  kind: EnvironmentKind;
  available: boolean;
  reason?: string;
  capabilities: EnvironmentCapabilities;
}

export async function listEnvironments(projectId: string): Promise<EnvironmentRecord[]> {
  return request<EnvironmentRecord[]>(
    `/api/projects/${encodeURIComponent(projectId)}/environments`,
    undefined,
    "Failed to load environments",
  );
}

export async function environmentAction(id: string, action: "suspend" | "resume" | "destroy"): Promise<EnvironmentRecord | null> {
  return post<EnvironmentRecord | null>(`/api/environments/${encodeURIComponent(id)}/${action}`, {}, `Failed to ${action} the environment`);
}

export async function fetchEnvironmentProviders(): Promise<EnvironmentProviderInfo[]> {
  return request<EnvironmentProviderInfo[]>("/api/environments/providers", undefined, "Failed to load providers");
}

/** Credential values travel once to host secret storage; responses only carry refs. */
export interface EnvironmentCredentials {
  e2b?: string;
  daytona?: string;
  modal?: string;
  managed?: string;
  git_token?: string;
}

/** Save the host's environment provider settings and any newly entered credentials. */
export async function saveEnvironmentSettings(
  settings: EnvironmentProviderSettings,
  credentials: EnvironmentCredentials,
): Promise<ConfigurationState> {
  return request<ConfigurationState>(`/api/config/host/${encodeURIComponent(HOST_SCOPE.id)}/environments`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings, credentials }),
  }, "Failed to save environment settings");
}

/**
 * Fill the provider settings a host returns with the schema's defaults, so a host
 * that predates environments (or omits a provider block) still renders.
 */
export function withEnvironmentDefaults(value: Partial<EnvironmentProviderSettings> | null | undefined): EnvironmentProviderSettings {
  const v = value ?? {};
  return {
    default_kind: v.default_kind ?? "worktree",
    docker: { enabled: false, image: "ghcr.io/konductor/agent-runtime:latest", network: null, ...v.docker },
    e2b: { enabled: false, template: null, api_key_secret_ref: null, ...v.e2b },
    daytona: { enabled: false, api_url: null, image: null, api_key_secret_ref: null, ...v.daytona },
    modal: { enabled: false, app_name: "konductor-agents", image: null, token_secret_ref: null, ...v.modal },
    managed: { enabled: false, api_key_secret_ref: null, ...v.managed },
    fleet: { enabled: false, ruler_url: null, certs_dir: null, needs: [], expected_minutes: 60, allow_shared: true, ...v.fleet },
    git_token_secret_ref: v.git_token_secret_ref ?? null,
  };
}
