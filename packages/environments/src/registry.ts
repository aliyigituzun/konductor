import type { EnvironmentKind } from "@konductor/schema";
import { createDaytonaProvider, type DaytonaDeps } from "./daytona.js";
import { createDockerProvider, type DockerDeps } from "./docker.js";
import { createE2BProvider, type E2BDeps } from "./e2b.js";
import { createFleetProvider, type FleetDeps } from "./fleet.js";
import type { HostDeps } from "./host.js";
import { createLocalProvider } from "./local.js";
import { createManagedProvider, type ManagedDeps } from "./managed.js";
import { createModalProvider, type ModalDeps } from "./modal.js";
import type { EnvironmentProvider } from "./types.js";
import { createWorktreeProvider } from "./worktree.js";

export type EnvironmentRegistryDeps = {
  host?: HostDeps;
  docker?: DockerDeps;
  e2b?: E2BDeps;
  daytona?: DaytonaDeps;
  modal?: ModalDeps;
  managed?: ManagedDeps;
  fleet?: FleetDeps;
  /** Replace or add providers, e.g. fakes in tests. */
  overrides?: Partial<Record<EnvironmentKind, EnvironmentProvider>>;
};

export type EnvironmentRegistry = {
  get(kind: EnvironmentKind): EnvironmentProvider;
  list(): EnvironmentProvider[];
};

export function createEnvironmentRegistry(deps: EnvironmentRegistryDeps = {}): EnvironmentRegistry {
  const providers: Record<EnvironmentKind, EnvironmentProvider> = {
    local: createLocalProvider(deps.host),
    worktree: createWorktreeProvider(deps.host),
    docker: createDockerProvider(deps.docker ?? deps.host),
    e2b: createE2BProvider(deps.e2b),
    daytona: createDaytonaProvider(deps.daytona),
    modal: createModalProvider(deps.modal),
    managed: createManagedProvider(deps.managed),
    fleet: createFleetProvider(deps.fleet),
    ...deps.overrides,
  };
  return {
    get(kind) {
      const provider = providers[kind];
      if (!provider) throw new Error(`Unknown environment kind: ${kind}`);
      return provider;
    },
    list() {
      return Object.values(providers);
    },
  };
}
