import { Router } from 'express';
import { prisma } from '../db.js';
import { serializeVenue, serializeEvent } from '../lib/serialize.js';
import { notFound } from '../lib/errors.js';
import { PUBLIC_EVENT, attendeesByEvent } from '../lib/publicEvents.js';

export const venuesRouter = Router();

// Venues have no published flag, so a host's venues stay private until the host
// is approved. Venues with no host are Rhoddo's own.
const PUBLIC_VENUE = {
  OR: [{ organizerId: null }, { organizer: { status: 'approved' } }],
};

venuesRouter.get('/', async (_req, res, next) => {
  try {
    const venues = await prisma.venue.findMany({ where: PUBLIC_VENUE, orderBy: { name: 'asc' } });
    res.json({ venues: venues.map(serializeVenue) });
  } catch (err) {
    next(err);
  }
});

venuesRouter.get('/:id', async (req, res, next) => {
  try {
    const venue = await prisma.venue.findFirst({
      where: { id: String(req.params.id), ...PUBLIC_VENUE },
      include: {
        events: {
          // Same rule as the catalogue (lib/publicEvents.ts), not just "published".
          where: PUBLIC_EVENT,
          include: { tiers: true },
          orderBy: { date: 'asc' },
        },
      },
    });
    if (!venue) throw notFound('Venue not found');
    const attendees = await attendeesByEvent(venue.events.map((e) => e.id));
    res.json({
      venue: serializeVenue(venue),
      events: venue.events.map((e) => serializeEvent({ ...e, attendees: attendees.get(e.id) ?? 0 })),
    });
  } catch (err) {
    next(err);
  }
});
