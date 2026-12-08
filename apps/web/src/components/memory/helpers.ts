import type { ConsolidationResult } from "../../lib/sessions.js";

/** Comma- or whitespace-separated tags, lower-cased and de-duplicated. */
export function parseTags(value: string): string[] {
  const seen = new Set<string>();
  for (const raw of value.split(/[,\s]+/)) {
    const tag = raw.trim().toLowerCase().replace(/^#/, "");
    if (tag) seen.add(tag);
  }
  return [...seen];
}

/** "Digest v4 · 3 archived · 1 merged", or what changed when no digest was written. */
export function consolidationSummary(result: Pick<ConsolidationResult, "digest" | "archived" | "merged">): string {
  const parts = [
    result.digest ? `Digest v${result.digest.version}` : "Digest unchanged",
    `${result.archived} archived`,
    `${result.merged} merged`,
  ];
  return parts.join(" · ");
}
