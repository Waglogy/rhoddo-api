import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireOrganizer } from '../middleware/auth.js';
import { badRequest, forbidden, HttpError, notFound } from '../lib/errors.js';
import { sendPushToUser } from '../lib/push.js';

export const ticketsRouter = Router();

// All routes in this file require an organizer JWT.
ticketsRouter.use(requireOrganizer);

// ---------- POST /tickets/checkin ----------
//
// Body: { code: string, eventId: string }
//
// Flow:
//   1. Load ticket → booking → event → venue → organizer.
//   2. Reject unknown code.
//   3. Reject if the scanning organizer doesn't own the ticket's event (null organizerId =
//      platform-owned venue, which hosts can't scan). Checked first, so another host's
//      ticket reveals nothing about that host's event.
//   4. Reject wrong-event scans (protects against using last year's ticket).
//   5. Reject cancelled/refunded bookings.
//   6. Reject duplicate check-ins — return the original timestamp so the
//      gate UI can show "already used at 19:42".
//   7. Flip checkedIn + record timestamp + organizerId in one database step that only
//      succeeds if the ticket wasn't checked in yet, so two gates scanning the same
//      ticket at the same moment can't both let someone in.
//   8. Return a rich success payload for the scanner UI.
//
// The scanner UI *never* decides validity — this endpoint does. All it
// does is display whatever comes back.

const checkinSchema = z.object({
  code: z.string().min(4).max(64),
  eventId: z.string().min(1),
});

type CheckinReason =
  | 'invalid_code'
  | 'wrong_event'
  | 'not_your_event'
  | 'cancelled_or_refunded'
  | 'already_checked_in';

/** "7:12 pm", or "5 Dec, 7:12 pm" if not today: in India time, as gate staff read it. */
function gateTime(at: Date): string {
  const tz = 'Asia/Kolkata';
  const day = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: tz });
  const time = at.toLocaleTimeString('en-IN', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  return day(at) === day(new Date()) ? time : `${at.toLocaleDateString('en-IN', { timeZone: tz, day: 'numeric', month: 'short' })}, ${time}`;
}

function fail(status: number, reason: CheckinReason, message: string, extra: Record<string, unknown> = {}) {
  const err = new HttpError(status, message);
  (err as any).reason = reason;
  (err as any).extra = extra;
  return err;
}

ticketsRouter.post('/checkin', async (req, res, next) => {
  try {
    const parsed = checkinSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');

    const { code, eventId } = parsed.data;
    const organizerId = req.auth!.sub;

    const ticket = await prisma.ticket.findUnique({
      where: { code },
      include: {
        tier: true,
        booking: {
          include: {
            event: { include: { venue: true } },
            user: { select: { id: true, name: true, phone: true } },
            // Same order as the guest list. A booking's tickets are all created at once, so
            // they share createdAt and the id decides, or "pass 1 of 2" could change per scan.
            tickets: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
          },
        },
      },
    });

    if (!ticket) throw fail(404, 'invalid_code', 'Not a valid Rhoddo ticket');

    const booking = ticket.booking;
    const event = booking.event;
    const venue = event.venue;

    if (!venue.organizerId || venue.organizerId !== organizerId) {
      throw fail(403, 'not_your_event', "This ticket isn't for this event");
    }

    if (event.id !== eventId) {
      // One of this host's own other events, so naming it helps the gate.
      throw fail(409, 'wrong_event', `Ticket is for "${event.title}", not this event`);
    }

    if (booking.status !== 'confirmed') {
      throw fail(
        409,
        'cancelled_or_refunded',
        booking.status === 'refunded' ? 'Booking was refunded' : 'Booking was cancelled',
      );
    }

    // Position within the booking (e.g. "pass 2 of 3") — 1-based by ticket creation order.
    const position = booking.tickets.findIndex((t) => t.id === ticket.id) + 1;
    const outOf = booking.tickets.length;

    // Duplicate — return rich info so the gate can decide whether to admit or deny.
    const alreadyUsed = (at: Date | null) =>
      fail(409, 'already_checked_in', `Already checked in at ${at ? gateTime(at) : 'an earlier scan'}`, {
        attendeeName: booking.user?.name ?? 'Unknown',
        tierName: ticket.tier.name,
        ticketNumber: `${position} of ${outOf}`,
        eventTitle: event.title,
        originalCheckInAt: at?.toISOString() ?? null,
      });

    if (ticket.checkedIn) throw alreadyUsed(ticket.checkedInAt);

    // Only succeeds if no other scan got there first (e.g. a second gate, same moment).
    const now = new Date();
    const won = await prisma.ticket.updateMany({
      where: { id: ticket.id, checkedIn: false },
      data: {
        checkedIn: true,
        checkedInAt: now,
        checkedInBy: organizerId,
      },
    });
    if (won.count === 0) {
      const first = await prisma.ticket.findUnique({ where: { id: ticket.id }, select: { checkedInAt: true } });
      throw alreadyUsed(first?.checkedInAt ?? null);
    }

    // Transactional push to the attendee — nice receipt in their pocket.
    // Fire-and-forget; the check-in response must never block on Expo.
    if (booking.user?.id) {
      sendPushToUser({
        userId: booking.user.id,
        kind: 'check_in',
        eventId: event.id,
        title: 'Checked in',
        body: `Welcome to ${event.title}. Pass ${position} of ${outOf}. Enjoy the show.`,
        data: { route: `/event/${event.id}`, eventId: event.id },
      }).catch((e) => console.error('[push] check_in', e));
    }

    res.json({
      status: 'ok',
      attendeeName: booking.user?.name ?? 'Guest',
      tierName: ticket.tier.name,
      ticketNumber: `${position} of ${outOf}`,
      eventTitle: event.title,
      checkedInAt: now.toISOString(),
    });
  } catch (err: any) {
    // Surface the structured error for HttpError cases the scanner UI cares about.
    if (err instanceof HttpError && (err as any).reason) {
      res.status(err.status).json({
        status: 'error',
        reason: (err as any).reason,
        error: err.message,
        ...((err as any).extra ?? {}),
      });
      return;
    }
    next(err);
  }
});

// ---------- GET /tickets/event/:eventId/guests ----------
//
// Who holds a valid ticket and who has come in. Only what's needed at the gate:
// no phone numbers, emails or ticket codes.

ticketsRouter.get('/event/:eventId/guests', async (req, res, next) => {
  try {
    const eventId = String(req.params.eventId);
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      include: { venue: true },
    });
    if (!event) throw notFound('Event not found');
    if (!event.venue.organizerId || event.venue.organizerId !== req.auth!.sub) {
      throw forbidden("You don't have access to this event");
    }

    const bookings = await prisma.booking.findMany({
      where: { eventId, status: 'confirmed' },
      select: {
        orderNo: true,
        user: { select: { name: true } },
        tickets: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            checkedIn: true,
            checkedInAt: true,
            tier: { select: { name: true } },
          },
        },
      },
    });

    const guests = bookings.flatMap((b) =>
      b.tickets.map((t, index) => ({
        id: t.id,
        name: b.user?.name ?? 'Guest',
        orderNo: b.orderNo,
        tierName: t.tier.name,
        ticketNumber: `${index + 1} of ${b.tickets.length}`,
        checkedIn: t.checkedIn,
        checkedInAt: t.checkedInAt?.toISOString() ?? null,
      })),
    );
    res.json({ guests });
  } catch (err) {
    next(err);
  }
});

// ---------- GET /tickets/event/:eventId/stats ----------
//
// Live check-in counter for the scanner page header.
// Example: { total: 320, checkedIn: 128 }

ticketsRouter.get('/event/:eventId/stats', async (req, res, next) => {
  try {
    const eventId = String(req.params.eventId);
    const organizerId = req.auth!.sub;

    // Enforce ownership.
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      include: { venue: true },
    });
    if (!event) throw notFound('Event not found');
    if (!event.venue.organizerId || event.venue.organizerId !== organizerId) {
      throw forbidden("You don't have access to this event");
    }

    const [total, checkedIn] = await Promise.all([
      prisma.ticket.count({
        where: {
          booking: { eventId, status: 'confirmed' },
        },
      }),
      prisma.ticket.count({
        where: {
          checkedIn: true,
          booking: { eventId, status: 'confirmed' },
        },
      }),
    ]);

    res.json({ total, checkedIn });
  } catch (err) {
    next(err);
  }
});
