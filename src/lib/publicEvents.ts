// Which events buyers may see, and how many people are going. Used by every place that
// shows events to the public: the catalogue (routes/events.ts), saved events and the
// home-screen promo slides, so they always agree.

import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';

/**
 * What the public may see: live, passed Rhoddo's review, and run by a host who isn't
 * suspended or pending (admin-owned events have no host). Booking checks the same things
 * again (lib/bookingFlow.ts), so this only decides what is shown.
 */
export const PUBLIC_EVENT = {
  published: true,
  reviewStatus: 'approved',
  venue: { OR: [{ organizerId: null }, { organizer: { status: 'approved' } }] },
} satisfies Prisma.EventWhereInput;

/**
 * People attending each event (tickets in confirmed bookings), added up by the database
 * in one query instead of loading every booking.
 */
export async function attendeesByEvent(eventIds: string[]): Promise<Map<string, number>> {
  if (eventIds.length === 0) return new Map();
  const rows = await prisma.booking.groupBy({
    by: ['eventId'],
    where: { eventId: { in: eventIds }, status: 'confirmed' },
    _sum: { qty: true },
  });
  return new Map(rows.map((r) => [r.eventId, r._sum.qty ?? 0]));
}
