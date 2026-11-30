import type { RateLimiter } from './types.js';

export interface MemoryRateLimiterOptions {
  /** Sustained requests per minute per key. */
  perMinute: number;
  /** Bucket size, i.e. requests allowed at once. Defaults to `perMinute`. */
  burst?: number;
  /** Keys kept before the least recently used ones are dropped. Default 100 000. */
  maxKeys?: number;
  /** @internal clock, for tests */
  now?: () => number;
}

/**
 * In-memory token bucket. Keys are keyed IP hashes by default, so no IP is
 * held here. Each process counts on its own; plug in a shared store through
 * the {@link RateLimiter} interface when you run several instances.
 */
export function memoryRateLimiter(options: MemoryRateLimiterOptions): RateLimiter {
  const { perMinute } = options;
  const burst = options.burst ?? perMinute;
  const maxKeys = options.maxKeys ?? 100_000;
  const now = options.now ?? Date.now;
  if (!(perMinute > 0) || !(burst >= 1)) {
    throw new TypeError('memoryRateLimiter: perMinute and burst must be positive');
  }
  const refillPerMs = perMinute / 60_000;
  const fullAfterMs = burst / refillPerMs;
  const buckets = new Map<string, { tokens: number; at: number }>();

  // The map is in last-use order, so idle buckets sit at the front: drop
  // them, then the least recently used ones while still full. Each key is
  // dropped once, so this is amortised O(1) per request.
  function evict(t: number) {
    for (const [key, bucket] of buckets) {
      if (buckets.size < maxKeys && t - bucket.at < fullAfterMs) break;
      buckets.delete(key);
    }
  }

  return {
    consume(key) {
      const t = now();
      let bucket = buckets.get(key);
      if (bucket) {
        bucket.tokens = Math.min(burst, bucket.tokens + (t - bucket.at) * refillPerMs);
        bucket.at = t;
        // Move to the end to keep the map in last-use order.
        buckets.delete(key);
      } else {
        if (buckets.size >= maxKeys) evict(t);
        bucket = { tokens: burst, at: t };
      }
      buckets.set(key, bucket);
      if (bucket.tokens < 1) return false;
      bucket.tokens -= 1;
      return true;
    },
  };
}
