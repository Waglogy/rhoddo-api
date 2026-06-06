import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireUser } from '../middleware/auth.js';
import { badRequest, notFound, conflict } from '../lib/errors.js';
import { serializeBooking } from '../lib/serialize.js';
import { randomBytes } from 'crypto';
import { computeBookingFee } from '../lib/fees.js';
import { sendPushToUser } from '../lib/push.js';
export const bookingsRouter = Router();
const createSchema = z.object({
    eventId: z.string(),
    tierId: z.string(),
    qty: z.number().int().min(1).max(10),
    promoCode: z.string().trim().optional(),
    paymentRef: z.string().optional(),
});
// POST /bookings — create a booking (mock payment flow)
bookingsRouter.post('/', requireUser, async (req, res, next) => {
    try {
        const parsed = createSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { eventId, tierId, qty, promoCode, paymentRef } = parsed.data;
        const userId = req.auth.sub;
        const tier = await prisma.ticketTier.findUnique({
            where: { id: tierId },
            include: { event: { include: { venue: true } } },
        });
        if (!tier || tier.eventId !== eventId)
            throw notFound('Tier not found for this event');
        if (tier.capacity - tier.sold < qty)
            throw conflict('Not enough tickets left');
        const event = tier.event;
        const subtotal = tier.priceINR * qty;
        // ---------- Promo code (optional) ----------
        let discount = 0;
        let promoRecord = null;
        if (promoCode) {
            const promo = await prisma.promoCode.findUnique({
                where: {
                    eventId_code: { eventId, code: promoCode.toUpperCase() },
                },
            });
            if (!promo)
                throw badRequest('Invalid promo code');
            if (!promo.active)
                throw badRequest('This promo is not active');
            const now = new Date();
            if (promo.startsAt && promo.startsAt > now)
                throw badRequest('Promo not yet active');
            if (promo.endsAt && promo.endsAt < now)
                throw badRequest('Promo has expired');
            if (promo.maxRedemptions && promo.redeemedCount >= promo.maxRedemptions) {
                throw badRequest('Promo fully redeemed');
            }
            if (promo.kind === 'percent') {
                discount = Math.floor((subtotal * promo.amount) / 100);
            }
            else {
                discount = Math.min(subtotal, promo.amount * qty);
            }
            promoRecord = { id: promo.id };
        }
        const total = Math.max(0, subtotal - discount); // buyer pays this, NO convenience fee
        const effectivePerTicket = qty > 0 ? Math.floor(total / qty) : 0;
        // ---------- Platform fee (host pays Rhoddo) ----------
        // Look up the organizer if the venue is host-owned, to honour their free credit.
        let organizerFreeRemaining = 0;
        let organizerId = event.venue.organizerId;
        if (organizerId) {
            const org = await prisma.organizer.findUnique({
                where: { id: organizerId },
                select: { freeTicketsRemaining: true },
            });
            organizerFreeRemaining = org?.freeTicketsRemaining ?? 0;
        }
        const { platformFeeINR, freeTicketsUsed } = computeBookingFee({
            category: event.category,
            ticketPriceINR: effectivePerTicket,
            qty,
            organizerFreeRemaining,
        });
        const payoutINR = Math.max(0, total - platformFeeINR);
        const orderNo = `TSH-${eventId.slice(0, 4).toUpperCase()}-${Date.now().toString().slice(-6)}`;
        // Transaction: create booking + tickets + increment sold + decrement free credit + bump promo
        const booking = await prisma.$transaction(async (tx) => {
            const b = await tx.booking.create({
                data: {
                    orderNo,
                    qty,
                    subtotal,
                    discount,
                    fee: 0, // legacy buyer fee — always 0
                    platformFeeINR,
                    payoutINR,
                    total,
                    paymentRef,
                    userId,
                    eventId,
                    tierId,
                    promoCodeId: promoRecord?.id ?? null,
                },
            });
            const ticketData = Array.from({ length: qty }).map(() => ({
                code: `T-${randomBytes(6).toString('hex').toUpperCase()}`,
                bookingId: b.id,
                tierId,
            }));
            await tx.ticket.createMany({ data: ticketData });
            await tx.ticketTier.update({
                where: { id: tierId },
                data: { sold: { increment: qty } },
            });
            if (promoRecord) {
                await tx.promoCode.update({
                    where: { id: promoRecord.id },
                    data: { redeemedCount: { increment: 1 } },
                });
            }
            if (organizerId && freeTicketsUsed > 0) {
                await tx.organizer.update({
                    where: { id: organizerId },
                    data: { freeTicketsRemaining: { decrement: freeTicketsUsed } },
                });
            }
            return tx.booking.findUnique({
                where: { id: b.id },
                include: {
                    tickets: true,
                    event: { include: { tiers: true, venue: true } },
                },
            });
        });
        // Transactional push — booking confirmed. Fire-and-forget so a push
        // outage never fails the order. The user sees it in their inbox either
        // way via NotificationLog.
        if (booking) {
            const when = new Date(event.date).toLocaleDateString('en-IN', {
                day: 'numeric',
                month: 'short',
            });
            sendPushToUser({
                userId,
                kind: 'booking_confirmed',
                eventId: event.id,
                title: 'You\'re in!',
                body: `${qty} × ${tier.name} for ${event.title} on ${when}. Show the QR at the gate.`,
                data: { route: `/ticket/${booking.id}`, bookingId: booking.id },
            }).catch((e) => console.error('[push] booking_confirmed', e));
        }
        res.status(201).json({ booking: serializeBooking(booking) });
    }
    catch (err) {
        next(err);
    }
});
// POST /bookings/preview — buyer-side promo preview (no commit)
bookingsRouter.post('/preview', requireUser, async (req, res, next) => {
    try {
        const schema = z.object({
            eventId: z.string(),
            tierId: z.string(),
            qty: z.number().int().min(1).max(10),
            promoCode: z.string().trim().optional(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { eventId, tierId, qty, promoCode } = parsed.data;
        const tier = await prisma.ticketTier.findUnique({
            where: { id: tierId },
            include: { event: true },
        });
        if (!tier || tier.eventId !== eventId)
            throw notFound('Tier not found for this event');
        const subtotal = tier.priceINR * qty;
        let discount = 0;
        let promoStatus = 'none';
        let message;
        if (promoCode) {
            const promo = await prisma.promoCode.findUnique({
                where: { eventId_code: { eventId, code: promoCode.toUpperCase() } },
            });
            const now = new Date();
            if (!promo ||
                !promo.active ||
                (promo.startsAt && promo.startsAt > now) ||
                (promo.endsAt && promo.endsAt < now) ||
                (promo.maxRedemptions && promo.redeemedCount >= promo.maxRedemptions)) {
                promoStatus = 'invalid';
                message = 'Promo not valid';
            }
            else {
                discount =
                    promo.kind === 'percent'
                        ? Math.floor((subtotal * promo.amount) / 100)
                        : Math.min(subtotal, promo.amount * qty);
                promoStatus = 'applied';
            }
        }
        const total = Math.max(0, subtotal - discount);
        res.json({
            subtotal,
            discount,
            total,
            buyerFee: 0, // always — that's the USP
            promoStatus,
            message,
        });
    }
    catch (err) {
        next(err);
    }
});
// GET /bookings/me — current user's bookings (upcoming + past)
bookingsRouter.get('/me', requireUser, async (req, res, next) => {
    try {
        const userId = req.auth.sub;
        const bookings = await prisma.booking.findMany({
            where: { userId },
            include: {
                tickets: true,
                event: { include: { tiers: true, venue: true } },
            },
            orderBy: { createdAt: 'desc' },
        });
        res.json({ bookings: bookings.map(serializeBooking) });
    }
    catch (err) {
        next(err);
    }
});
// GET /bookings/:id
bookingsRouter.get('/:id', requireUser, async (req, res, next) => {
    try {
        const booking = await prisma.booking.findUnique({
            where: { id: String(req.params.id) },
            include: {
                tickets: true,
                event: { include: { tiers: true, venue: true } },
            },
        });
        if (!booking || booking.userId !== req.auth.sub)
            throw notFound('Booking not found');
        res.json({ booking: serializeBooking(booking) });
    }
    catch (err) {
        next(err);
    }
});
