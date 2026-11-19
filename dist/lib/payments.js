// Taking payment for a held booking through the host's Razorpay account.
import { prisma } from '../db.js';
import { badRequest, conflict } from './errors.js';
import { capturePayment, fetchOrderPayments, fetchPayment, refundPayment, } from './razorpay.js';
import { decryptSecret } from './secretBox.js';
import { finaliseBooking, notifyBookingConfirmed, releaseHold, retakeSeats } from './bookingFlow.js';
/** Leaves time for the app to report a payment before the server goes looking for it. */
const RECOVERY_DELAY_MS = 2 * 60 * 1000;
/** UPI can finish a payment long after checkout closed. Expired checkouts are re-checked this long. */
const LATE_PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** How often expired checkouts are re-checked (pending ones are checked every run). */
const LATE_PAYMENT_CHECK_EVERY_MS = 15 * 60 * 1000;
let lastLateCheck = 0;
export function hostKeys(organizer) {
    if (!organizer.razorpayKeyId || !organizer.razorpayKeySecretEnc) {
        throw conflict("This host isn't accepting online payments yet");
    }
    return { keyId: organizer.razorpayKeyId, keySecret: decryptSecret(organizer.razorpayKeySecretEnc) };
}
async function loadBooking(bookingId) {
    return prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: {
            tickets: true,
            event: { include: { tiers: true, venue: { include: { organizer: true } } } },
        },
    });
}
export async function keysForBooking(bookingId) {
    const booking = await loadBooking(bookingId);
    if (!booking.event.venue.organizer)
        throw conflict("This host isn't accepting online payments yet");
    return hostKeys(booking.event.venue.organizer);
}
/**
 * Issues tickets for a payment, but only after asking Razorpay directly that it was
 * paid, to the right order, for the right amount. Safe to call more than once: the
 * app and the recovery sweep may both report the same payment.
 */
export async function settlePayment(bookingId, paymentId) {
    const booking = await loadBooking(bookingId);
    if (booking.status === 'confirmed')
        return { outcome: 'confirmed', bookingId };
    if (booking.status === 'needs_refund')
        return { outcome: 'seats_gone', refunded: false };
    if (booking.status === 'refunded')
        return { outcome: 'seats_gone', refunded: true };
    const keys = hostKeys(booking.event.venue.organizer ?? { razorpayKeyId: null, razorpayKeySecretEnc: null });
    const amountPaise = booking.total * 100;
    let payment = await fetchPayment(keys, paymentId);
    if (payment.order_id !== booking.razorpayOrderId ||
        payment.amount !== amountPaise ||
        payment.currency !== 'INR') {
        throw badRequest("This payment doesn't match your booking");
    }
    if (payment.status === 'authorized') {
        payment = await capturePayment(keys, paymentId, amountPaise);
    }
    if (payment.status !== 'captured')
        return { outcome: 'unpaid' };
    const result = await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw `
      SELECT status FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
        const status = rows[0]?.status;
        if (status === 'confirmed')
            return 'already_confirmed';
        if (status === 'pending' || (status === 'expired' && (await retakeSeats(tx, booking)))) {
            await finaliseBooking(tx, bookingId, paymentId);
            return 'confirmed';
        }
        await tx.booking.update({
            where: { id: bookingId },
            data: { status: 'needs_refund', razorpayPaymentId: paymentId, paymentRef: paymentId },
        });
        return 'seats_gone';
    });
    if (result === 'already_confirmed')
        return { outcome: 'confirmed', bookingId };
    if (result === 'confirmed') {
        const confirmed = await loadBooking(bookingId);
        notifyBookingConfirmed(confirmed);
        return { outcome: 'confirmed', bookingId };
    }
    // The hold ran out and someone else took the seats, so return the buyer's money.
    try {
        await refundPayment(keys, paymentId);
        await prisma.booking.update({ where: { id: bookingId }, data: { status: 'refunded' } });
        return { outcome: 'seats_gone', refunded: true };
    }
    catch (err) {
        console.error(`[payments] refund failed for booking ${bookingId}`, err instanceof Error ? err.message : err);
        return { outcome: 'seats_gone', refunded: false };
    }
}
/** Finds a payment on a booking's order that fully pays for it, if there is one. */
async function findPaidPayment(keys, booking) {
    const payments = await fetchOrderPayments(keys, booking.razorpayOrderId);
    return payments.find((p) => (p.status === 'captured' || p.status === 'authorized') &&
        p.amount === booking.total * 100 &&
        p.currency === 'INR');
}
/** The buyer closed checkout. Keeps the booking if they paid, otherwise frees the seats. */
export async function abandonCheckout(bookingId) {
    const booking = await loadBooking(bookingId);
    if (booking.status !== 'pending' || !booking.razorpayOrderId)
        return { outcome: 'unpaid' };
    const paid = await findPaidPayment(await keysForBooking(bookingId), {
        razorpayOrderId: booking.razorpayOrderId,
        total: booking.total,
    });
    if (paid)
        return settlePayment(bookingId, paid.id);
    await releaseHold(bookingId);
    return { outcome: 'unpaid' };
}
let sweeping = false;
/**
 * Catches what the app can't report: a buyer who paid and then lost signal still
 * gets their tickets, and abandoned checkouts give their seats back. If Razorpay
 * can't be reached, seats stay held and the next run tries again, so a paid
 * buyer's seat is never given away.
 */
export async function sweepPendingPayments() {
    if (sweeping)
        return;
    sweeping = true;
    try {
        const now = Date.now();
        const pending = await prisma.booking.findMany({
            where: {
                status: 'pending',
                createdAt: { lt: new Date(now - RECOVERY_DELAY_MS) },
            },
            orderBy: { createdAt: 'asc' },
            take: 50,
            select: { id: true, razorpayOrderId: true, holdExpiresAt: true, total: true },
        });
        for (const booking of pending) {
            try {
                const expired = !booking.holdExpiresAt || booking.holdExpiresAt.getTime() < now;
                if (!booking.razorpayOrderId) {
                    // Razorpay never created an order, so nothing can have been paid.
                    if (expired)
                        await releaseHold(booking.id);
                    continue;
                }
                const paid = await findPaidPayment(await keysForBooking(booking.id), {
                    razorpayOrderId: booking.razorpayOrderId,
                    total: booking.total,
                });
                if (paid)
                    await settlePayment(booking.id, paid.id);
                else if (expired)
                    await releaseHold(booking.id);
            }
            catch (err) {
                console.error(`[payments] sweep failed for booking ${booking.id}`, err instanceof Error ? err.message : err);
            }
        }
        if (now - lastLateCheck >= LATE_PAYMENT_CHECK_EVERY_MS) {
            lastLateCheck = now;
            await recoverLatePayments(now);
        }
    }
    finally {
        sweeping = false;
    }
}
/**
 * A buyer can approve a UPI payment after their seat hold ran out and the checkout was
 * marked expired. The money then reaches the host but no pass would be issued. For a
 * day after each checkout, look for such payments: settlePayment takes the seats back
 * if they're still free, or refunds the buyer (or marks it "needs refund") if not.
 */
async function recoverLatePayments(now) {
    const expired = await prisma.booking.findMany({
        where: {
            status: 'expired',
            razorpayOrderId: { not: null },
            total: { gt: 0 },
            createdAt: { gt: new Date(now - LATE_PAYMENT_WINDOW_MS) },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, razorpayOrderId: true, total: true },
    });
    for (const booking of expired) {
        try {
            const paid = await findPaidPayment(await keysForBooking(booking.id), {
                razorpayOrderId: booking.razorpayOrderId,
                total: booking.total,
            });
            if (!paid)
                continue;
            const result = await settlePayment(booking.id, paid.id);
            console.log(`[payments] late payment for booking ${booking.id}: ${result.outcome}`);
        }
        catch (err) {
            console.error(`[payments] late-payment check failed for booking ${booking.id}`, err instanceof Error ? err.message : err);
        }
    }
}
export function startPaymentSweep() {
    const every = Number(process.env.PAYMENT_SWEEP_MS) || 60_000;
    setInterval(() => {
        sweepPendingPayments().catch((err) => console.error('[payments] sweep failed', err));
    }, every).unref();
}
