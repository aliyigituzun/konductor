import { z } from "zod";

/** `organisation` is reserved; only `project` memory is implemented. */
export const MemoryScopeSchema = z.enum(["project", "organisation"]);
export const MemoryKindSchema = z.enum(["fact", "convention", "decision", "gotcha", "preference"]);
export const MemoryStatusSchema = z.enum(["active", "superseded", "archived"]);

export const MemorySourceSchema = z.object({
  session_id: z.string().nullable().default(null),
  run_id: z.string().nullable().default(null),
  /** Dashboard user, access-token identity, or "konductor" for consolidation. */
  author: z.string().nullable().default(null),
  /** The member the write is attributed to: the person, or the person an agent acts for. */
  author_user_id: z.string().nullable().default(null),
});

export const MemoryEntrySchema = z.object({
  id: z.string(),
  scope: MemoryScopeSchema.default("project"),
  project_id: z.string(),
  kind: MemoryKindSchema,
  title: z.string().min(1).max(200),
  body: z.string().max(8000),
  tags: z.array(z.string()).default([]),
  source: MemorySourceSchema.default({}),
  /** 0..1, how sure the writer was. Consolidation may adjust it. */
  confidence: z.number().min(0).max(1).default(0.7),
  /** Pinned entries always reach the brief and are never consolidated. */
  pinned: z.boolean().default(false),
  status: MemoryStatusSchema.default("active"),
  /** Entries this one replaces; they move to `superseded`. */
  supersedes: z.array(z.string()).default([]),
  /** Archive automatically after this time; null keeps it. */
  expires_at: z.string().datetime().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  last_used_at: z.string().datetime().nullable().default(null),
});

export const MemoryWriteSchema = z.object({
  /** Present to update an existing entry. */
  id: z.string().optional(),
  kind: MemoryKindSchema,
  title: z.string().min(1).max(200),
  body: z.string().max(8000),
  tags: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1).optional(),
  supersedes: z.array(z.string()).default([]),
  expires_at: z.string().datetime().nullable().optional(),
});

export const MemorySearchSchema = z.object({
  query: z.string().default(""),
  kinds: z.array(MemoryKindSchema).default([]),
  tags: z.array(z.string()).default([]),
  include_inactive: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(20),
});

export const MemoryDigestSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  version: z.number().int().positive(),
  /** Markdown, size-capped, injected into every brief. */
  body: z.string(),
  entry_ids: z.array(z.string()),
  /** Consolidation session that produced it; null for the deterministic pass. */
  session_id: z.string().nullable().default(null),
  created_at: z.string().datetime(),
});

export const MemorySettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /** Cron-like cadence in hours between consolidations. */
  consolidate_every_hours: z.number().int().positive().default(24),
  /** Also consolidate once this many entries were written since the last run. */
  consolidate_after_writes: z.number().int().positive().default(25),
  /** Agent profile used for the model pass; null runs only the deterministic pass. */
  consolidation_profile_id: z.string().nullable().default(null),
  digest_max_chars: z.number().int().positive().default(6000),
});

export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export type MemoryKind = z.infer<typeof MemoryKindSchema>;
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;
export type MemorySource = z.infer<typeof MemorySourceSchema>;
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;
export type MemoryWrite = z.infer<typeof MemoryWriteSchema>;
export type MemorySearch = z.infer<typeof MemorySearchSchema>;
export type MemoryDigest = z.infer<typeof MemoryDigestSchema>;
export type MemorySettings = z.infer<typeof MemorySettingsSchema>;
