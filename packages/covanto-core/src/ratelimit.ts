/**
 * Token-bucket rate limiting, as a pure function over stored state. Used per
 * API key, per checkout session and per client address, so quote scraping,
 * session spraying and brute force against tokens run out of room fast.
 */

export type Bucket = { tokens: number; updatedAt: number };

export type Limit = {
  /** Requests allowed in a burst. */
  burst: number;
  /** Tokens added back per second. */
  perSecond: number;
};

export type Take = { allowed: boolean; bucket: Bucket; retryAfterMs: number };

export function take(bucket: Bucket | undefined, limit: Limit, nowMs: number, cost = 1): Take {
  if (limit.burst <= 0 || limit.perSecond <= 0 || cost <= 0) throw new RangeError("invalid limit");
  const prev = bucket ?? { tokens: limit.burst, updatedAt: nowMs };
  const elapsed = Math.max(0, nowMs - prev.updatedAt) / 1000;
  const tokens = Math.min(limit.burst, prev.tokens + elapsed * limit.perSecond);
  if (tokens >= cost) return { allowed: true, bucket: { tokens: tokens - cost, updatedAt: nowMs }, retryAfterMs: 0 };
  return { allowed: false, bucket: { tokens, updatedAt: nowMs }, retryAfterMs: Math.ceil(((cost - tokens) / limit.perSecond) * 1000) };
}

export const LIMITS = Object.freeze({
  createSession: { burst: 50, perSecond: 5 } satisfies Limit,
  quote: { burst: 20, perSecond: 1 } satisfies Limit,
  checkoutRead: { burst: 60, perSecond: 2 } satisfies Limit,
  tokenCheck: { burst: 5, perSecond: 0.2 } satisfies Limit,
});
