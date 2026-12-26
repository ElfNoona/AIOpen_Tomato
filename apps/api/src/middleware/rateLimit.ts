import type { NextFunction, Request, Response } from 'express';
import { AppError, ERROR_CODES } from '@tomato/shared';

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  keyGenerator?: (req: Request) => string;
}

const BYPASSED_PATH_PREFIXES = ['/health', '/api/eval', '/api/payments/webhook'];

function isBypassedPath(req: Request): boolean {
  const path = req.originalUrl.split('?')[0] ?? req.path;
  return BYPASSED_PATH_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/**
 * Lightweight fixed-window in-memory rate limiter for auth and AI support routes.
 * Explicitly bypasses /health, /api/eval/*, /api/payments/webhook, and NODE_ENV === 'test'
 * so high-throughput simulator bursts and eval runs are never throttled.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, RateLimitBucket>();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (process.env.NODE_ENV === 'test' || isBypassedPath(req)) {
      next();
      return;
    }

    const now = Date.now();
    const actor = options.keyGenerator
      ? options.keyGenerator(req)
      : (req.user?.id ?? req.ip ?? 'anonymous');
    const key = `${options.keyPrefix ?? 'rl'}:${actor}`;
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      // Periodic prune to prevent unbounded memory growth
      if (buckets.size > 10_000) {
        for (const [k, v] of buckets.entries()) {
          if (v.resetAt <= now) buckets.delete(k);
        }
      }
      next();
      return;
    }

    existing.count += 1;
    if (existing.count > options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      throw new AppError(
        429,
        ERROR_CODES.RATE_LIMITED,
        'Too many requests; please retry shortly',
        { retry_after_seconds: retryAfterSeconds },
      );
    }

    next();
  };
}

