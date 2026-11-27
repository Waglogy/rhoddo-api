import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { serializeEvent } from '../lib/serialize.js';
import { notFound } from '../lib/errors.js';
import { eventHasEnded } from '../lib/eventRules.js';
import { PUBLIC_EVENT, attendeesByEvent } from '../lib/publicEvents.js';

export const eventsRouter = Router();

/** Loaded with every public event. */
const EVENT_DETAILS = { tiers: true, venue: true } satisfies Prisma.EventInclude;

/**
 * Events an admin chose to show first, then the rest by date (soonest first), then past
 * events (most recent first). Expects events already sorted by date, oldest first.
 * Past events never hold the top spot.
 */
function sortForDisplay<T extends { date: Date; endDate: Date | null; showFirstRank: number | null }>(events: T[]): T[] {
  const PAST = 2;
  const group = (e: T) => (eventHasEnded(e.date, e.endDate) ? PAST : e.showFirstRank !== null ? 0 : 1);
  return events
    .map((e, index) => ({ e, index, g: group(e) }))
    .sort((a, b) => {
      if (a.g !== b.g) return a.g - b.g;
      if (a.g === PAST) return b.index - a.index;
      return (b.e.showFirstRank ?? 0) - (a.e.showFirstRank ?? 0) || a.index - b.index;
    })
    .map(({ e }) => e);
}

// GET /events — list with optional filters
eventsRouter.get('/', async (req, res, next) => {
  try {
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const district = typeof req.query.district === 'string' ? req.query.district : undefined;
    // Case doesn't matter: "music" finds "Music Festival".
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const contains = (text: string) => ({ contains: text, mode: 'insensitive' as const });

    const where: Prisma.EventWhereInput = {
      ...PUBLIC_EVENT,
      ...(category && { category }),
      ...(district && { district }),
      ...(q && { OR: [{ title: contains(q) }, { tagline: contains(q) }, { hostName: contains(q) }] }),
    };

    const events = await prisma.event.findMany({ where, include: EVENT_DETAILS, orderBy: { date: 'asc' } });
    const attendees = await attendeesByEvent(events.map((e) => e.id));
    res.json({
      events: sortForDisplay(events).map((e) => serializeEvent({ ...e, attendees: attendees.get(e.id) ?? 0 })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /events/featured — the first event people can still book: not finished (one already
// under way counts), registration still open, and at least one tier with places left.
eventsRouter.get('/featured', async (_req, res, next) => {
  try {
    const now = new Date();
    const event = await prisma.event.findFirst({
      where: {
        ...PUBLIC_EVENT,
        AND: [
          { OR: [{ date: { gte: now } }, { endDate: { gte: now } }] },
          { OR: [{ registrationClosesAt: null }, { registrationClosesAt: { gt: now } }] },
        ],
        tiers: { some: { sold: { lt: prisma.ticketTier.fields.capacity } } },
      },
      orderBy: [{ showFirstRank: { sort: 'desc', nulls: 'last' } }, { date: 'asc' }],
      include: EVENT_DETAILS,
    });
    if (!event) {
      res.json({ event: null });
      return;
    }
    const attendees = await attendeesByEvent([event.id]);
    res.json({ event: serializeEvent({ ...event, attendees: attendees.get(event.id) ?? 0 }) });
  } catch (err) {
    next(err);
  }
});

// GET /events/by-slug/:slug — single event by its short link name (rhoddo.com/r/<slug>)
eventsRouter.get('/by-slug/:slug', async (req, res, next) => {
  try {
    res.json({ event: await loadVisibleEvent({ slug: String(req.params.slug).toLowerCase() }) });
  } catch (err) {
    next(err);
  }
});

// GET /events/:id — single event
eventsRouter.get('/:id', async (req, res, next) => {
  try {
    res.json({ event: await loadVisibleEvent({ id: String(req.params.id) }) });
  } catch (err) {
    next(err);
  }
});

async function loadVisibleEvent(where: { id: string } | { slug: string }) {
  // An event the public may not see (paused, not reviewed, host suspended) is treated
  // exactly like a missing one: a saved or deep-linked id must not show it.
  const event = await prisma.event.findFirst({
    where: { ...where, ...PUBLIC_EVENT },
    include: { ...EVENT_DETAILS, form: true },
  });
  if (!event) throw notFound('Event not found');
  const attendees = await attendeesByEvent([event.id]);
  return serializeEvent({ ...event, attendees: attendees.get(event.id) ?? 0 });
}
