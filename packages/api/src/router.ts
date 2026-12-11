/**
 * A tiny pattern router over the standard Request/Response types.
 *
 * Standard types are the point: the same route table serves the Vite dev server
 * (through a thin node adapter) and the host daemon (which already speaks
 * Request/Response), so the dashboard's backend exists exactly once.
 */

import { ERROR_CODES, errorStatusOf, isErrorCode, newErrorReference, type AuthPrincipal, type ErrorCategory, type ErrorCode } from "@konductor/schema";

export type RouteParams = Record<string, string>;

export type RouteContext = {
  request: Request;
  url: URL;
  params: RouteParams;
  /** The signed-in operator, or null when authentication is not required. */
  principal: AuthPrincipal | null;
};

/**
 * Runs before every matched route. It either returns the request's principal (null
 * when the route is open) or a Response that short-circuits the handler, which is
 * how a missing session or permission is refused.
 */
export type RouteGuard = (input: {
  request: Request;
  url: URL;
  params: RouteParams;
}) => Promise<AuthPrincipal | null | Response>;

export type RouteHandler = (ctx: RouteContext) => Promise<Response> | Response;

type Route = {
  method: string;
  segments: string[];
  handler: RouteHandler;
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly hint: string | null;
  readonly details: string[];

  constructor(
    message: string,
    options: { status?: number; code?: ErrorCode; hint?: string | null; details?: string[] } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = options.code ?? "API_ERROR";
    this.status = options.status ?? errorStatusOf(this.code);
    this.hint = options.hint ?? null;
    this.details = options.details ?? [];
  }

  get category(): ErrorCategory {
    return ERROR_CODES[this.code];
  }

  /**
   * Rebuild an error a peer (the host) already reported, keeping its code. A code this
   * build does not know (a newer host) is kept as-is in the response but typed loosely.
   */
  static fromPeer(body: { error?: unknown; code?: unknown; hint?: unknown; details?: unknown }, status: number, fallback: string): ApiError {
    const error = new ApiError(typeof body.error === "string" && body.error ? body.error : fallback, {
      status,
      ...(isErrorCode(body.code) ? { code: body.code } : {}),
      hint: typeof body.hint === "string" ? body.hint : null,
      details: Array.isArray(body.details) ? body.details.map(String) : [],
    });
    if (typeof body.code === "string" && !isErrorCode(body.code)) (error as { code: string }).code = body.code;
    return error;
  }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * One error shape for the whole product (ApiErrorBodySchema in @konductor/schema).
 * Anything that is not an ApiError is a fault, not an answer: its message can carry
 * paths, SQL or stack fragments, so the response says only that something went wrong
 * and gives a reference; the full error goes to the log under that reference.
 */
export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    return json(
      {
        error: error.message,
        code: error.code,
        category: isErrorCode(error.code) ? ERROR_CODES[error.code] : undefined,
        hint: error.hint,
        details: error.details,
      },
      error.status,
    );
  }
  const reference = newErrorReference();
  console.error(`[konductor] ${reference} unexpected error`, error);
  return json(
    {
      error: "Something went wrong on the server.",
      code: "INTERNAL_ERROR" satisfies ErrorCode,
      category: "internal" satisfies ErrorCategory,
      hint: "Try again. If it keeps happening, share the reference with whoever runs this Konductor.",
      details: [],
      reference,
    },
    500,
  );
}

/** `/api/project/:id/docs` — `:name` segments are captured into params. */
function parsePattern(pattern: string): string[] {
  return pattern.split("/").filter((segment) => segment.length > 0);
}

function matchRoute(route: Route, method: string, pathname: string): RouteParams | null {
  if (route.method !== method) return null;
  const parts = pathname.split("/").filter((segment) => segment.length > 0);
  if (parts.length !== route.segments.length) return null;

  const params: RouteParams = {};
  for (let i = 0; i < route.segments.length; i += 1) {
    const expected = route.segments[i]!;
    const actual = parts[i]!;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

export class Router {
  private readonly routes: Route[] = [];
  private guard: RouteGuard | null = null;

  /** Install the authorization guard. Without one every route runs unauthenticated. */
  protect(guard: RouteGuard): this {
    this.guard = guard;
    return this;
  }

  add(method: string, pattern: string, handler: RouteHandler): this {
    this.routes.push({ method, segments: parsePattern(pattern), handler });
    return this;
  }

  get(pattern: string, handler: RouteHandler): this {
    return this.add("GET", pattern, handler);
  }
  post(pattern: string, handler: RouteHandler): this {
    return this.add("POST", pattern, handler);
  }
  put(pattern: string, handler: RouteHandler): this {
    return this.add("PUT", pattern, handler);
  }
  patch(pattern: string, handler: RouteHandler): this {
    return this.add("PATCH", pattern, handler);
  }
  delete(pattern: string, handler: RouteHandler): this {
    return this.add("DELETE", pattern, handler);
  }

  /** Returns null when no route matches, so a caller can fall through. */
  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    for (const route of this.routes) {
      const params = matchRoute(route, request.method, url.pathname);
      if (!params) continue;
      try {
        const outcome = this.guard ? await this.guard({ request, url, params }) : null;
        if (outcome instanceof Response) return outcome;
        return await route.handler({ request, url, params, principal: outcome });
      } catch (error) {
        return errorResponse(error);
      }
    }
    return null;
  }
}

/** Parse a JSON request body, with a useful message when it is not JSON. */
export async function readJsonBody<T>(request: Request): Promise<T> {
  const text = await request.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError("Request body is not valid JSON.", {
      status: 400,
      code: "INVALID_JSON",
    });
  }
}
