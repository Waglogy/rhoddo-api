// The IP address of the person behind a request.
//
// The app calls the API directly, so that is req.ip (read through 'trust proxy', see index.ts).
// The website calls the API from its own server, so req.ip would be the website server for
// every visitor, and all of them would share one rate limit (lib/rateLimit.ts). The website
// therefore passes the visitor's IP in X-Rhoddo-Client-IP, together with a shared secret,
// WEB_PROXY_KEY, set on both the API and the website. Without the right key the header is
// ignored, so nobody else can choose the IP their requests are counted under.

import { timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import type { Request } from 'express';

const WEB_PROXY_KEY = process.env.WEB_PROXY_KEY?.trim() || '';

function fromWebsite(req: Request): boolean {
  if (!WEB_PROXY_KEY) return false;
  const given = req.header('x-rhoddo-web-key');
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(WEB_PROXY_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function clientIp(req: Request): string | null {
  if (fromWebsite(req)) {
    const forwarded = req.header('x-rhoddo-client-ip')?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  return req.ip || null;
}
