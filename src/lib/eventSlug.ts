// Short link names for events, so a host can share rhoddo.com/r/gangtok-half-marathon
// instead of an id. Every new event gets one from its title, and hosts can change it.

import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { badRequest, conflict } from './errors.js';

export const SLUG_MIN = 3;
export const SLUG_MAX = 60;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type Db = Prisma.TransactionClient | typeof prisma;

/** Lowercase words joined by dashes: "Gangtok Half Marathon 2026!" → "gangtok-half-marathon-2026". */
export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
}

/** Checks a link name a host typed, and returns it cleaned up. */
export function cleanSlugInput(raw: string): string {
  const slug = slugify(raw);
  if (slug.length < SLUG_MIN) throw badRequest(`The link name needs at least ${SLUG_MIN} letters or numbers`);
  if (!SLUG_RE.test(slug)) throw badRequest('Use only letters, numbers and dashes in the link name');
  return slug;
}

/** Throws when another event already uses this link name. */
export async function assertSlugFree(db: Db, slug: string, eventId?: string) {
  const taken = await db.event.findUnique({ where: { slug }, select: { id: true } });
  if (taken && taken.id !== eventId) {
    throw conflict('Another event already uses this link name. Try adding the year or town.');
  }
}

/** A free link name based on the title, adding -2, -3 and so on when it's taken. */
export async function uniqueSlugFromTitle(db: Db, title: string): Promise<string> {
  let base = slugify(title);
  if (base.length < SLUG_MIN) base = 'event';
  base = base.slice(0, SLUG_MAX - 4).replace(/-+$/, '');
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const taken = await db.event.findUnique({ where: { slug: candidate }, select: { id: true } });
    if (!taken) return candidate;
  }
  // Practically unreachable, but never fail an event save over a link name.
  return `${base}-${Date.now().toString(36)}`;
}
