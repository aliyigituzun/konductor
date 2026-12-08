import { readSecret } from "@konductor/store";

/**
 * The host-local credential the dashboard API presents when it proxies to the host's
 * native routes. Those routes are token-guarded on a server-mode or non-loopback
 * host; this process runs on the host machine and has already applied the dashboard
 * session guard, so it proves that with the key only same-machine processes can read.
 *
 * Mirrors `packages/mcp/src/host-local.ts` (which also creates the key); keep the ref
 * and header name in step.
 */
const HOST_LOCAL_SECRET_REF = "host/host-local.key";
const HOST_LOCAL_HEADER = "x-konductor-host-local";

export async function hostLocalHeaders(): Promise<Record<string, string>> {
  const key = await readSecret(HOST_LOCAL_SECRET_REF).catch(() => null);
  return key ? { [HOST_LOCAL_HEADER]: key } : {};
}
