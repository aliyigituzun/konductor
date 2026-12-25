import type { EnvironmentKind, EnvironmentRecord, EnvironmentSpec } from "@konductor/schema";
import { EnvironmentSpecSchema, repositoryPath } from "@konductor/schema";
import {
  createEnvironment,
  getEnvironment,
  markEnvironmentDestroyed,
  readConfig,
  readEnvironmentProviderSettings,
  readSecret,
  updateEnvironment,
} from "@konductor/store";
import {
  EnvironmentUnreachableError,
  recordFields,
  runHostCommand,
  type EnvironmentHandle,
  type EnvironmentRegistry,
  type ProvisionContext,
} from "@konductor/environments";
import { environmentProviders, type EnvironmentProviderInfo } from "@konductor/api";
import { HostApiError } from "../errors.js";

/** Kinds whose checkout is on the host; suspending them is a no-op, so they never idle out. */
const HOST_KINDS = new Set<EnvironmentKind>(["local", "worktree"]);

async function remoteUrl(repoPath: string): Promise<string | null> {
  const result = await runHostCommand(["git", "-C", repoPath, "remote", "get-url", "origin"]).catch(() => null);
  return result && result.code === 0 ? result.stdout.trim() || null : null;
}

/**
 * Owns live environment handles and persists every state change to the
 * `environments` table. Providers never touch the store; this does.
 */
export class EnvironmentManager {
  private readonly handles = new Map<string, EnvironmentHandle>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(readonly registry: EnvironmentRegistry) {}

  /**
   * `repoPath` is always the project's own repository; an environment for another
   * project repository (`spec.repository_id`) checks that one out instead.
   */
  private async context(record: Pick<EnvironmentRecord, "id" | "spec">, projectRepoPath: string, sessionId: string | null = null): Promise<ProvisionContext> {
    const repoPath = record.spec.repository_id
      ? repositoryPath(projectRepoPath, (await readConfig(projectRepoPath))?.repositories, record.spec.repository_id) ?? projectRepoPath
      : projectRepoPath;
    return {
      id: record.id,
      session_id: sessionId,
      spec: record.spec,
      repo_path: repoPath,
      repo_remote_url: this.registry.get(record.spec.kind).capabilities.remote ? await remoteUrl(repoPath) : null,
      settings: readEnvironmentProviderSettings(),
      secrets: (ref) => readSecret(ref),
    };
  }

  /** Provider availability for every kind, with the public-URL requirement applied. */
  async providers(): Promise<EnvironmentProviderInfo[]> {
    return environmentProviders(this.registry);
  }

  /** Create an environment record and provision it. Failures are recorded on the record. */
  async provision(
    projectId: string,
    repoPath: string,
    specInput: Partial<EnvironmentSpec> & { kind: EnvironmentKind },
    opts: { sessionId?: string | null } = {},
  ): Promise<{ record: EnvironmentRecord; handle: EnvironmentHandle }> {
    const spec = EnvironmentSpecSchema.parse({ ...specInput, project_id: projectId });
    const provider = this.registry.get(spec.kind);
    const created = await createEnvironment({ project_id: projectId, kind: spec.kind, spec, external_id: null, workdir: null });
    let handle: EnvironmentHandle;
    try {
      handle = await provider.provision(await this.context(created, repoPath, opts.sessionId ?? null));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await updateEnvironment(created.id, { state: "failed", last_error: message });
      throw new HostApiError(`The ${spec.kind} environment could not be provisioned: ${message}`, {
        status: 400,
        code: "ENVIRONMENT_FAILED",
        details: [`Environment: ${created.id}`],
      });
    }
    this.handles.set(created.id, handle);
    const record = (await updateEnvironment(created.id, { ...recordFields(handle, "ready"), last_error: null }))!;
    return { record, handle };
  }

  /**
   * A handle for an existing environment: the live one, else reattached (an
   * environment that survives host restarts comes back lazily here), else, when it
   * is gone, a fresh one of the same spec. One whose machine is offline is not gone:
   * that is an error until the machine is back.
   */
  async attach(environmentId: string, repoPath: string): Promise<{ record: EnvironmentRecord; handle: EnvironmentHandle }> {
    this.cancelIdle(environmentId);
    const record = await getEnvironment(environmentId);
    if (!record) throw new HostApiError(`Environment ${environmentId} not found.`, { status: 404, code: "ENVIRONMENT_NOT_FOUND" });
    const live = this.handles.get(environmentId);
    if (live && record.state !== "destroyed") {
      if (record.state === "suspended") await this.resume(environmentId);
      return { record: (await getEnvironment(environmentId))!, handle: live };
    }
    if (record.state === "destroyed" || record.state === "failed") {
      return this.provision(record.project_id, repoPath, record.spec);
    }
    try {
      const handle = await this.registry.get(record.kind).reattach({
        ...(await this.context(record, repoPath)),
        external_id: record.external_id,
        workdir: record.workdir,
      });
      this.handles.set(environmentId, handle);
      if (record.state === "suspended") await handle.resume();
      const updated = (await updateEnvironment(environmentId, { ...recordFields(handle, "ready"), last_error: null }))!;
      return { record: updated, handle };
    } catch (error) {
      if (error instanceof EnvironmentUnreachableError) {
        // The agent's work is on that machine: wait for it, do not start over elsewhere.
        await updateEnvironment(environmentId, { last_error: error.message });
        throw new HostApiError(error.message, { status: 503, code: "ENVIRONMENT_UNREACHABLE" });
      }
      await updateEnvironment(environmentId, { state: "failed", last_error: error instanceof Error ? error.message : String(error) });
      return this.provision(record.project_id, repoPath, record.spec);
    }
  }

  liveHandle(environmentId: string): EnvironmentHandle | null {
    return this.handles.get(environmentId) ?? null;
  }

  async suspend(environmentId: string): Promise<EnvironmentRecord | null> {
    this.cancelIdle(environmentId);
    const record = await getEnvironment(environmentId);
    if (!record) throw new HostApiError(`Environment ${environmentId} not found.`, { status: 404, code: "ENVIRONMENT_NOT_FOUND" });
    if (record.state === "destroyed") return record;
    await this.handles.get(environmentId)?.suspend();
    return updateEnvironment(environmentId, { state: "suspended" });
  }

  async resume(environmentId: string): Promise<EnvironmentRecord | null> {
    const record = await getEnvironment(environmentId);
    if (!record) throw new HostApiError(`Environment ${environmentId} not found.`, { status: 404, code: "ENVIRONMENT_NOT_FOUND" });
    if (record.state === "destroyed") {
      throw new HostApiError("A destroyed environment cannot be resumed.", { status: 400, code: "ENVIRONMENT_DESTROYED" });
    }
    const handle = this.handles.get(environmentId);
    if (handle) await handle.resume();
    return updateEnvironment(environmentId, { state: handle ? "ready" : record.state === "suspended" ? "suspended" : record.state });
  }

  async destroy(environmentId: string, repoPath: string | null, force = false): Promise<EnvironmentRecord | null> {
    this.cancelIdle(environmentId);
    const record = await getEnvironment(environmentId);
    if (!record) throw new HostApiError(`Environment ${environmentId} not found.`, { status: 404, code: "ENVIRONMENT_NOT_FOUND" });
    if (record.state === "destroyed") return record;
    let handle = this.handles.get(environmentId) ?? null;
    if (!handle && repoPath) {
      handle = await this.registry.get(record.kind).reattach({
        ...(await this.context(record, repoPath)),
        external_id: record.external_id,
        workdir: record.workdir,
      }).catch((error) => (error instanceof EnvironmentUnreachableError ? error.handle : null));
    }
    try {
      await handle?.destroy({ force });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await updateEnvironment(environmentId, { last_error: message });
      throw new HostApiError(message, { status: 409, code: "ENVIRONMENT_DESTROY_REFUSED" });
    }
    this.handles.delete(environmentId);
    return markEnvironmentDestroyed(environmentId);
  }

  /** Suspend after `minutes` with nothing attached; host-checkout kinds never idle out. */
  scheduleIdle(record: EnvironmentRecord): void {
    this.cancelIdle(record.id);
    const minutes = record.spec.idle_suspend_minutes;
    if (!minutes || HOST_KINDS.has(record.kind)) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(record.id);
      void this.suspend(record.id).catch(() => {});
    }, minutes * 60_000);
    timer.unref?.();
    this.idleTimers.set(record.id, timer);
  }

  cancelIdle(environmentId: string): void {
    const timer = this.idleTimers.get(environmentId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(environmentId);
  }
}
