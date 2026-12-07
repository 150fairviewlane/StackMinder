// Simple in-memory rate limits (fixed one-minute windows).
//
// StackMinder runs as one process on Replit, so memory is enough. If it is
// ever scaled to several instances, each instance counts separately, which
// only makes the limits looser, never stricter.

import type { NextFunction, Request, Response } from 'express';

export interface Limit {
  /** Requests allowed per window. */
  max: number;
  /** Window length in milliseconds (default one minute). */
  windowMs?: number;
}

export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Count one hit. Returns seconds to wait if over the limit, else 0. */
  hit(key: string, limit: Limit): number {
    const t = this.now();
    const windowMs = limit.windowMs ?? 60_000;
    let e = this.hits.get(key);
    if (!e || e.resetAt <= t) {
      e = { count: 0, resetAt: t + windowMs };
      this.hits.set(key, e);
    }
    e.count++;
    if (this.hits.size > 50_000) this.sweep(t);
    return e.count > limit.max ? Math.max(1, Math.ceil((e.resetAt - t) / 1000)) : 0;
  }

  private sweep(t: number) {
    for (const [k, e] of this.hits) if (e.resetAt <= t) this.hits.delete(k);
  }
}

export function tooMany(res: Response, retryAfter: number, message = 'Too many requests. Please wait a moment and try again.') {
  res.status(429).set('Retry-After', String(retryAfter)).json({ error: message });
}

/** Express middleware limiting by a key taken from the request. */
export function limitBy(limiter: RateLimiter, name: string, limit: Limit, keyOf: (req: Request) => string | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    const k = keyOf(req);
    if (!k) return next();
    const wait = limiter.hit(`${name}:${k}`, limit);
    if (wait) return tooMany(res, wait);
    next();
  };
}

/** Default limits. Generous for real use, tight enough to stop abuse and runaway agents. */
export const LIMITS = {
  /** Any request to /mcp from one IP address. */
  mcpPerIp: { max: 600 },
  /** Failed key checks from one IP address (stops key guessing). */
  mcpAuthFailuresPerIp: { max: 20 },
  /** MCP calls with one access key (a runaway agent loop hits this). */
  mcpPerKey: { max: 120 },
  /** Dashboard API calls per signed-in user. */
  apiPerUser: { max: 300 },
  /** Dashboard API calls per IP before sign-in is checked. */
  apiPerIp: { max: 600 },
  /** Imports and pushes per user (each one calls GitHub/Lovable/Sentry/AI). */
  heavyPerUser: { max: 10 },
  /** OAuth callbacks, webhooks and cron per IP. */
  publicPerIp: { max: 60 },
} satisfies Record<string, Limit>;
