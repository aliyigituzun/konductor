import { errorCategoryOf, type ErrorCategory } from "@konductor/schema";

/**
 * Dashboard side of the error contract (ApiErrorBodySchema / ERROR_CODES in
 * @konductor/schema). Every client helper throws ApiError; every surface renders it
 * through describeError (structured) or formatApiError (one string), so operators
 * never see raw codes, "Hint:" labels, or a browser's "Failed to fetch".
 */

export class ApiError extends Error {
  status: number;
  code: string | null;
  hint: string | null;
  details: string[];
  runId: string | null;
  /** Server log reference, present on internal errors. */
  reference: string | null;

  constructor(message: string, options: {
    status: number;
    code?: string | null;
    hint?: string | null;
    details?: string[];
    runId?: string | null;
    reference?: string | null;
  }) {
    super(message);
    this.name = "ApiError";
    this.status = options.status;
    this.code = options.code ?? null;
    this.hint = options.hint ?? null;
    this.details = options.details ?? [];
    this.runId = options.runId ?? null;
    this.reference = options.reference ?? null;
  }

  /** Derived from the shared catalog, so every construction site gets it for free. */
  get category(): ErrorCategory {
    return errorCategoryOf(this.code, this.status);
  }
}

/**
 * A problem the dashboard found itself (a missing field, a bad URL), worded for the
 * operator. Its message is shown as-is; a plain Error's message is not, because it
 * is usually a developer-facing fault.
 */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** Status 0 marks a request that never reached Konductor. */
export const CONNECTION_FAILED_STATUS = 0;

export interface ApiErrorPayload {
  error?: string;
  code?: string;
  hint?: string;
  details?: unknown[];
  run_id?: string;
  reference?: string;
}

/** Build the ApiError for a non-OK response from its parsed JSON body (or null). */
export function apiErrorFromResponse(status: number, parsed: unknown, fallback: string): ApiError {
  const payload = (parsed && typeof parsed === "object" ? parsed : {}) as ApiErrorPayload;
  return new ApiError(typeof payload.error === "string" && payload.error ? payload.error : fallbackFor(status, fallback), {
    status,
    code: payload.code ?? null,
    hint: payload.hint ?? null,
    details: Array.isArray(payload.details) ? payload.details.map(String) : [],
    runId: payload.run_id ?? null,
    reference: payload.reference ?? null,
  });
}

/**
 * A response without a JSON error body came from something in front of Konductor
 * (a proxy, a dev server, a host that is restarting), so the status says more than
 * the caller's generic fallback.
 */
function fallbackFor(status: number, fallback: string): string {
  if (status === 502 || status === 503 || status === 504) return "Konductor is not responding.";
  if (status >= 500) return "Something went wrong on the server.";
  return fallback;
}

/** True for the TypeError browsers throw when a request never gets a response. */
export function isConnectionFailure(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === CONNECTION_FAILED_STATUS;
  return error instanceof TypeError && /fetch|network|load failed/i.test(error.message);
}

/** fetch that reports "could not connect" as an ApiError instead of a bare TypeError. */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw connectionError();
  }
}

function connectionError(): ApiError {
  return new ApiError("Can't reach Konductor.", {
    status: CONNECTION_FAILED_STATUS,
    code: "CONNECTION_FAILED",
    hint: "Check that the host is running and this computer is online, then try again.",
  });
}

export interface DescribedError {
  /** One short sentence, the headline. */
  title: string;
  /** What to do next, when there is something to do. */
  hint: string | null;
  /** Per-field or per-item problems. */
  details: string[];
  /** Server log reference for internal errors, to quote when reporting. */
  reference: string | null;
  category: ErrorCategory;
  /** Trying the same request again could work (the fault is not in the request). */
  retryable: boolean;
}

const RETRYABLE: ReadonlySet<ErrorCategory> = new Set(["unavailable", "internal", "failed", "limit"]);

/** Operator-facing reading of any thrown value. */
export function describeError(error: unknown): DescribedError {
  if (isConnectionFailure(error)) {
    const offline = error instanceof ApiError ? error : connectionError();
    return { title: offline.message, hint: offline.hint, details: [], reference: null, category: "unavailable", retryable: true };
  }
  if (error instanceof ApiError) {
    const category = error.category;
    return {
      title: sentence(error.message),
      hint: error.hint ? sentence(error.hint) : null,
      details: error.details,
      reference: error.reference,
      category,
      retryable: RETRYABLE.has(category),
    };
  }
  if (error instanceof InputError) {
    return { title: sentence(error.message), hint: null, details: [], reference: null, category: "invalid", retryable: false };
  }
  // Anything else is a bug in the dashboard itself; its message is for developers.
  if (error instanceof Error) {
    console.error(error);
    return { title: "Something went wrong.", hint: "Try again, or reload the page.", details: [], reference: null, category: "internal", retryable: true };
  }
  const text = String(error ?? "").trim();
  return { title: text || "Something went wrong.", hint: null, details: [], reference: null, category: "internal", retryable: false };
}

/**
 * The same reading as one string, for surfaces that keep errors as text (form state,
 * toasts). Line one is the headline; ErrorNotice renders later lines as detail.
 */
export function formatApiError(error: unknown): string {
  const described = describeError(error);
  return [
    described.title,
    described.hint,
    ...described.details,
    described.reference ? `Reference ${described.reference}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  const capitalised = trimmed[0]!.toUpperCase() + trimmed.slice(1);
  return /[.!?…:)]$/.test(capitalised) || capitalised.includes("\n") ? capitalised : `${capitalised}.`;
}
