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
//   3. Reject wrong-event scans (protects against using last year's ticket).
//   4. Reject if the scanning organizer doesn't own the event's venue.
//      (null organizerId = platform-owned venue, which hosts can't scan.)
//   5. Reject cancelled/refunded bookings.
//   6. Reject duplicate check-ins — return the original timestamp so the
//      gate UI can show "already used at 19:42".
//   7. Flip checkedIn + record timestamp + organizerId in one transaction.
//   8. Return a rich success payload for the scanner UI.
//
// The scanner UI *never* decides validity — this endpoint does. All it
// does is display whatever comes back.
const checkinSchema = z.object({
    code: z.string().min(4).max(64),
    eventId: z.string().min(1),
});
function fail(status, reason, message, extra = {}) {
    const err = new HttpError(status, message);
    err.reason = reason;
    err.extra = extra;
    return err;
}
ticketsRouter.post('/checkin', async (req, res, next) => {
    try {
        const parsed = checkinSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { code, eventId } = parsed.data;
        const organizerId = req.auth.sub;
        const ticket = await prisma.ticket.findUnique({
            where: { code },
            include: {
                tier: true,
                booking: {
                    include: {
                        event: { include: { venue: true } },
                        user: { select: { id: true, name: true, phone: true } },
                        tickets: { orderBy: { createdAt: 'asc' } },
                    },
                },
            },
        });
        if (!ticket)
            throw fail(404, 'invalid_code', 'Not a valid Rhoddo ticket');
        const booking = ticket.booking;
        const event = booking.event;
        const venue = event.venue;
        if (event.id !== eventId) {
            throw fail(409, 'wrong_event', `Ticket is for "${event.title}", not this event`);
        }
        if (!venue.organizerId || venue.organizerId !== organizerId) {
            throw fail(403, 'not_your_event', "You don't have permission to check in this event");
        }
        if (booking.status !== 'confirmed') {
            throw fail(409, 'cancelled_or_refunded', booking.status === 'refunded' ? 'Booking was refunded' : 'Booking was cancelled');
        }
        // Position within the booking (e.g. "pass 2 of 3") — 1-based by ticket creation order.
        const position = booking.tickets.findIndex((t) => t.id === ticket.id) + 1;
        const outOf = booking.tickets.length;
        if (ticket.checkedIn) {
            // Duplicate — return rich info so the gate can decide whether to admit or deny.
            const err = fail(409, 'already_checked_in', `Already checked in at ${ticket.checkedInAt?.toISOString() ?? 'earlier'}`, {
                attendeeName: booking.user?.name ?? 'Unknown',
                tierName: ticket.tier.name,
                ticketNumber: `${position} of ${outOf}`,
                eventTitle: event.title,
                originalCheckInAt: ticket.checkedInAt?.toISOString() ?? null,
            });
            throw err;
        }
        const now = new Date();
        await prisma.ticket.update({
            where: { id: ticket.id },
            data: {
                checkedIn: true,
                checkedInAt: now,
                checkedInBy: organizerId,
            },
        });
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
    }
    catch (err) {
        // Surface the structured error for HttpError cases the scanner UI cares about.
        if (err instanceof HttpError && err.reason) {
            res.status(err.status).json({
                status: 'error',
                reason: err.reason,
                error: err.message,
                ...(err.extra ?? {}),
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
        if (!event)
            throw notFound('Event not found');
        if (!event.venue.organizerId || event.venue.organizerId !== req.auth.sub) {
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
        const guests = bookings.flatMap((b) => b.tickets.map((t, index) => ({
            id: t.id,
            name: b.user?.name ?? 'Guest',
            orderNo: b.orderNo,
            tierName: t.tier.name,
            ticketNumber: `${index + 1} of ${b.tickets.length}`,
            checkedIn: t.checkedIn,
            checkedInAt: t.checkedInAt?.toISOString() ?? null,
        })));
        res.json({ guests });
    }
    catch (err) {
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
        const organizerId = req.auth.sub;
        // Enforce ownership.
        const event = await prisma.event.findUnique({
            where: { id: eventId },
            include: { venue: true },
        });
        if (!event)
            throw notFound('Event not found');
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
    }
    catch (err) {
        next(err);
    }
});
