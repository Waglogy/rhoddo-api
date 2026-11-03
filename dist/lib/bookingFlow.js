// The steps every sale goes through, for free and paid tickets alike:
//   hold seats -> (paid tickets: take payment) -> finalise, which issues the tickets
//                                              or release, which frees the seats again
import { randomBytes } from 'crypto';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { eventHasEnded } from './eventRules.js';
import { computeBookingFee } from './fees.js';
import { sendPushToUser } from './push.js';
/** How long seats stay reserved while a buyer pays. */
export const HOLD_MINUTES = 15;
/** Stops one person reserving a whole event by repeatedly starting checkout. */
export const MAX_ACTIVE_HOLDS_PER_USER = 3;
/** Bookings people should see. Unfinished and abandoned checkouts aren't sales. */
export const VISIBLE_BOOKING_STATUSES = ['confirmed', 'cancelled', 'refunded', 'needs_refund'];
/** Everything that decides whether this sale may happen, and what it costs. */
export async function prepareSale(input) {
    const tier = await prisma.ticketTier.findUnique({
        where: { id: input.tierId },
        include: { event: { include: { venue: { include: { organizer: true } } } } },
    });
    if (!tier || tier.eventId !== input.eventId)
        throw notFound('Tier not found for this event');
    const { event } = tier;
    if (!event.published)
        throw notFound('Event not found');
    if (eventHasEnded(event.date, event.endDate))
        throw conflict('This event has already ended');
    const organizer = event.venue.organizer;
    if (organizer && organizer.status !== 'approved') {
        throw conflict("This event isn't taking bookings right now");
    }
    if (tier.capacity - tier.sold < input.qty)
        throw conflict('Not enough tickets left');
    const subtotal = tier.priceINR * input.qty;
    let discount = 0;
    let promoCodeId = null;
    if (input.promoCode) {
        const promo = await prisma.promoCode.findUnique({
            where: { eventId_code: { eventId: input.eventId, code: input.promoCode.toUpperCase() } },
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
        discount =
            promo.kind === 'percent'
                ? Math.floor((subtotal * promo.amount) / 100)
                : Math.min(subtotal, promo.amount * input.qty);
        promoCodeId = promo.id;
    }
    return {
        tier,
        event,
        organizer,
        subtotal,
        discount,
        promoCodeId,
        total: Math.max(0, subtotal - discount), // what the buyer pays, with no fee on top
    };
}
async function takeSeats(tx, tierId, qty) {
    const taken = await tx.$executeRaw `
    UPDATE "TicketTier" SET sold = sold + ${qty}
    WHERE id = ${tierId} AND capacity - sold >= ${qty}`;
    return taken === 1;
}
async function takePromo(tx, promoCodeId) {
    const taken = await tx.$executeRaw `
    UPDATE "PromoCode" SET "redeemedCount" = "redeemedCount" + 1
    WHERE id = ${promoCodeId}
      AND ("maxRedemptions" IS NULL OR "redeemedCount" < "maxRedemptions")`;
    return taken === 1;
}
/** Reserves the seats and promo and creates a pending booking. */
export async function holdSeats(tx, sale, args) {
    if (!(await takeSeats(tx, sale.tier.id, args.qty)))
        throw conflict('Not enough tickets left');
    if (sale.promoCodeId && !(await takePromo(tx, sale.promoCodeId))) {
        throw badRequest('Promo fully redeemed');
    }
    return tx.booking.create({
        data: {
            orderNo: `TSH-${sale.event.id.slice(0, 4).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`,
            status: 'pending',
            qty: args.qty,
            subtotal: sale.subtotal,
            discount: sale.discount,
            fee: 0, // legacy buyer fee, always 0
            total: sale.total,
            holdExpiresAt: args.holdExpiresAt,
            userId: args.userId,
            eventId: sale.event.id,
            tierId: sale.tier.id,
            promoCodeId: sale.promoCodeId,
        },
    });
}
/**
 * Turns a pending booking into a confirmed one: works out Rhoddo's fee, uses free
 * tickets and issues the tickets. Fees are worked out here, not when seats are
 * held, so abandoned checkouts never affect a host's bill.
 */
export async function finaliseBooking(tx, bookingId, paymentId) {
    const booking = await tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: { event: { include: { venue: true } } },
    });
    const organizerId = booking.event.venue.organizerId;
    let platformFeeINR = 0;
    let freeTicketsUsed = 0;
    if (organizerId) {
        // One sale at a time per host, so simultaneous sales can't spend the same free
        // ticket or miss the moment an event passes 10 tickets.
        await tx.$queryRaw `SELECT id FROM "Organizer" WHERE id = ${organizerId} FOR UPDATE`;
        const org = await tx.organizer.findUniqueOrThrow({
            where: { id: organizerId },
            select: { freeTicketsRemaining: true },
        });
        const sold = await tx.booking.aggregate({
            where: { eventId: booking.eventId, status: 'confirmed', total: { gt: 0 } },
            _sum: { qty: true, freeTicketsUsed: true, platformFeeINR: true },
        });
        ({ platformFeeINR, freeTicketsUsed } = computeBookingFee({
            category: booking.event.category,
            bookingTotalINR: booking.total,
            qty: booking.qty,
            organizerFreeRemaining: org.freeTicketsRemaining,
            history: {
                ticketsSold: sold._sum.qty ?? 0,
                freeTicketsUsed: sold._sum.freeTicketsUsed ?? 0,
                feesRecordedINR: sold._sum.platformFeeINR ?? 0,
            },
        }));
        if (freeTicketsUsed > 0) {
            await tx.organizer.update({
                where: { id: organizerId },
                data: { freeTicketsRemaining: { decrement: freeTicketsUsed } },
            });
        }
    }
    await tx.ticket.createMany({
        data: Array.from({ length: booking.qty }).map(() => ({
            code: `T-${randomBytes(6).toString('hex').toUpperCase()}`,
            bookingId: booking.id,
            tierId: booking.tierId,
        })),
    });
    return tx.booking.update({
        where: { id: booking.id },
        data: {
            status: 'confirmed',
            holdExpiresAt: null,
            platformFeeINR,
            freeTicketsUsed,
            payoutINR: Math.max(0, booking.total - platformFeeINR),
            ...(paymentId && { paymentRef: paymentId, razorpayPaymentId: paymentId }),
        },
        include: { tickets: true, event: { include: { tiers: true, venue: true } } },
    });
}
/** Frees the seats and promo held by a pending booking. Safe to call twice. */
export async function releaseHold(bookingId) {
    await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw `
      SELECT status FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
        if (rows[0]?.status !== 'pending')
            return;
        const booking = await tx.booking.update({
            where: { id: bookingId },
            data: { status: 'expired', holdExpiresAt: null },
        });
        await tx.ticketTier.update({
            where: { id: booking.tierId },
            data: { sold: { decrement: booking.qty } },
        });
        if (booking.promoCodeId) {
            await tx.promoCode.update({
                where: { id: booking.promoCodeId },
                data: { redeemedCount: { decrement: 1 } },
            });
        }
    });
}
/**
 * For a payment that arrives after its hold ended: takes the seats again if they're
 * still free. Returns false when they've gone, so the buyer has to be refunded.
 */
export async function retakeSeats(tx, booking) {
    if (!(await takeSeats(tx, booking.tierId, booking.qty)))
        return false;
    // The buyer has already paid the discounted price, so honour it even if the promo has run out.
    if (booking.promoCodeId) {
        await tx.promoCode.update({
            where: { id: booking.promoCodeId },
            data: { redeemedCount: { increment: 1 } },
        });
    }
    return true;
}
/** Tells the buyer their tickets are ready. A push failure never affects the sale. */
export function notifyBookingConfirmed(booking) {
    const when = new Date(booking.event.date).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
    });
    const tierName = booking.event.tiers.find((t) => t.id === booking.tierId)?.name ?? 'Tickets';
    sendPushToUser({
        userId: booking.userId,
        kind: 'booking_confirmed',
        eventId: booking.event.id,
        title: "You're in!",
        body: `${booking.qty} × ${tierName} for ${booking.event.title} on ${when}. Show the QR at the gate.`,
        data: { route: `/ticket/${booking.id}`, bookingId: booking.id },
    }).catch((e) => console.error('[push] booking_confirmed', e));
}
