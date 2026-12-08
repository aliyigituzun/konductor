import type { TokenPermission } from "@konductor/schema";

/** Writes per minute per token on `/agent/v1/*` and `/mcp`, unless configured. */
export const DEFAULT_AGENT_WRITES_PER_MINUTE = 60;
/** Reads are cheaper; they get a proportionally larger bucket. */
const READ_MULTIPLIER = 10;

export type RateVerdict = { allowed: true } | { allowed: false; retry_after_seconds: number };

export interface RateLimiter {
  /** Consume one request for `key`. `permission` decides read versus write bucket. */
  take(key: string, permission: TokenPermission | null): RateVerdict;
}

export function isWritePermission(permission: TokenPermission | null): boolean {
  return Boolean(permission && !permission.endsWith(".read"));
}

type Bucket = { tokens: number; updated: number };

/**
 * In-memory token buckets, one read and one write bucket per key. The host is one
 * process, so memory is the right scope; a restart refills every bucket.
 */
export class TokenBucketLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly writesPerMinute: number;

  constructor(writesPerMinute = DEFAULT_AGENT_WRITES_PER_MINUTE, private readonly now: () => number = Date.now) {
    this.writesPerMinute = writesPerMinute;
  }

  take(key: string, permission: TokenPermission | null): RateVerdict {
    if (this.writesPerMinute <= 0) return { allowed: true };
    const write = isWritePermission(permission);
    const capacity = write ? this.writesPerMinute : this.writesPerMinute * READ_MULTIPLIER;
    const id = `${write ? "w" : "r"}:${key}`;
    const at = this.now();
    const refillPerMs = capacity / 60_000;
    const bucket = this.buckets.get(id) ?? { tokens: capacity, updated: at };
    bucket.tokens = Math.min(capacity, bucket.tokens + (at - bucket.updated) * refillPerMs);
    bucket.updated = at;
    this.buckets.set(id, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true };
    }
    return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerMs / 1000)) };
  }
}

/** `KONDUCTOR_AGENT_RATE_LIMIT` (writes per minute; 0 disables) or the default. */
export function agentRateLimitFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env["KONDUCTOR_AGENT_RATE_LIMIT"] ?? "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_AGENT_WRITES_PER_MINUTE;
}
