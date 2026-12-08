/**
 * When the host's native CLI routes (`/agents`, `/runs/…`, `/projects/:id/runs`,
 * `/previews`, `/adapters`, `/health` details) require a credential.
 *
 * A local loopback host stays open, exactly as before, so a local install never
 * asks for anything. A host bound to a non-loopback address is always guarded; a
 * server-mode instance is guarded once authentication is enabled (without it there
 * is no session to accept, and such an instance must stay loopback anyway).
 * `KONDUCTOR_HOST_GUARD=1` forces the guard on, `=0` cannot turn it off for a
 * non-loopback bind.
 */
export function isLoopbackAddress(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || /^127\./.test(value) || value === "::ffff:127.0.0.1";
}

export function nativeGuardRequired(input: {
  bindHost: string;
  mode: "local" | "server";
  authenticationEnabled: boolean;
  force?: string | undefined;
}): boolean {
  if (!isLoopbackAddress(input.bindHost)) return true;
  if (input.force === "1") return true;
  return input.mode === "server" && input.authenticationEnabled;
}

/** True in this build: the host enforces `nativeGuardRequired`. `start --bind` checks it. */
export const NATIVE_ROUTE_GUARD_AVAILABLE = true;
