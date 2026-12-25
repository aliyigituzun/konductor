import { readFile } from "node:fs/promises";
import {
  AccessTokenAuthenticationError,
  type AccessTokenAuditActor,
} from "@konductor/store";
import type { CallIdentity, McpRunContext } from "./types.js";

export function optionalRunValue(value: string | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized || /^\$\{[^}]+\}$/.test(normalized)) return null;
  return normalized;
}

export function resolveMcpRunContext(env: NodeJS.ProcessEnv): McpRunContext {
  const source = optionalRunValue(env["KONDUCTOR_RUN_SOURCE"]);
  const featureItemId = optionalRunValue(env["KONDUCTOR_FEATURE_ITEM_ID"]);
  const featureItemIds = (optionalRunValue(env["KONDUCTOR_FEATURE_ITEM_IDS"]) ?? "")
    .split(",").map((id) => id.trim()).filter(Boolean);
  const todoId = optionalRunValue(env["KONDUCTOR_TODO_ID"]);
  const todoIds = (optionalRunValue(env["KONDUCTOR_TODO_IDS"]) ?? "")
    .split(",").map((id) => id.trim()).filter(Boolean);
  return {
    run_id: optionalRunValue(env["KONDUCTOR_RUN_ID"]),
    profile_id: optionalRunValue(env["KONDUCTOR_PROFILE_ID"]),
    feature_item_ids: [...new Set([...featureItemIds, ...(featureItemId ? [featureItemId] : [])])],
    feature_item_id: featureItemId,
    todo_ids: [...new Set([...todoIds, ...(todoId ? [todoId] : [])])],
    todo_id: todoId,
    source: source === "dashboard" ? "dashboard" : "cli",
  };
}

export const EMPTY_RUN_CONTEXT: McpRunContext = {
  run_id: null,
  profile_id: null,
  feature_item_ids: [],
  feature_item_id: null,
  todo_ids: [],
  todo_id: null,
  source: "cli",
};

export function bindMcpRunContext(
  requested: McpRunContext,
  identity: Pick<CallIdentity, "kind" | "agent_profile_id">,
): McpRunContext {
  if (identity.kind === "external") return { ...EMPTY_RUN_CONTEXT, feature_item_ids: [], todo_ids: [] };
  if (!requested.profile_id || requested.profile_id !== identity.agent_profile_id) {
    throw new Error("The managed MCP token does not match this run's agent profile.");
  }
  return { ...requested, profile_id: identity.agent_profile_id };
}

/**
 * The run context the host grants a bearer token. Nothing comes from the request:
 * an internal token keeps its own agent profile, an external token gets none.
 */
export function hostRunContext(identity: Pick<CallIdentity, "kind" | "agent_profile_id">): McpRunContext {
  return bindMcpRunContext(
    { ...EMPTY_RUN_CONTEXT, feature_item_ids: [], todo_ids: [], profile_id: identity.agent_profile_id },
    identity,
  );
}

export function identityCanUseAssets(
  identity: Pick<CallIdentity, "kind" | "agent_profile_id">,
  selectedProfileIds: string[],
): boolean {
  if (identity.kind === "external") return true;
  return Boolean(
    identity.agent_profile_id && selectedProfileIds.includes(identity.agent_profile_id),
  );
}

export function attemptedActorKind(rawToken: string): "internal" | "external" {
  return rawToken.startsWith("knd_int_") ? "internal" : "external";
}

export function authenticationFailure(error: unknown): {
  actor: AccessTokenAuditActor | null;
  reason: string;
  message: string;
} {
  if (error instanceof AccessTokenAuthenticationError) {
    return { actor: error.actor, reason: error.reason, message: error.message };
  }
  return {
    actor: null,
    reason: "authentication_failed",
    message: error instanceof Error ? error.message : "Access token authentication failed.",
  };
}

/** `KONDUCTOR_ACCESS_TOKEN`, else `--token-file`, else `KONDUCTOR_ACCESS_TOKEN_FILE`. */
export async function readAccessToken(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const fromEnvironment = optionalRunValue(env["KONDUCTOR_ACCESS_TOKEN"]);
  if (fromEnvironment) return fromEnvironment;
  const fileIndex = args.indexOf("--token-file");
  const file = optionalRunValue(
    fileIndex >= 0 ? args[fileIndex + 1] : env["KONDUCTOR_ACCESS_TOKEN_FILE"],
  );
  return file ? (await readFile(file, "utf-8")).trim() : null;
}

/** `--author <name>` or `KONDUCTOR_AUTHOR`: the name a tokenless local session writes as. */
export function readMcpAuthor(args: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const index = args.indexOf("--author");
  const value = index >= 0 ? args[index + 1] : env["KONDUCTOR_AUTHOR"];
  return optionalRunValue(value)?.trim().slice(0, 120) || null;
}

export function requireMcpAccessToken(token: string | null): string {
  if (token) return token;
  throw new Error(
    "Konductor MCP requires an access token. Konductor-managed agents receive one automatically; " +
    "external agents must set KONDUCTOR_ACCESS_TOKEN or use KONDUCTOR_ACCESS_TOKEN_FILE/--token-file.",
  );
}

/** `Authorization: Bearer <token>`, or null. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header?.match(/^Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}
