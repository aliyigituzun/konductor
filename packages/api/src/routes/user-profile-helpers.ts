import { UserProfileError, type AuthUserProfilePatch } from "@konductor/store";
import { ApiError } from "../router.js";

/** Shapes a JSON body into a profile patch; field-level validation happens in the store. */
export function readProfilePatch(body: unknown): AuthUserProfilePatch {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError("Profile update must be a JSON object.", { status: 400, code: "PROFILE_INVALID" });
  }
  const raw = body as { display_name?: unknown; profile?: unknown };
  const patch: AuthUserProfilePatch = {};
  if (raw.display_name !== undefined) {
    if (typeof raw.display_name !== "string") {
      throw new ApiError("Display name must be text.", { status: 400, code: "PROFILE_INVALID" });
    }
    patch.display_name = raw.display_name;
  }
  if (raw.profile !== undefined) {
    if (typeof raw.profile !== "object" || raw.profile === null || Array.isArray(raw.profile)) {
      throw new ApiError("Profile must be an object of fields.", { status: 400, code: "PROFILE_INVALID" });
    }
    patch.profile = raw.profile as NonNullable<AuthUserProfilePatch["profile"]>;
  }
  return patch;
}

export function profileApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof UserProfileError) return new ApiError(error.message, { status: error.status, code: error.code });
  throw error;
}
