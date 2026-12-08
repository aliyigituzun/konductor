import { existsSync } from "node:fs";
import type { MemoryDigest, MemoryEntry, MemoryKind, MemorySettings } from "@konductor/schema";
import { MemorySettingsSchema } from "@konductor/schema";
import {
  countWritesSince,
  createAccessToken,
  expireMemory,
  latestDigest,
  listMemory,
  mergeExactDuplicates,
  readConfig,
  readRegistry,
  revokeAccessToken,
  writeDigest,
} from "@konductor/store";
import { CONSOLIDATION_PROFILE_ID } from "@konductor/mcp";
import { HostApiError } from "../errors.js";
import type { SessionSupervisor } from "../sessions/supervisor.js";

export type ConsolidationResult = {
  digest: MemoryDigest | null;
  archived: number;
  merged: number;
  session_id: string | null;
};

const KIND_ORDER: MemoryKind[] = ["convention", "decision", "gotcha", "fact", "preference"];
const KIND_TITLES: Record<MemoryKind, string> = {
  convention: "Conventions",
  decision: "Decisions",
  gotcha: "Gotchas",
  fact: "Facts",
  preference: "Preferences",
};

function line(entry: MemoryEntry): string {
  return `- ${entry.title}: ${entry.body.replace(/\s+/g, " ").trim()}`;
}

/**
 * The deterministic digest: pinned entries first, then active entries grouped by
 * kind, each group ordered by confidence then recency, cut off at `maxChars`.
 * Returns the body and the ids it covers.
 */
export function deterministicDigest(entries: MemoryEntry[], maxChars: number): { body: string; entry_ids: string[] } {
  const active = entries.filter((entry) => entry.status === "active");
  const pinned = active.filter((entry) => entry.pinned);
  const rest = active.filter((entry) => !entry.pinned);
  const rank = (a: MemoryEntry, b: MemoryEntry) =>
    b.confidence - a.confidence || b.updated_at.localeCompare(a.updated_at);
  const sections: Array<{ title: string; entries: MemoryEntry[] }> = [];
  if (pinned.length) sections.push({ title: "Pinned", entries: [...pinned].sort(rank) });
  for (const kind of KIND_ORDER) {
    const group = rest.filter((entry) => entry.kind === kind).sort(rank);
    if (group.length) sections.push({ title: KIND_TITLES[kind], entries: group });
  }
  const lines: string[] = [];
  const ids: string[] = [];
  let used = 0;
  outer: for (const section of sections) {
    const heading = `### ${section.title}`;
    let headed = false;
    for (const entry of section.entries) {
      const text = line(entry);
      const cost = text.length + 1 + (headed ? 0 : heading.length + 2);
      if (used + cost > maxChars) break outer;
      if (!headed) {
        if (lines.length) lines.push("");
        lines.push(heading);
        headed = true;
      }
      lines.push(text);
      ids.push(entry.id);
      used += cost;
    }
  }
  return { body: lines.join("\n"), entry_ids: ids };
}

function consolidationPrompt(settings: MemorySettings): string {
  return [
    "You are Konductor's memory consolidation pass for this project. Do not edit files or run commands; only use the memory tools.",
    "",
    "1. Call memory_search with no query (and include_inactive false) to list the active entries; page with more searches by kind if needed.",
    "2. Where entries overlap or contradict, write one clear entry with memory_write that lists the older ids in `supersedes`. Never touch pinned entries. Never delete anything.",
    "3. Archive entries that are clearly obsolete with memory_forget.",
    `4. Finally call memory_write_digest once, with a Markdown digest (at most ${settings.digest_max_chars} characters) of what future agents most need to know, grouped by kind, and the ids of the entries it covers.`,
    "",
    "Then stop.",
  ].join("\n");
}

/** Keeps project memory tidy: on a schedule, after a burst of writes, or on demand. */
export class MemoryConsolidator {
  private readonly running = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly supervisor: SessionSupervisor | null) {}

  start(intervalMs = 10 * 60 * 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One scheduler pass over every registered project. */
  async tick(now: Date = new Date()): Promise<void> {
    const registry = await readRegistry().catch(() => null);
    for (const entry of registry?.projects ?? []) {
      if (!existsSync(entry.repo_path)) continue;
      try {
        const settings = await this.settings(entry.repo_path);
        if (!settings.enabled) continue;
        if (await this.due(entry.id, settings, now)) await this.consolidate(entry.id, entry.repo_path, "schedule");
      } catch (error) {
        process.stderr.write(`[konductor host] memory consolidation for ${entry.id} failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }

  private async settings(repoPath: string): Promise<MemorySettings> {
    const config = await readConfig(repoPath).catch(() => null);
    return MemorySettingsSchema.parse(config?.memory ?? {});
  }

  /** Due when the cadence elapsed or enough writes piled up since the last digest. */
  async due(projectId: string, settings: MemorySettings, now: Date = new Date()): Promise<boolean> {
    const last = await latestDigest(projectId);
    const since = last?.created_at ?? new Date(0).toISOString();
    const writes = await countWritesSince(projectId, since);
    if (writes === 0) return false;
    if (writes >= settings.consolidate_after_writes) return true;
    return now.getTime() - Date.parse(since) >= settings.consolidate_every_hours * 3600_000;
  }

  /**
   * Expire and merge exact duplicates, then either launch the model pass (when a
   * consolidation profile is configured and a supervisor is available) or write the
   * deterministic digest. Never deletes and never touches pinned entries.
   */
  async consolidate(projectId: string, repoPath: string, reason: "schedule" | "manual" = "manual"): Promise<ConsolidationResult> {
    if (this.running.has(projectId)) {
      throw new HostApiError("A consolidation is already running for this project.", { status: 409, code: "CONSOLIDATION_RUNNING" });
    }
    this.running.add(projectId);
    let keepRunning = false;
    try {
      const settings = await this.settings(repoPath);
      const archived = (await expireMemory(projectId)).length;
      const merged = (await mergeExactDuplicates(projectId)).length;
      if (settings.consolidation_profile_id && this.supervisor) {
        try {
          const sessionId = await this.launchModelPass(projectId, settings, () => this.running.delete(projectId));
          keepRunning = true;
          return { digest: null, archived, merged, session_id: sessionId };
        } catch (error) {
          process.stderr.write(`[konductor host] memory consolidation session for ${projectId} could not start (${error instanceof Error ? error.message : String(error)}); writing the deterministic digest.\n`);
        }
      }
      const entries = await listMemory(projectId, { status: "active" });
      const { body, entry_ids } = deterministicDigest(entries, settings.digest_max_chars);
      const previous = await latestDigest(projectId);
      // A scheduled pass with nothing new does not mint a new version.
      if (reason === "schedule" && previous && previous.body === body) {
        return { digest: previous, archived, merged, session_id: null };
      }
      const digest = await writeDigest(projectId, body, entry_ids, null);
      return { digest, archived, merged, session_id: null };
    } finally {
      if (!keepRunning) this.running.delete(projectId);
    }
  }

  /**
   * The model pass runs as a Konductor-owned session with a short-lived identity
   * that may only read and write memory; any other tool request is denied.
   */
  private async launchModelPass(projectId: string, settings: MemorySettings, done: () => void): Promise<string> {
    const issued = await createAccessToken({
      kind: "internal",
      name: `Memory consolidation (${projectId})`,
      agent_profile_id: CONSOLIDATION_PROFILE_ID,
      grants: [{ project_id: projectId, role: "custom", permissions: ["project.read", "memory.read", "memory.write", "memory.manage"] }],
      created_by: "konductor-host",
      expires_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    });
    const revoke = async () => {
      await revokeAccessToken(issued.record.id, { revoked_by: "konductor-host", reason: "consolidation finished" }).catch(() => {});
      done();
    };
    try {
      const { session } = await this.supervisor!.launch(projectId, {
        profile_id: settings.consolidation_profile_id!,
        prompt: "Consolidate project memory.",
        title: "Memory consolidation",
        visibility: "project",
        environment_kind: "local",
        source: "dashboard",
      }, {
        identity: { token: issued.token, profileId: CONSOLIDATION_PROFILE_ID },
        brief: consolidationPrompt(settings),
        permissionMode: "ask",
        autoPermission: (request) => isMemoryTool(request.tool_name) ? "allow" : "deny",
        onEnded: revoke,
      });
      return session.id;
    } catch (error) {
      await revoke();
      throw error;
    }
  }
}

/** Konductor's memory tools as a harness names them (`mcp__konductor__memory_search`, ...). */
export function isMemoryTool(name: string | null): boolean {
  if (!name) return false;
  return /(^|__)memory_(search|get|write|forget|write_digest)$/.test(name);
}
