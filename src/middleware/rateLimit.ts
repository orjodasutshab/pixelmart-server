import type { Request, Response, NextFunction } from 'express';

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  message: string;
  maxBuckets?: number;
  keyFn?: (req: Request) => string;
  skipFn?: (req: Request) => boolean;
}

/**
 * Lightweight, zero-dependency in-memory sliding window rate limiter.
 * Periodically prunes expired buckets and caps total tracked keys to avoid memory exhaustion.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const { windowMs, max, message, maxBuckets = 10_000, keyFn, skipFn } = options;
  const hits = new Map<string, number[]>();
  let lastPrune = Date.now();

  const prune = (now: number) => {
    if (now - lastPrune < Math.max(60_000, windowMs)) return;
    lastPrune = now;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) hits.delete(key);
      else hits.set(key, fresh);
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    if (skipFn?.(req)) {
      next();
      return;
    }
    const now = Date.now();
    prune(now);
    const key = keyFn ? keyFn(req) : req.ip || req.socket.remoteAddress || 'unknown';
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);

    if (recent.length >= max) {
      const resetEpochSec = Math.ceil((recent[0] + windowMs) / 1000);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', '0');
      res.setHeader('RateLimit-Reset', String(resetEpochSec));
      res.status(429).json({ error: message });
      return;
    }

    if (!hits.has(key) && hits.size >= maxBuckets) {
      const oldestKey = hits.keys().next().value;
      if (oldestKey !== undefined) hits.delete(oldestKey);
    }
    recent.push(now);
    hits.set(key, recent);

    const remaining = Math.max(0, max - recent.length);
    const resetEpochSec = Math.ceil((recent[0] + windowMs) / 1000);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetEpochSec));
    next();
  };
}
