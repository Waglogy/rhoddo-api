// Limits how often one IP address can call a route, e.g. so a script can't send thousands of
// SMS codes to different numbers (we pay for each one) or guess passwords across many accounts.
//
// Counts are kept in memory, like lib/loginThrottle.ts: they reset when the API restarts and
// aren't shared between servers, which is fine while there is one API server.
//
// Limits are generous on purpose. Mobile networks in India put many people behind one IP
// address, so a tight limit would block real users. It relies on 'trust proxy' (index.ts)
// so req.ip is the user's address and not the proxy's, and on lib/clientIp.ts for the
// website, which calls the API from its own server.

import type { Request, Response, NextFunction } from 'express';
import { HttpError } from './errors.js';
import { clientIp } from './clientIp.js';

type Window = { count: number; resetAt: number };
const buckets = new Map<string, Window>();

// Forget finished windows now and then so the map doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, w] of buckets) if (w.resetAt <= now) buckets.delete(key);
}, 10 * 60 * 1000).unref();

/**
 * Middleware allowing `max` calls in each `windowMs`, counted under `name`: per IP, or per
 * whatever `keyOf` returns (e.g. the signed-in account).
 */
export function rateLimit(
  name: string,
  max: number,
  windowMs: number,
  keyOf: (req: Request) => string | null | undefined = clientIp,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${name}:${keyOf(req) ?? 'unknown'}`;
    const now = Date.now();
    let w = buckets.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + windowMs };
      buckets.set(key, w);
    }
    w.count += 1;
    if (w.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((w.resetAt - now) / 1000)));
      return next(new HttpError(429, 'Too many requests. Please try again later.'));
    }
    next();
  };
}
