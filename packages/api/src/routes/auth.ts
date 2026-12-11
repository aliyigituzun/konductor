import {
  AUTH_SESSION_TTL_MS,
  AuthLoginError,
  authenticateAuthUser,
  createAuthSession,
  isAuthenticationRequired,
  listAuthSessionsForUser,
  recordTokenAuditEvent,
  resolveAuthSession,
  revokeAuthSession,
  revokeAuthSessionsForUser,
  updateAuthUserTodoPins,
  readAuthUserAvatar,
  removeAuthUserAvatar,
  removeProviderSecret,
  setAuthUserAvatar,
  setAuthUserGitHub,
  updateAuthUserProfile,
  userGitHubSecretScope,
  writeProviderSecret,
  readGitHubApp,
  readInstanceSettings,
  removeGitHubUserToken,
  writeGitHubUserToken,
} from "@konductor/store";
import { GitHubClient, authorizeUrl, exchangeOAuthCode, getViewer } from "@konductor/github";
import { randomBytes } from "node:crypto";
import { AVATAR_MAX_BYTES, type AuthPrincipal, type AuthStatus } from "@konductor/schema";
import { verifyGitHubToken } from "../github.js";
import { profileApiError, readProfilePatch } from "./user-profile-helpers.js";
import { ApiError, json, readJsonBody, type Router } from "../router.js";
import { clearedSessionCookie, sessionCookie } from "../auth/cookies.js";
import { clearLoginFailures, loginBlocked, recordLoginFailure, retryHint } from "../auth/rate-limit.js";

function requirePrincipal(principal: AuthPrincipal | null): AuthPrincipal {
  if (!principal) throw new ApiError("Sign in to continue.", { status: 401, code: "SESSION_REQUIRED" });
  return principal;
}

/** Reads an upload body with a hard cap, before the whole thing is buffered when possible. */
async function readImageBody(request: Request): Promise<Uint8Array> {
  const tooLarge = () => new ApiError("Profile pictures must be 2 MB or smaller.", { status: 413, code: "AVATAR_TOO_LARGE" });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > AVATAR_MAX_BYTES) throw tooLarge();
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > AVATAR_MAX_BYTES) throw tooLarge();
  return bytes;
}

function withCookie(response: Response, cookie: string): Response {
  response.headers.append("Set-Cookie", cookie);
  return response;
}

async function audit(action: string, outcome: "allowed" | "denied", label: string, metadata: Record<string, unknown> = {}) {
  await recordTokenAuditEvent({
    actor_token_id: null,
    actor_kind: "local_operator",
    actor_label: label,
    project_id: null,
    agent_profile_id: null,
    action,
    permission: null,
    outcome,
    target: null,
    metadata,
  });
}

/**
 * Sign-in, sign-out, and "who am I". `login` and `session` are public; `logout`
 * and the session list need a live session but no particular permission.
 */
/** Pending Connect GitHub authorizations: state → who started it. Ten minutes. */
const oauthStates = new Map<string, { user_id: string; expires: number }>();

function oauthRedirect(): string {
  const base = readInstanceSettings().public_url ?? "";
  return `${base.replace(/\/+$/, "")}/api/auth/me/github/callback`;
}

export function registerAuthRoutes(router: Router): void {
  router.get("/api/auth/session", async ({ principal }) => {
    const status: AuthStatus = { required: await isAuthenticationRequired(), principal };
    return json(status);
  });

  router.post("/api/auth/login", async ({ request }) => {
    const body = await readJsonBody<{ email?: unknown; password?: unknown }>(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || !password) {
      throw new ApiError("Email and password are required.", { status: 400, code: "AUTH_FIELDS_REQUIRED" });
    }
    const throttle = loginBlocked(email);
    if (throttle.blocked) {
      await audit("auth.login", "denied", email, { reason: "throttled" });
      throw new ApiError("Too many sign-in attempts. Try again later.", {
        status: 429,
        code: "AUTH_THROTTLED",
        hint: retryHint(throttle.retry_after_seconds),
      });
    }
    let user;
    try {
      user = await authenticateAuthUser(email, password);
    } catch (error) {
      if (!(error instanceof AuthLoginError)) throw error;
      recordLoginFailure(email);
      await audit("auth.login", "denied", email, { reason: error.reason });
      throw new ApiError(error.message, { status: 401, code: "AUTH_INVALID_CREDENTIALS" });
    }
    clearLoginFailures(email);
    const { cookie_value } = await createAuthSession(user, { user_agent: request.headers.get("user-agent") });
    await audit("auth.login", "allowed", user.email, { user_id: user.id });
    const status: AuthStatus = {
      required: await isAuthenticationRequired(),
      principal: await resolveAuthSession(cookie_value),
    };
    return withCookie(json(status), sessionCookie(request, cookie_value, AUTH_SESSION_TTL_MS / 1000));
  });

  router.post("/api/auth/logout", async ({ request, principal }) => {
    if (principal) {
      await revokeAuthSession(principal.session_id);
      await audit("auth.logout", "allowed", principal.user.email, { user_id: principal.user.id });
    }
    const status: AuthStatus = { required: await isAuthenticationRequired(), principal: null };
    return withCookie(json(status), clearedSessionCookie(request));
  });

  /** The signed-in user's own to-do pins, whichever scope their record lives in. */
  router.put("/api/auth/me/todo-pins", async ({ request, principal }) => {
    if (!principal) throw new ApiError("Sign in to continue.", { status: 401, code: "SESSION_REQUIRED" });
    const body = await readJsonBody<{ pinned_todo_phase_ids?: unknown }>(request);
    if (!Array.isArray(body.pinned_todo_phase_ids) || body.pinned_todo_phase_ids.some((id) => typeof id !== "string")) {
      throw new ApiError("Pinned to-do phases must be a list of phase IDs.", { status: 400, code: "TODO_PINS_INVALID" });
    }
    const state = await updateAuthUserTodoPins({
      scope_type: principal.user.scope_type,
      scope_id: principal.user.scope_id,
      user_id: principal.user.id,
      pinned_todo_phase_ids: body.pinned_todo_phase_ids,
    });
    const user = state.users.find((entry) => entry.id === principal.user.id) ?? principal.user;
    return json({ user });
  });

  router.get("/api/auth/sessions", async ({ principal }) => {
    if (!principal) throw new ApiError("Sign in to continue.", { status: 401, code: "SESSION_REQUIRED" });
    return json({ sessions: await listAuthSessionsForUser(principal.user.id), current: principal.session_id });
  });

  /** Sign this user out of every browser, including this one. */
  router.post("/api/auth/sessions/revoke-all", async ({ request, principal }) => {
    if (!principal) throw new ApiError("Sign in to continue.", { status: 401, code: "SESSION_REQUIRED" });
    const revoked = await revokeAuthSessionsForUser(principal.user.id);
    await audit("auth.logout_all", "allowed", principal.user.email, { user_id: principal.user.id, revoked });
    const status: AuthStatus = { required: await isAuthenticationRequired(), principal: null };
    return withCookie(json(status), clearedSessionCookie(request));
  });

  /** The signed-in user's names and profile details. */
  router.patch("/api/auth/me/profile", async ({ request, principal }) => {
    const me = requirePrincipal(principal);
    const patch = readProfilePatch(await readJsonBody<unknown>(request));
    try {
      return json({ user: await updateAuthUserProfile(me.user.id, patch) });
    } catch (error) {
      throw profileApiError(error);
    }
  });

  /** Upload a profile picture as the raw request body (PNG, JPEG, WebP, or GIF). */
  router.put("/api/auth/me/avatar", async ({ request, principal }) => {
    const me = requirePrincipal(principal);
    const bytes = await readImageBody(request);
    try {
      return json({ user: await setAuthUserAvatar(me.user.id, bytes) });
    } catch (error) {
      throw profileApiError(error);
    }
  });

  router.delete("/api/auth/me/avatar", async ({ principal }) => {
    const me = requirePrincipal(principal);
    try {
      return json({ user: await removeAuthUserAvatar(me.user.id) });
    } catch (error) {
      throw profileApiError(error);
    }
  });

  /**
   * Profile pictures are served by user id. With a session, only users of the same
   * Project Space are visible; with authentication off the dashboard is open anyway.
   */
  router.get("/api/auth/users/:userId/avatar", async ({ params, principal }) => {
    const found = await readAuthUserAvatar(params["userId"]!);
    const sameSpace = !principal || (found
      && found.user.scope_type === principal.user.scope_type
      && found.user.scope_id === principal.user.scope_id);
    if (!found || !sameSpace) throw new ApiError("No profile picture.", { status: 404, code: "AVATAR_NOT_FOUND" });
    return new Response(found.bytes, {
      headers: {
        "Content-Type": found.content_type,
        "Content-Length": String(found.bytes.byteLength),
        "Cache-Control": "private, max-age=300",
        ETag: `"${found.user.avatar!.sha256}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });

  /**
   * Link the signed-in user's own GitHub account with a personal access token.
   * Local instances only: once this instance has a GitHub App, members connect
   * through the App (OAuth, refreshable user tokens) and stored PATs are retired.
   */
  router.post("/api/auth/me/github", async ({ request, principal }) => {
    const me = requirePrincipal(principal);
    if (await readGitHubApp()) {
      throw new ApiError("This instance uses its GitHub App. Use Connect GitHub instead of a token.", { status: 409, code: "GITHUB_APP_REQUIRED" });
    }
    const body = await readJsonBody<{ token?: unknown }>(request);
    const { token, account } = await verifyGitHubToken(body.token);
    const scope = userGitHubSecretScope(me.user.id);
    try {
      await writeProviderSecret(scope, "github", token);
    } catch {
      throw new ApiError("GitHub was verified, but Konductor could not store its token.", {
        status: 500,
        code: "GITHUB_SECRET_STORE_FAILED",
      });
    }
    const user = await setAuthUserGitHub(me.user.id, { ...account, token_kind: "pat" });
    await audit("auth.github_connect", "allowed", me.user.email, { user_id: me.user.id, github_login: account.login });
    return json({ user }, 201);
  });

  /** How members link GitHub here: through the App (OAuth) or, on local instances, a token. */
  router.get("/api/auth/me/github/mode", async ({ principal }) => {
    requirePrincipal(principal);
    return json({ mode: (await readGitHubApp()) ? "app" : "token" });
  });

  /** Start Connect GitHub (App user authorization). Returns the URL to send the browser to. */
  router.post("/api/auth/me/github/connect", async ({ principal }) => {
    const me = requirePrincipal(principal);
    const app = await readGitHubApp();
    if (!app) throw new ApiError("This instance has no GitHub App yet. An administrator registers it with `konductor setup --server`.", { status: 409, code: "GITHUB_APP_MISSING" });
    const state = randomBytes(24).toString("base64url");
    oauthStates.set(state, { user_id: me.user.id, expires: Date.now() + 10 * 60_000 });
    return json({ url: authorizeUrl(app.client_id, oauthRedirect(), state) });
  });

  /** GitHub sends the browser back here with a one-time code. */
  router.get("/api/auth/me/github/callback", async ({ url, principal }) => {
    const me = requirePrincipal(principal);
    const state = url.searchParams.get("state") ?? "";
    const pending = oauthStates.get(state);
    oauthStates.delete(state);
    const back = (result: string) => new Response(null, { status: 302, headers: { Location: `/?github=${result}` } });
    if (!pending || pending.expires < Date.now() || pending.user_id !== me.user.id) return back("expired");
    const code = url.searchParams.get("code");
    const app = await readGitHubApp();
    if (!code || !app) return back("failed");
    try {
      const token = await exchangeOAuthCode(app, code, oauthRedirect());
      const viewer = await getViewer(new GitHubClient(token.access_token));
      await writeGitHubUserToken(me.user.id, token);
      await removeProviderSecret(userGitHubSecretScope(me.user.id), "github");
      await setAuthUserGitHub(me.user.id, {
        login: viewer.login, id: viewer.id, name: viewer.name, avatar_url: viewer.avatar_url, html_url: viewer.html_url,
        connected_at: new Date().toISOString(), token_kind: "app_user",
      });
      await audit("auth.github_connect", "allowed", me.user.email, { user_id: me.user.id, github_login: viewer.login, kind: "app_user" });
      return back("connected");
    } catch {
      return back("failed");
    }
  });

  router.delete("/api/auth/me/github", async ({ principal }) => {
    const me = requirePrincipal(principal);
    await removeProviderSecret(userGitHubSecretScope(me.user.id), "github");
    await removeGitHubUserToken(me.user.id);
    const user = await setAuthUserGitHub(me.user.id, null);
    await audit("auth.github_disconnect", "allowed", me.user.email, { user_id: me.user.id });
    return json({ user });
  });
}
