import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  AVATAR_MAX_BYTES,
  AuthUserProfileSchema,
  AuthUserSchema,
  UserGitHubAccountSchema,
  userHasAccountPermission,
  type AccountPermission,
  type AuthUser,
  type AuthUserProfile,
  type AvatarContentType,
  type ConfigurationScopeType,
  type UserGitHubAccount,
  type ErrorCode,
} from "@konductor/schema";
import { withDatabase } from "./database.js";
import { activeMediaStorage, mediaStorageFor } from "./media-storage.js";
import { GLOBAL_DATABASE } from "./paths.js";

/** Thrown for caller mistakes; `code` maps straight onto an API error code. */
export class UserProfileError extends Error {
  constructor(message: string, readonly code: ErrorCode, readonly status = 400) {
    super(message);
    this.name = "UserProfileError";
  }
}

type ScopeFilter = { scope_type: ConfigurationScopeType; scope_id: string };

function readUserRow(db: Database, userId: string, scope?: ScopeFilter): AuthUser | null {
  const row = scope
    ? db.query<{ body: string }, [string, string, string]>(
      "SELECT body FROM auth_users WHERE id = ? AND scope_type = ? AND scope_id = ?",
    ).get(userId, scope.scope_type, scope.scope_id)
    : db.query<{ body: string }, [string]>("SELECT body FROM auth_users WHERE id = ?").get(userId);
  return row ? AuthUserSchema.parse(JSON.parse(row.body)) : null;
}

function writeUserRow(db: Database, user: AuthUser): void {
  db.query("UPDATE auth_users SET body = ? WHERE id = ?").run(JSON.stringify(user), user.id);
}

/** Read-modify-write one user inside an immediate transaction. */
function mutateUser(userId: string, scope: ScopeFilter | undefined, change: (user: AuthUser, db: Database) => AuthUser): AuthUser {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const user = readUserRow(db, userId, scope);
    if (!user) throw new UserProfileError("User not found.", "AUTH_USER_NOT_FOUND", 404);
    const next = AuthUserSchema.parse({ ...change(user, db), updated_at: new Date().toISOString() });
    writeUserRow(db, next);
    return next;
  }).immediate());
}

export async function readAuthUser(userId: string): Promise<AuthUser | null> {
  return withDatabase(GLOBAL_DATABASE, (db) => readUserRow(db, userId));
}

const NAME_FIELDS: readonly string[] = ["full_name", "username"];

/** Account permissions needed for what actually changed; an unchanged field needs none. */
function changedAccountPermissions(before: AuthUser, after: AuthUser): AccountPermission[] {
  const needed = new Set<AccountPermission>();
  if (before.display_name !== after.display_name) needed.add("account.name.edit");
  for (const key of Object.keys(AuthUserProfileSchema.shape) as Array<keyof AuthUserProfile>) {
    if (before.profile[key] !== after.profile[key]) {
      needed.add(NAME_FIELDS.includes(key) ? "account.name.edit" : "account.details.edit");
    }
  }
  return [...needed];
}

/** Throws unless the user may make this change to their own account. */
function requireAccountPermission(user: AuthUser, permission: AccountPermission): void {
  if (userHasAccountPermission(user, permission)) return;
  const what = { "account.name.edit": "name", "account.details.edit": "profile details", "account.avatar.edit": "profile picture" }[permission];
  throw new UserProfileError(`You do not have permission to change your ${what}.`, "ACCOUNT_PERMISSION_DENIED", 403);
}

export type AuthUserProfilePatch = {
  display_name?: string;
  /** Omitted keys keep their value; `null` or a blank string clears one. */
  profile?: Partial<Record<keyof AuthUserProfile, string | null>>;
};

/**
 * Updates names and profile details. Pass `scope` when an administrator edits a
 * user of their space, so a user id from another space cannot be reached. Without
 * it the user is editing themselves, which their account permissions govern.
 */
export async function updateAuthUserProfile(
  userId: string,
  patch: AuthUserProfilePatch,
  scope?: ScopeFilter,
): Promise<AuthUser> {
  const displayName = patch.display_name === undefined ? undefined : patch.display_name.trim();
  if (displayName !== undefined && (!displayName || displayName.length > 80)) {
    throw new UserProfileError("Display name must be 1–80 characters.", "PROFILE_INVALID");
  }
  const cleaned: Record<string, string | null> = {};
  for (const [key, raw] of Object.entries(patch.profile ?? {})) {
    if (!(key in AuthUserProfileSchema.shape)) {
      throw new UserProfileError(`Unknown profile field: ${key}.`, "PROFILE_INVALID");
    }
    if (raw !== null && typeof raw !== "string") {
      throw new UserProfileError(`Profile field ${key} must be text or null.`, "PROFILE_INVALID");
    }
    const value = raw?.trim() ?? "";
    cleaned[key] = value ? (key === "username" ? value.toLowerCase() : value) : null;
  }
  return mutateUser(userId, scope, (user, db) => {
    const parsed = AuthUserProfileSchema.safeParse({ ...user.profile, ...cleaned });
    if (!parsed.success) {
      throw new UserProfileError(
        parsed.error.errors.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join(" "),
        "PROFILE_INVALID",
      );
    }
    const username = parsed.data.username;
    if (username && username !== user.profile.username) {
      const taken = db.query<{ body: string }, [string, string, string]>(
        "SELECT body FROM auth_users WHERE scope_type = ? AND scope_id = ? AND id != ?",
      ).all(user.scope_type, user.scope_id, user.id)
        .some((row) => AuthUserSchema.parse(JSON.parse(row.body)).profile.username === username);
      if (taken) throw new UserProfileError(`The username ${username} is already taken in this space.`, "USERNAME_TAKEN", 409);
    }
    const next = { ...user, ...(displayName ? { display_name: displayName } : {}), profile: parsed.data };
    if (!scope) for (const permission of changedAccountPermissions(user, next)) requireAccountPermission(user, permission);
    return next;
  });
}

/** Identify an image by its leading bytes; the client's Content-Type is not trusted. */
export function detectAvatarContentType(bytes: Uint8Array): AvatarContentType | null {
  const starts = (...sig: number[]) => sig.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return null;
}

const EXTENSIONS: Record<AvatarContentType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Stores the user's own new profile picture and removes the one it replaces. */
export async function setAuthUserAvatar(userId: string, bytes: Uint8Array): Promise<AuthUser> {
  if (bytes.byteLength === 0) throw new UserProfileError("The image is empty.", "AVATAR_INVALID");
  if (bytes.byteLength > AVATAR_MAX_BYTES) {
    throw new UserProfileError("Profile pictures must be 2 MB or smaller.", "AVATAR_TOO_LARGE", 413);
  }
  const contentType = detectAvatarContentType(bytes);
  if (!contentType) throw new UserProfileError("Use a PNG, JPEG, WebP, or GIF image.", "AVATAR_TYPE_UNSUPPORTED", 415);
  const owner = await readAuthUser(userId);
  if (!owner) throw new UserProfileError("User not found.", "AUTH_USER_NOT_FOUND", 404);
  requireAccountPermission(owner, "account.avatar.edit");

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storage = activeMediaStorage();
  const key = `avatars/${userId}/${sha256}.${EXTENSIONS[contentType]}`;
  await storage.put(key, bytes, contentType);

  let previous: AuthUser["avatar"] = null;
  const user = mutateUser(userId, undefined, (current) => {
    previous = current.avatar;
    return {
      ...current,
      avatar: {
        storage: storage.kind,
        key,
        content_type: contentType,
        size_bytes: bytes.byteLength,
        sha256,
        updated_at: new Date().toISOString(),
      },
    };
  });
  const old = previous as AuthUser["avatar"];
  if (old && (old.key !== key || old.storage !== storage.kind)) await mediaStorageFor(old.storage).delete(old.key);
  return user;
}

export async function removeAuthUserAvatar(userId: string): Promise<AuthUser> {
  let previous: AuthUser["avatar"] = null;
  const user = mutateUser(userId, undefined, (current) => {
    requireAccountPermission(current, "account.avatar.edit");
    previous = current.avatar;
    return { ...current, avatar: null };
  });
  const old = previous as AuthUser["avatar"];
  if (old) await mediaStorageFor(old.storage).delete(old.key);
  return user;
}

export async function readAuthUserAvatar(
  userId: string,
): Promise<{ user: AuthUser; bytes: Uint8Array<ArrayBuffer>; content_type: AvatarContentType } | null> {
  const user = await readAuthUser(userId);
  if (!user?.avatar) return null;
  const bytes = await mediaStorageFor(user.avatar.storage).get(user.avatar.key);
  return bytes ? { user, bytes, content_type: user.avatar.content_type } : null;
}

/** Records (or clears) the user's verified GitHub account. The token is stored by the caller. */
export async function setAuthUserGitHub(userId: string, account: UserGitHubAccount | null): Promise<AuthUser> {
  const parsed = account ? UserGitHubAccountSchema.parse(account) : null;
  return mutateUser(userId, undefined, (current) => ({ ...current, github: parsed }));
}

/** Host secret reference for a user's GitHub token (see provider-secrets.ts). */
export function userGitHubSecretScope(userId: string): string {
  return `user-${userId}`;
}
