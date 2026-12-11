import { errorCategoryOf } from "@konductor/schema";
import { fmt } from "../ui/format.js";

/**
 * One way to print a failed request, for every command. The envelope is
 * ApiErrorBodySchema (@konductor/schema): message first, then the next step,
 * per-item details, the log reference for internal errors, and last the code and
 * its category, dimmed, for scripts and bug reports.
 */

type ErrorBody = {
  error?: unknown;
  code?: unknown;
  hint?: unknown;
  details?: unknown;
  reference?: unknown;
  run_id?: unknown;
};

export function errorLines(body: unknown, status: number, fallback: string): { message: string; extra: string[] } {
  const err = (body && typeof body === "object" ? body : {}) as ErrorBody;
  const message = typeof err.error === "string" && err.error ? err.error : `${fallback} (HTTP ${status}).`;
  const code = typeof err.code === "string" ? err.code : null;
  const extra: string[] = [];
  if (typeof err.hint === "string" && err.hint) extra.push(err.hint);
  if (Array.isArray(err.details)) for (const detail of err.details) extra.push(`· ${String(detail)}`);
  if (typeof err.run_id === "string" && err.run_id) extra.push(fmt.dim(`run ${err.run_id}`));
  if (typeof err.reference === "string" && err.reference) extra.push(fmt.dim(`reference ${err.reference}`));
  if (code) extra.push(fmt.dim(`${code} · ${errorCategoryOf(code, status).replace("_", " ")}`));
  return { message, extra };
}

/** Print the failure to stderr and exit 1. */
export function exitWithError(prefix: string, body: unknown, status: number, fallback: string): never {
  const { message, extra } = errorLines(body, status, fallback);
  console.error(`${fmt.red("✗")} ${prefix}${message}`);
  for (const line of extra) console.error(`  ${line}`);
  process.exit(1);
}
