import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Minimal in-memory sliding-window rate limiter. Deliberately per-instance:
 * the portal runs as a single Node process (rule: no new infrastructure).
 * Buckets self-expire on the window sweep below.
 */

type Bucket = number[];

const buckets = new Map<string, Bucket>();
const liveWindows = new Set<number>();

function sweep() {
  const now = Date.now();
  for (const [key, hits] of buckets) {
    const alive = hits.filter((t) => now - t < Math.max(...liveWindows, 60_000));
    if (alive.length === 0) buckets.delete(key);
    else buckets.set(key, alive);
  }
}

const sweeper = setInterval(sweep, 60_000);
sweeper.unref?.();

export function ipOf(req: Request): string {
  // Express sets req.ip from the trust-proxy setting (see index.ts); fall
  // back to the socket address so direct deployments behave identically.
  return req.ip ?? req.socket.remoteAddress ?? "unknown";
}

export type RateLimitOptions = {
  /** Logical bucket name, e.g. "login" — keeps keys distinct per endpoint. */
  name: string;
  windowMs: number;
  max: number;
  keyBy: (req: Request) => string;
};

export function rateLimit(opts: RateLimitOptions): RequestHandler {
  liveWindows.add(opts.windowMs);
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${opts.name}:${opts.keyBy(req)}`;
    const hits = (buckets.get(key) ?? []).filter((t) => now - t < opts.windowMs);
    if (hits.length >= opts.max) {
      const retryAfterSec = Math.ceil((opts.windowMs - (now - hits[0])) / 1000);
      res.setHeader("Retry-After", String(Math.max(1, retryAfterSec)));
      res.status(429).json({ error: "too many requests" });
      return;
    }
    hits.push(now);
    buckets.set(key, hits);
    next();
  };
}

/** Test isolation only. */
export function resetRateLimits(): void {
  buckets.clear();
}
