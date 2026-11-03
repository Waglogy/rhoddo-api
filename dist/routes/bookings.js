import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireUser } from '../middleware/auth.js';
import { badRequest, notFound, conflict } from '../lib/errors.js';
import { serializeBooking } from '../lib/serialize.js';
import { VISIBLE_BOOKING_STATUSES, finaliseBooking, holdSeats, notifyBookingConfirmed, prepareSale, } from '../lib/bookingFlow.js';
export const bookingsRouter = Router();
const createSchema = z.object({
    eventId: z.string(),
    tierId: z.string(),
    qty: z.number().int().min(1).max(10),
    promoCode: z.string().trim().optional(),
});
// POST /bookings: free tickets only. Paid tickets go through /payments, so a ticket
// can never be issued without a verified payment.
bookingsRouter.post('/', requireUser, async (req, res, next) => {
    try {
        const parsed = createSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { qty } = parsed.data;
        const userId = req.auth.sub;
        const sale = await prepareSale(parsed.data);
        if (sale.total > 0)
            throw conflict('These tickets need to be paid for');
        const booking = await prisma.$transaction(async (tx) => {
            const held = await holdSeats(tx, sale, { userId, qty, holdExpiresAt: null });
            return finaliseBooking(tx, held.id, null);
        });
        notifyBookingConfirmed(booking);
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
            where: { userId, status: { in: VISIBLE_BOOKING_STATUSES } },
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
