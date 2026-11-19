// Links to the private images people attached to registration forms, for hosts and admins.

import type { Request } from 'express';
import { formImageKeys, type BookingFormAnswers } from './eventForms.js';
import { publicApiBase } from './serialize.js';
import { privateFormImageUrl } from './storage.js';

/** The API address a browser can reach, for images kept on this server's disk. */
export const apiBaseFor = (req: Request) => publicApiBase() || `${req.protocol}://${req.get('host')}`;

/** key -> link that works for `seconds`, for every image in these stored answers. */
export async function formFileUrls(
  stored: Array<string | BookingFormAnswers | null>,
  apiBase: string,
  seconds = 60 * 60,
): Promise<Record<string, string>> {
  const keys = new Set(
    stored.flatMap((s) => formImageKeys(typeof s === 'string' ? (JSON.parse(s) as BookingFormAnswers) : s)),
  );
  const out: Record<string, string> = {};
  await Promise.all(
    [...keys].map(async (key) => {
      const url = await privateFormImageUrl(key, apiBase, seconds);
      if (url) out[key] = url;
    }),
  );
  return out;
}
