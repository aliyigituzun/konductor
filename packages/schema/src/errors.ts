import { z } from "zod";

/**
 * Error contract for every Konductor HTTP surface (dashboard API, host, agent API).
 *
 * Every error response has the same envelope (ApiErrorBodySchema). `code` is a stable,
 * machine-readable identifier from ERROR_CODES; `category` groups codes by what the
 * caller can do about them, so clients can react to a whole class of failures (offer
 * sign-in, offer retry, show a not-found state) without knowing every code.
 *
 * Adding a code: add it to ERROR_CODES with its category. ApiError and HostApiError
 * only accept catalogued codes, and errors.test.ts fails on any literal `code: "..."`
 * in the source that is missing from the catalog. Codes are never renamed or reused;
 * clients (CLI, dashboard, external agents) may match on them.
 */

export const ERROR_CATEGORIES = [
  /** The request is malformed or a field fails validation. Fix the input. */
  "invalid",
  /** No session or credential, or it is wrong or expired. Sign in again. */
  "unauthenticated",
  /** Signed in, but this identity may not do this. */
  "forbidden",
  /** The thing addressed does not exist (or no longer exists). */
  "not_found",
  /** The request is valid but clashes with current state. Change state first. */
  "conflict",
  /** Too large, too many, or over budget. Wait or shrink the request. */
  "limit",
  /** Accepted, but waiting on a person (an approval). Not a failure. */
  "pending",
  /** A dependency is down or unreachable (host, tmux, git, GitHub). Retry later. */
  "unavailable",
  /** An operation ran and failed (launch, worktree, setup). Details say why. */
  "failed",
  /** An unexpected fault. The response carries a reference to the server log. */
  "internal",
] as const;

export const ErrorCategorySchema = z.enum(ERROR_CATEGORIES);
export type ErrorCategory = z.infer<typeof ErrorCategorySchema>;

/** HTTP status a code gets when its thrower does not set one. */
export const ERROR_CATEGORY_STATUS: Record<ErrorCategory, number> = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  limit: 429,
  pending: 202,
  unavailable: 503,
  failed: 500,
  internal: 500,
};

/** Every error code Konductor emits, with its category. Alphabetical. */
export const ERROR_CODES = {
  ACTION_UNSUPPORTED: "invalid",
  ADAPTER_NOT_FOUND: "not_found",
  ADAPTER_SETUP_FAILED: "failed",
  ADAPTER_SETUP_REQUIRED: "invalid",
  ADMIN_REQUIRED: "forbidden",
  AGENT_API_ERROR: "internal",
  AGENT_BINARY_NOT_FOUND: "not_found",
  AGENT_CONFIG_MISSING: "invalid",
  AGENT_LAUNCH_FAILED: "failed",
  AGENT_NOT_BLOCKED: "conflict",
  AGENT_NOT_FOUND: "not_found",
  AGENT_POLICY_INVALID: "invalid",
  AGENT_SEND_FAILED: "failed",
  ANSWER_REQUIRED: "invalid",
  API_ERROR: "internal",
  ACCOUNT_PERMISSION_DENIED: "forbidden",
  APPROVAL_FORBIDDEN: "forbidden",
  APPROVAL_NOT_FOUND: "not_found",
  APPROVAL_NOT_PENDING: "conflict",
  APPROVAL_REQUIRED: "pending",
  ASSET_APPROVAL_INVALID: "invalid",
  ASSET_FIELDS_REQUIRED: "invalid",
  ASSET_FILE_MISSING: "not_found",
  ASSET_NOT_FOUND: "not_found",
  ASSET_REQUEST_INVALID: "invalid",
  ASSET_REQUEST_NOT_FOUND: "not_found",
  ASSET_SETTINGS_INVALID: "invalid",
  ASSET_STORAGE_INVALID: "invalid",
  ASSET_USED_REQUIRED: "invalid",
  ASSET_VARIATION_NOT_FOUND: "not_found",
  AUTH_ADMIN_REQUIRED: "conflict",
  AUTH_FIELDS_REQUIRED: "invalid",
  AUTH_INVALID_CREDENTIALS: "unauthenticated",
  AUTH_SETTINGS_INVALID: "invalid",
  AUTH_THROTTLED: "limit",
  AUTH_USER_DELETE_INVALID: "not_found",
  AUTH_USER_FIELDS_REQUIRED: "invalid",
  AUTH_USER_INVALID: "invalid",
  AUTH_USER_NOT_FOUND: "not_found",
  AUTH_USER_STATUS_INVALID: "invalid",
  AUTHENTICATION_ENABLED: "conflict",
  AUTHENTICATION_FAILED: "unauthenticated",
  AVATAR_INVALID: "invalid",
  AVATAR_NOT_FOUND: "not_found",
  AVATAR_TOO_LARGE: "limit",
  AVATAR_TYPE_UNSUPPORTED: "invalid",
  BLOB_NOT_FOUND: "not_found",
  BODY_REQUIRED: "invalid",
  BODY_TOO_LARGE: "limit",
  BRANCH_FAILED: "failed",
  BRANCH_LEASED: "conflict",
  BRANCH_REQUIRED: "invalid",
  BUDGET_REACHED: "limit",
  BYPASS_REQUIRES_ISOLATION: "invalid",
  CATEGORY_REQUIRED: "invalid",
  CHANGE_REQUEST_INVALID: "invalid",
  CHANGE_REQUEST_NOT_FOUND: "not_found",
  CHANGE_REQUEST_STATUS_INVALID: "invalid",
  CHANGE_REQUIRED: "invalid",
  CHANNEL_ERROR: "unavailable",
  CHAT_BOT_NOT_FOUND: "not_found",
  CHAT_BOT_TOKEN_INVALID: "invalid",
  CHAT_LINK_INVALID: "invalid",
  CLI_TOKEN_NO_PROJECTS: "conflict",
  COMMIT_UNKNOWN: "invalid",
  CONCURRENCY_LIMIT_REACHED: "limit",
  CONFIG_MISSING: "conflict",
  CONFIG_SCOPE_INVALID: "invalid",
  CONNECTION_FAILED: "unavailable",
  CONSOLIDATION_RUNNING: "conflict",
  DECISION_NOT_FOUND: "not_found",
  DECISION_RESOLVED: "conflict",
  DEFAULT_PROFILE_INVALID: "invalid",
  DIR_NOT_FOUND: "not_found",
  DOC_CONTENT_REQUIRED: "invalid",
  DOC_NOT_FOUND: "not_found",
  DOC_PATH_INVALID: "invalid",
  DOC_TOO_LARGE: "limit",
  DUPLICATE_FEATURE_PHASE_TITLE: "invalid",
  ENVIRONMENT_DESTROY_REFUSED: "conflict",
  ENVIRONMENT_DESTROYED: "not_found",
  ENVIRONMENT_FAILED: "failed",
  ENVIRONMENT_IN_USE: "conflict",
  ENVIRONMENT_KIND_INVALID: "invalid",
  ENVIRONMENT_NOT_ALLOWED: "forbidden",
  ENVIRONMENT_NOT_FOUND: "not_found",
  ENVIRONMENT_UNREACHABLE: "unavailable",
  ENVIRONMENTS_INVALID: "invalid",
  ENVIRONMENTS_SCOPE_INVALID: "invalid",
  FEATURE_NOT_FOUND: "not_found",
  FEATURE_PHASE_NOT_FOUND: "not_found",
  FEATURES_INVALID: "invalid",
  FEATURES_SCOPE_INVALID: "invalid",
  FILE_NOT_FOUND: "not_found",
  FILE_TOO_LARGE: "limit",
  FORBIDDEN: "forbidden",
  FORK_POINT_INVALID: "invalid",
  GIT_UNAVAILABLE: "unavailable",
  GITHUB_APP_MISSING: "conflict",
  GITHUB_APP_REQUIRED: "conflict",
  GITHUB_CREDENTIAL_MISSING: "conflict",
  GITHUB_ERROR: "failed",
  GITHUB_NOT_CONNECTED: "invalid",
  GITHUB_PROFILE_INVALID: "unavailable",
  GITHUB_SECRET_STORE_FAILED: "failed",
  GITHUB_TOKEN_INVALID: "unauthenticated",
  GITHUB_TOKEN_REQUIRED: "invalid",
  GITHUB_VERIFICATION_FAILED: "failed",
  HANDBACK_UNSUPPORTED: "invalid",
  HOST_AUTH_REQUIRED: "unauthenticated",
  HOST_ERROR: "internal",
  HOST_LOCAL_REQUIRED: "forbidden",
  HOST_REQUEST_FAILED: "failed",
  HOST_SCOPE_INVALID: "invalid",
  HOST_START_FAILED: "failed",
  HOST_UNHEALTHY: "unavailable",
  HOST_UNREACHABLE: "unavailable",
  INSTANCE_ADMIN_REQUIRED: "invalid",
  INSTANCE_ENVIRONMENT_INVALID: "invalid",
  INSTANCE_FEATURES_INVALID: "invalid",
  INSTANCE_PORT_INVALID: "invalid",
  INSTANCE_SETUP_FAILED: "failed",
  INSTANCE_SETUP_FORBIDDEN: "forbidden",
  INSTANCE_TLS_INVALID: "invalid",
  INSTANCE_URL_INVALID: "invalid",
  INTERNAL_ERROR: "internal",
  INTERRUPT_UNSUPPORTED: "invalid",
  INVALID_ASSET_IDS: "invalid",
  INVALID_CHECK_NOTES: "invalid",
  INVALID_DECISION: "invalid",
  INVALID_DESCRIPTION: "invalid",
  INVALID_DIALOG_ACTION: "invalid",
  INVALID_FEATURE_DRAFTS: "invalid",
  INVALID_FEATURE_ID: "invalid",
  INVALID_FEATURE_IDS: "invalid",
  INVALID_FEATURE_PHASE_ORDER: "invalid",
  INVALID_FEATURE_PHASES: "invalid",
  INVALID_FEATURE_SELECTION: "invalid",
  INVALID_FEATURE_STATUS: "invalid",
  INVALID_GITHUB_SETTINGS: "invalid",
  INVALID_IMPACT: "invalid",
  INVALID_JSON: "invalid",
  INVALID_KIND: "invalid",
  INVALID_OPTIONS: "invalid",
  INVALID_PHASE_IDS: "invalid",
  INVALID_SKILL_LINK: "invalid",
  INVALID_STATE: "invalid",
  INVALID_TODO_SELECTION: "invalid",
  INVALID_TODO_STATUS: "invalid",
  INVALID_TOOL: "invalid",
  ISSUE_LINKED: "conflict",
  ISSUE_NOT_LINKED: "not_found",
  ISSUE_REFERENCE_INVALID: "invalid",
  ISSUE_REPO_MISMATCH: "invalid",
  ISSUE_REQUIRED: "invalid",
  ISSUES_REQUIRED: "invalid",
  MEMORY_INVALID: "invalid",
  MEMORY_NOT_FOUND: "not_found",
  MESSAGE_REQUIRED: "invalid",
  MISSING_FILE: "invalid",
  MISSING_PATH: "invalid",
  MODEL_NOT_SUPPORTED: "invalid",
  MODULE_DISABLED: "not_found",
  MODULE_NOT_FOUND: "not_found",
  MODULE_SETTINGS_INVALID: "invalid",
  MODULE_SWITCH_REFUSED: "conflict",
  NO_FREE_PORT: "conflict",
  NO_PROJECT: "invalid",
  NOT_A_FILE: "not_found",
  NOT_FOUND: "not_found",
  OFFBOARD_FAILED: "failed",
  OFFBOARD_SELF: "conflict",
  OPTION_REQUIRED: "invalid",
  ORCHESTRATION_INVALID: "invalid",
  ORIGIN_MISMATCH: "unauthenticated",
  OTHER_USERS_REMAIN: "conflict",
  PERMISSION_DENIED: "forbidden",
  PERMISSION_NOT_FOUND: "not_found",
  PERMISSION_RESPONSE_FAILED: "failed",
  PERMISSION_SET_PROJECT_INVALID: "invalid",
  PERMISSION_SETS_INVALID: "invalid",
  PERSISTENT_AGENT_EXISTS: "conflict",
  PERSISTENT_AGENT_INVALID: "invalid",
  PERSISTENT_AGENT_NOT_FOUND: "not_found",
  PERSISTENT_AGENT_STATE: "conflict",
  PERSON_TOKEN_REQUIRED: "forbidden",
  PHASE_NOT_FOUND: "not_found",
  POLICY_DENIED: "forbidden",
  PORT_IN_USE: "conflict",
  PORT_SETTINGS_INVALID: "invalid",
  PORTS_SCOPE_INVALID: "invalid",
  PREVIEW_NOT_CONFIGURED: "invalid",
  PREVIEW_NOT_FOUND: "not_found",
  PREVIEW_SPAWN_FAILED: "failed",
  PROBLEM_REQUIRED: "invalid",
  PROFILE_INVALID: "invalid",
  PROFILE_NOT_FOUND: "not_found",
  PROFILE_PROVIDER_CONNECTION_INVALID: "invalid",
  PROFILES_REQUIRED: "invalid",
  PROJECT_FEATURES_INVALID: "invalid",
  PROJECT_NOT_FOUND: "not_found",
  PROJECT_PERMISSION_DENIED: "forbidden",
  PROJECT_REQUIRED: "invalid",
  PROJECT_SPACE_INVALID: "invalid",
  PROJECT_UNREACHABLE: "not_found",
  PROMPT_PACK_NOT_FOUND: "not_found",
  PROMPT_PACKS_MISSING: "invalid",
  PROMPT_REQUIRED: "invalid",
  PROVIDER_CONNECTION_NOT_FOUND: "not_found",
  PROVIDER_MODELS_UNAVAILABLE: "unavailable",
  PUBLIC_URL_REQUIRED: "conflict",
  REF_REQUIRED: "invalid",
  REMOTE_AUTH_REQUIRED: "conflict",
  REMOTE_SETTINGS_INVALID: "invalid",
  REPOSITORY_INVALID: "invalid",
  REPOSITORY_NOT_FOUND: "not_found",
  REQUEST_INVALID: "invalid",
  REVIEW_INVALID: "invalid",
  REVIEW_LINK_INVALID: "not_found",
  REVIEW_NOT_FOUND: "not_found",
  REVIEW_PAGE_INVALID: "invalid",
  ROOT_KEY_INVALID: "unauthenticated",
  ROOT_KEY_REQUIRED: "invalid",
  ROOT_SESSION_REQUIRED: "unauthenticated",
  ROOT_THROTTLED: "limit",
  RULE_FORBIDDEN: "invalid",
  RUN_LIMITS_INVALID: "invalid",
  RUN_NOT_FOUND: "not_found",
  SCOPE_PROJECT_SPACE_REQUIRED: "invalid",
  SESSION_ACTIVE: "invalid",
  SESSION_ARCHIVED: "invalid",
  SESSION_NOT_FOUND: "not_found",
  SESSION_NOT_RUNNING: "conflict",
  SESSION_REQUIRED: "unauthenticated",
  SESSION_STEER_DENIED: "forbidden",
  SPACE_ADMIN_REQUIRED: "invalid",
  SPACE_NAME_REQUIRED: "invalid",
  SSH_SCOPE_INVALID: "invalid",
  SSH_SETTINGS_INVALID: "invalid",
  STATUS_MISSING: "invalid",
  TAKEOVER_TARGET_GONE: "conflict",
  TAKEOVER_UNSUPPORTED: "invalid",
  TASK_INPUTS_INVALID: "invalid",
  TASK_RUN_NOT_FOUND: "not_found",
  TASK_TEMPLATE_INVALID: "invalid",
  TASK_TEMPLATE_NOT_FOUND: "not_found",
  THEME_INVALID: "invalid",
  TITLE_INVALID: "invalid",
  TITLE_REQUIRED: "invalid",
  TMUX_NOT_AVAILABLE: "unavailable",
  TMUX_UNAVAILABLE: "unavailable",
  TODO_NOT_FOUND: "not_found",
  TODO_PINS_INVALID: "invalid",
  TOKEN_EXPIRY_INVALID: "invalid",
  TOKEN_FIELDS_REQUIRED: "invalid",
  TOKEN_GRANT_INVALID: "invalid",
  TOKEN_NOT_FOUND: "not_found",
  TOKEN_PERMISSIONS_REQUIRED: "invalid",
  TOKEN_PROJECT_INVALID: "invalid",
  TOKEN_REQUIRED: "unauthenticated",
  TOKEN_ROLE_INVALID: "invalid",
  TRANSPORT_INVALID: "invalid",
  TRANSPORT_UNAVAILABLE: "unavailable",
  USERNAME_TAKEN: "conflict",
  VISIBILITY_INVALID: "invalid",
  WORKTREE_FAILED: "failed",
  WORKTREE_REMOVE_FAILED: "failed",
} as const satisfies Record<string, ErrorCategory>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ERROR_CODES, value);
}

/** Category for a code; unknown codes (an older or newer peer) fall back on the status. */
export function errorCategoryOf(code: string | null | undefined, status?: number): ErrorCategory {
  if (isErrorCode(code)) return ERROR_CODES[code];
  if (status === undefined) return "internal";
  if (status === 202) return "pending";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  if (status === 409) return "conflict";
  if (status === 402 || status === 413 || status === 429) return "limit";
  if (status === 502 || status === 503 || status === 504) return "unavailable";
  if (status >= 500) return "internal";
  return "invalid";
}

/** Default HTTP status for a code. */
export function errorStatusOf(code: ErrorCode): number {
  return ERROR_CATEGORY_STATUS[ERROR_CODES[code]];
}

/**
 * The error envelope. `error` is one operator-readable sentence; `hint` is the next
 * step, if there is one; `details` are per-field or per-item problems. `reference`
 * appears on `internal` errors and matches the line written to the server log.
 * `code` is a plain string here so a client tolerates codes it does not know yet.
 */
export const ApiErrorBodySchema = z.object({
  error: z.string(),
  code: z.string(),
  category: ErrorCategorySchema.optional(),
  hint: z.string().nullable().optional(),
  details: z.array(z.string()).optional(),
  reference: z.string().optional(),
  run_id: z.string().nullable().optional(),
}).passthrough();
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

/** A short, log-searchable id for one internal error, e.g. `err_3k9x2m7q`. */
export function newErrorReference(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `err_${Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("")}`;
}

/**
 * Complete a hand-built error body so it matches ApiErrorBodySchema: a missing code
 * falls back on the status, and `category` is filled in. Non-error bodies (no
 * `error` field, or a 2xx/3xx other than a pending approval) pass through unchanged.
 */
export function toErrorEnvelope(data: unknown, status: number): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const body = data as Record<string, unknown>;
  if (typeof body["error"] !== "string" || (status < 400 && status !== 202)) return data;
  const code = typeof body["code"] === "string" ? body["code"] : status === 404 ? "NOT_FOUND" : status >= 500 ? "INTERNAL_ERROR" : "API_ERROR";
  return { ...body, code, category: body["category"] ?? errorCategoryOf(code, status) };
}
