import type { Context, Next } from "hono";

export interface RateLimitOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly maxKeys?: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export function createInMemoryRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();
  const maxKeys = options.maxKeys ?? 10_000;

  return async function rateLimitMiddleware(
    c: Context,
    next: Next,
  ): Promise<Response | void> {
    const now = Date.now();
    const key =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
      c.req.header("x-real-ip") ??
      "local";

    const existing = buckets.get(key);
    if (existing === undefined || existing.resetAt <= now) {
      if (buckets.size >= maxKeys) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      await next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.resetAt - now) / 1000),
      );
      c.header("Retry-After", String(retryAfterSeconds));
      return c.json(
        {
          error: "rate_limited",
          message: "Too many requests",
          retryAfterSeconds,
        },
        429,
      );
    }

    existing.count += 1;
    await next();
  };
}
