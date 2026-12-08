import { randomBytes } from "node:crypto";
import { readSecret, writeSecret } from "@konductor/store";

/**
 * The host-local credential: a random secret in `<KONDUCTOR_HOME>/secrets/host/`
 * (mode 600) that processes on the host machine itself (the CLI, the dashboard API's
 * proxy, the Vite dev server) present to the host's native routes once those are
 * token-guarded. Anyone who can read it can already read the host database, so it
 * grants nothing new; it only keeps local tooling working on a guarded host.
 *
 * `packages/api/src/auth/host-local.ts` reads the same ref; keep them in step.
 */
export const HOST_LOCAL_SECRET_REF = "host/host-local.key";
export const HOST_LOCAL_HEADER = "x-konductor-host-local";

export async function readHostLocalKey(): Promise<string | null> {
  return readSecret(HOST_LOCAL_SECRET_REF);
}

/** Create the key if missing; the host calls this at startup. */
export async function ensureHostLocalKey(): Promise<string> {
  const existing = await readHostLocalKey();
  if (existing) return existing;
  const value = randomBytes(32).toString("base64url");
  await writeSecret("host-local.key", value, "host");
  return value;
}

/** Headers a same-machine caller adds to native host requests. */
export async function hostLocalHeaders(): Promise<Record<string, string>> {
  const key = await readHostLocalKey().catch(() => null);
  return key ? { [HOST_LOCAL_HEADER]: key } : {};
}
