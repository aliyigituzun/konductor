import { timingSafeEqual } from "node:crypto";
import type { Actor, AuthUser, Session } from "@konductor/schema";
import { userProjectPermissions } from "@konductor/schema";
import { authenticateAccessToken, getAuthUser } from "@konductor/store";
import { HOST_LOCAL_HEADER, bearerToken, readHostLocalKey } from "@konductor/mcp";
import { HostApiError } from "./errors.js";

/**
 * Who is calling a native host route.
 *
 * Same-machine callers (the dashboard API's proxy, the CLI on the host) present the
 * host-local key; the actor and owner they send in the body are trusted, because the
 * dashboard API already authenticated the person. A bearer-token caller (a member's
 * CLI on another machine) gets its identity from the token alone: body fields that
 * claim an owner or actor are ignored.
 */
export type Caller =
  | { kind: "local" }
  | { kind: "token"; token_id: string; user: AuthUser | null; actor: Actor };

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function hasHostLocalKey(req: Request): Promise<boolean> {
  const presented = req.headers.get(HOST_LOCAL_HEADER);
  if (!presented) return false;
  const key = await readHostLocalKey().catch(() => null);
  return Boolean(key && sameSecret(presented, key));
}

/** Routes only people may reach through the dashboard API (approvals, offboarding). */
export async function requireHostLocal(req: Request): Promise<void> {
  if (!(await hasHostLocalKey(req))) {
    throw new HostApiError("This route is only reachable through the dashboard.", { status: 403, code: "HOST_LOCAL_REQUIRED" });
  }
}

export async function callerOf(req: Request, projectId: string | null): Promise<Caller> {
  if (await hasHostLocalKey(req)) return { kind: "local" };
  const token = bearerToken(req);
  // No credential reached here only on an unguarded local host.
  if (!token || !projectId) return { kind: "local" };
  const identity = await authenticateAccessToken(token, projectId, undefined, { record_use: false });
  const user = identity.on_behalf_of_user_id ? await getAuthUser(identity.on_behalf_of_user_id) : null;
  return {
    kind: "token",
    token_id: identity.token_id,
    user,
    actor: {
      kind: identity.kind === "external" ? "human" : "agent",
      user_id: identity.kind === "external" ? user?.id ?? null : null,
      token_id: identity.token_id,
      on_behalf_of_user_id: identity.kind === "external" ? null : identity.on_behalf_of_user_id,
      label: user ? user.display_name || user.email : identity.label,
    },
  };
}

/** R4 for a token caller: the requester, an admin, or `agents.remote.steer` on the project. */
export function assertTokenSteers(caller: Caller, session: Session): void {
  if (caller.kind === "local") return;
  const user = caller.user;
  if (!user) return; // An unowned token is bounded by its grant alone.
  const allowed = user.role === "admin"
    || (session.owner_user_id !== null && session.owner_user_id === user.id)
    || userProjectPermissions(user, session.project_id).has("agents.remote.steer");
  if (!allowed) {
    throw new HostApiError("Only the member who started this session, an administrator, or someone allowed to steer agents on this project can do that.", {
      status: 403,
      code: "SESSION_STEER_DENIED",
    });
  }
}
