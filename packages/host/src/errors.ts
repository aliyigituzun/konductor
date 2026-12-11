import { ERROR_CODES, errorStatusOf, type ErrorCategory, type ErrorCode } from "@konductor/schema";

/**
 * Error shape every host route reports; the API layer and CLI read `code` and `hint`.
 * Codes come from the shared catalog in @konductor/schema (errors.ts).
 */
export class HostApiError extends Error {
  status: number;
  code: ErrorCode;
  hint: string | null;
  details: string[];
  run_id: string | null;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: ErrorCode;
      hint?: string | null;
      details?: string[];
      run_id?: string | null;
    } = {},
  ) {
    super(message);
    this.name = "HostApiError";
    this.code = options.code ?? "HOST_ERROR";
    this.status = options.status ?? errorStatusOf(this.code);
    this.hint = options.hint ?? null;
    this.details = options.details ?? [];
    this.run_id = options.run_id ?? null;
  }

  get category(): ErrorCategory {
    return ERROR_CODES[this.code];
  }
}
