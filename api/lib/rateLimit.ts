/**
 * Minimal in-memory fixed-window rate limiter for public, unauthenticated
 * API surfaces (self-service registration).
 *
 * Scope note: the bucket store lives per Worker isolate. Cloudflare may run
 * multiple isolates, so the effective limit is `limit × isolate_count` in
 * the worst case. That is acceptable for abuse mitigation (the goal is
 * slowing down bulk account creation, not exact accounting) and matches the
 * stateless style of the existing mail-queue rate handling. A durable
 * limiter (e.g. Durable Objects) can replace the store later without
 * changing the call sites.
 */

export interface RateLimitOptions {
  /** Maximum requests allowed per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the window resets (for Retry-After). */
  retryAfterSeconds: number;
  remaining: number;
}

interface Bucket {
  windowStart: number;
  count: number;
}

const buckets = new Map<string, Bucket>();

/** Self-service registration: 5 attempts per 10 minutes per IP. */
export const REGISTER_RATE_LIMIT: RateLimitOptions = {
  limit: 5,
  windowMs: 10 * 60 * 1000,
};

export function checkRateLimit(key: string, options: RateLimitOptions, now: number = Date.now()): RateLimitResult {
  const existing = buckets.get(key);
  const windowStart = existing && now - existing.windowStart < options.windowMs ? existing.windowStart : now;
  const count = existing && windowStart === existing.windowStart ? existing.count : 0;

  if (count >= options.limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((windowStart + options.windowMs - now) / 1000)),
      remaining: 0,
    };
  }

  buckets.set(key, { windowStart, count: count + 1 });

  // Opportunistic cleanup: drop expired buckets so the map cannot grow
  // without bound under distributed scan traffic.
  if (buckets.size > 10_000) {
    for (const [bucketKey, bucket] of buckets) {
      if (now - bucket.windowStart >= options.windowMs) {
        buckets.delete(bucketKey);
      }
    }
  }

  return {
    allowed: true,
    retryAfterSeconds: 0,
    remaining: Math.max(0, options.limit - (count + 1)),
  };
}

/** Test helper — clears all buckets. */
export function resetRateLimits(): void {
  buckets.clear();
}

/**
 * Resolves a best-effort client IP for rate-limit keying. Cloudflare sets
 * CF-Connecting-IP on every request to a Worker; x-forwarded-for is the
 * fallback for non-Cloudflare deployments (Docker/self-hosted behind a
 * proxy). Requests with neither are keyed under a shared bucket.
 */
export function getClientIp(headerGetter: (name: string) => string | undefined): string {
  const cfIp = headerGetter('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;

  const forwarded = headerGetter('x-forwarded-for')?.trim();
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }

  return 'unknown';
}
