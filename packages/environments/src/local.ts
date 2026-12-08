import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { EnvironmentCapabilities } from "@konductor/schema";
import { HostEnvironmentHandle, type HostDeps } from "./host.js";
import { EnvironmentError, type EnvironmentHandle, type EnvironmentProvider, type ProvisionContext, type ReattachContext } from "./types.js";

export const LOCAL_CAPABILITIES: EnvironmentCapabilities = {
  persistent: true,
  survives_host_restart: true,
  takeover: true,
  requires_public_mcp: false,
  remote: false,
};

/** Runs in place at the project path. Nothing is created, so nothing is torn down. */
export class LocalEnvironmentHandle extends HostEnvironmentHandle {
  readonly kind = "local" as const;
  async destroy(): Promise<void> {}
}

export function createLocalProvider(deps: HostDeps = {}): EnvironmentProvider {
  const open = (ctx: ProvisionContext): EnvironmentHandle => {
    const workdir = resolve(ctx.repo_path);
    if (!existsSync(workdir)) throw new EnvironmentError(`Project path ${workdir} does not exist.`, "local");
    // In place: the operator's checkout and branch are used as they are; spec.branch is
    // not checked out here so a launch never switches the operator's branch under them.
    return new LocalEnvironmentHandle(ctx.id, workdir, ctx.spec.env, deps);
  };
  return {
    kind: "local",
    capabilities: LOCAL_CAPABILITIES,
    async available() {
      return { ok: true };
    },
    async provision(ctx) {
      return open(ctx);
    },
    async reattach(ctx: ReattachContext) {
      return open(ctx);
    },
  };
}
