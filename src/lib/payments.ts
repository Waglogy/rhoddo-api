// Taking payment for a held booking through the host's Razorpay account.

import { prisma } from '../db.js';
import { badRequest, conflict } from './errors.js';
import {
  capturePayment,
  fetchOrderPayments,
  fetchPayment,
  refundPayment,
  type RazorpayKeys,
  type RazorpayPayment,
} from './razorpay.js';
import { decryptSecret } from './secretBox.js';
import { finaliseBooking, notifyBookingConfirmed, releaseHold, retakeSeats } from './bookingFlow.js';

/** Leaves time for the app to report a payment before the server goes looking for it. */
const RECOVERY_DELAY_MS = 2 * 60 * 1000;
/** UPI can finish a payment long after checkout closed. Expired checkouts are re-checked this long. */
const LATE_PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** How often expired checkouts are re-checked (pending ones are checked every run). */
const LATE_PAYMENT_CHECK_EVERY_MS = Number(process.env.PAYMENT_LATE_CHECK_MS) || 15 * 60 * 1000;
let lastLateCheck = 0;

/** How long after a checkout started a payment for it may still arrive (late UPI). */
export const LATE_PAYMENT_WINDOW = LATE_PAYMENT_WINDOW_MS;

export function hostKeys(organizer: {
  razorpayKeyId: string | null;
  razorpayKeySecretEnc: string | null;
}): RazorpayKeys {
  if (!organizer.razorpayKeyId || !organizer.razorpayKeySecretEnc) {
    throw conflict("This host isn't accepting online payments yet");
  }
  return { keyId: organizer.razorpayKeyId, keySecret: decryptSecret(organizer.razorpayKeySecretEnc) };
}

type HostWithKeys = {
  razorpayKeyId: string | null;
  razorpayKeySecretEnc: string | null;
  razorpayPrevKeyId: string | null;
  razorpayPrevKeySecretEnc: string | null;
};

/**
 * The keys a booking's Razorpay order was made with. Usually the host's current keys, but
 * if the host has since changed or removed them, the previous ones: the order, and any late
 * payment on it, belong to that Razorpay account.
 */
function keysForOrder(organizer: HostWithKeys | null, orderKeyId: string | null): RazorpayKeys {
  if (!organizer) throw conflict("This host isn't accepting online payments yet");
  // Older bookings didn't record their key: they were made with the keys current then.
  if (!orderKeyId || orderKeyId === organizer.razorpayKeyId) return hostKeys(organizer);
  if (orderKeyId === organizer.razorpayPrevKeyId && organizer.razorpayPrevKeySecretEnc) {
    return { keyId: orderKeyId, keySecret: decryptSecret(organizer.razorpayPrevKeySecretEnc) };
  }
  console.error(`[payments] no saved keys for Razorpay key ${orderKeyId}: the host changed keys more than once`);
  throw conflict("This payment can't be checked right now. Contact Rhoddo support.");
}

async function loadBooking(bookingId: string) {
  return prisma.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: {
      tickets: true,
      event: { include: { tiers: true, venue: { include: { organizer: true } } } },
    },
  });
}

export async function keysForBooking(bookingId: string): Promise<RazorpayKeys> {
  const booking = await loadBooking(bookingId);
  return keysForOrder(booking.event.venue.organizer, booking.razorpayKeyId);
}

export type SettleResult =
  | { outcome: 'confirmed'; bookingId: string }
  | { outcome: 'unpaid' }
  | { outcome: 'seats_gone'; refunded: boolean };

/**
 * Issues tickets for a payment, but only after asking Razorpay directly that it was
 * paid, to the right order, for the right amount. Safe to call more than once: the
 * app and the recovery sweep may both report the same payment.
 */
export async function settlePayment(bookingId: string, paymentId: string): Promise<SettleResult> {
  const booking = await loadBooking(bookingId);
  if (booking.status === 'confirmed') return { outcome: 'confirmed', bookingId };
  if (booking.status === 'needs_refund') return { outcome: 'seats_gone', refunded: false };
  if (booking.status === 'refunded') return { outcome: 'seats_gone', refunded: true };

  const keys = keysForOrder(booking.event.venue.organizer, booking.razorpayKeyId);
  const amountPaise = booking.total * 100;

  let payment: RazorpayPayment = await fetchPayment(keys, paymentId);
  if (
    payment.order_id !== booking.razorpayOrderId ||
    payment.amount !== amountPaise ||
    payment.currency !== 'INR'
  ) {
    throw badRequest("This payment doesn't match your booking");
  }
  if (payment.status === 'authorized') {
    try {
      payment = await capturePayment(keys, paymentId, amountPaise);
    } catch (err) {
      // The app and the recovery sweep can capture the same payment at the same moment, and
      // Razorpay refuses the second. Look again: if it's captured, all is well.
      payment = await fetchPayment(keys, paymentId);
      if (payment.status !== 'captured') throw err;
    }
  }
  if (payment.status !== 'captured') return { outcome: 'unpaid' };

  const result = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
    const status = rows[0]?.status;
    if (status === 'confirmed') return 'already_confirmed' as const;
    // Another call already handled a refund for this payment while this one waited: leave
    // its record alone (overwriting "refunded" would show a finished refund as still to do).
    if (status === 'refunded') return 'already_refunded' as const;
    if (status === 'needs_refund') return 'already_needs_refund' as const;
    if (status === 'pending' || (status === 'expired' && (await retakeSeats(tx, booking)))) {
      await finaliseBooking(tx, bookingId, paymentId);
      return 'confirmed' as const;
    }
    await tx.booking.update({
      where: { id: bookingId },
      data: { status: 'needs_refund', razorpayPaymentId: paymentId, paymentRef: paymentId },
    });
    return 'seats_gone' as const;
  });

  if (result === 'already_confirmed') return { outcome: 'confirmed', bookingId };
  if (result === 'already_refunded') return { outcome: 'seats_gone', refunded: true };
  if (result === 'already_needs_refund') return { outcome: 'seats_gone', refunded: false };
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
  } catch (err) {
    console.error(`[payments] refund failed for booking ${bookingId}`, err instanceof Error ? err.message : err);
    return { outcome: 'seats_gone', refunded: false };
  }
}

/** Finds a payment on a booking's order that fully pays for it, if there is one. */
async function findPaidPayment(
  keys: RazorpayKeys,
  booking: { razorpayOrderId: string; total: number },
): Promise<RazorpayPayment | undefined> {
  const payments = await fetchOrderPayments(keys, booking.razorpayOrderId);
  return payments.find(
    (p) =>
      (p.status === 'captured' || p.status === 'authorized') &&
      p.amount === booking.total * 100 &&
      p.currency === 'INR',
  );
}

/** The buyer closed checkout. Keeps the booking if they paid, otherwise frees the seats. */
export async function abandonCheckout(bookingId: string): Promise<SettleResult> {
  const booking = await loadBooking(bookingId);
  if (booking.status !== 'pending' || !booking.razorpayOrderId) return { outcome: 'unpaid' };
  const paid = await findPaidPayment(await keysForBooking(bookingId), {
    razorpayOrderId: booking.razorpayOrderId,
    total: booking.total,
  });
  if (paid) return settlePayment(bookingId, paid.id);
  await releaseHold(bookingId);
  return { outcome: 'unpaid' };
}

let sweeping = false;
// Where the last run stopped, so each run checks the next batch and every checkout gets its
// turn. Taking the oldest (or newest) batch every time let a few stuck checkouts, e.g. a
// host whose keys stopped working, fill every batch while the rest were never looked at.
let pendingCursor: string | undefined;
let lateCursor: string | undefined;
const PENDING_BATCH = 50;
const LATE_BATCH = 200;

/** Next batch after `cursor`, starting again from the beginning once the end is reached. */
async function nextBatch<T extends { id: string }>(
  cursor: string | undefined,
  size: number,
  load: (after: string | undefined) => Promise<T[]>,
): Promise<{ batch: T[]; cursor: string | undefined }> {
  let batch = await load(cursor);
  if (batch.length === 0 && cursor) batch = await load(undefined);
  return { batch, cursor: batch.length < size ? undefined : batch[batch.length - 1].id };
}

/**
 * Catches what the app can't report: a buyer who paid and then lost signal still
 * gets their tickets, and abandoned checkouts give their seats back. If Razorpay
 * can't be reached, seats stay held and the next run tries again, so a paid
 * buyer's seat is never given away.
 */
export async function sweepPendingPayments(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const now = Date.now();
    const next = await nextBatch(pendingCursor, PENDING_BATCH, (after) =>
      prisma.booking.findMany({
        where: {
          status: 'pending',
          createdAt: { lt: new Date(now - RECOVERY_DELAY_MS) },
          ...(after && { id: { gt: after } }),
        },
        orderBy: { id: 'asc' },
        take: PENDING_BATCH,
        select: { id: true, razorpayOrderId: true, holdExpiresAt: true, total: true },
      }),
    );
    pendingCursor = next.cursor;
    const pending = next.batch;

    for (const booking of pending) {
      try {
        const expired = !booking.holdExpiresAt || booking.holdExpiresAt.getTime() < now;
        if (!booking.razorpayOrderId) {
          // Razorpay never created an order, so nothing can have been paid.
          if (expired) await releaseHold(booking.id);
          continue;
        }
        const paid = await findPaidPayment(await keysForBooking(booking.id), {
          razorpayOrderId: booking.razorpayOrderId,
          total: booking.total,
        });
        if (paid) await settlePayment(booking.id, paid.id);
        else if (expired) await releaseHold(booking.id);
      } catch (err) {
        console.error(`[payments] sweep failed for booking ${booking.id}`, err instanceof Error ? err.message : err);
      }
    }

    if (now - lastLateCheck >= LATE_PAYMENT_CHECK_EVERY_MS) {
      lastLateCheck = now;
      await recoverLatePayments(now);
    }
  } finally {
    sweeping = false;
  }
}

/**
 * A buyer can approve a UPI payment after their seat hold ran out and the checkout was
 * marked expired. The money then reaches the host but no pass would be issued. For a
 * day after each checkout, look for such payments: settlePayment takes the seats back
 * if they're still free, or refunds the buyer (or marks it "needs refund") if not.
 */
async function recoverLatePayments(now: number): Promise<void> {
  // In turns, so every expired checkout of the last day is checked, however many there are.
  const next = await nextBatch(lateCursor, LATE_BATCH, (after) =>
    prisma.booking.findMany({
      where: {
        status: 'expired',
        razorpayOrderId: { not: null },
        total: { gt: 0 },
        createdAt: { gt: new Date(now - LATE_PAYMENT_WINDOW_MS) },
        ...(after && { id: { gt: after } }),
      },
      orderBy: { id: 'asc' },
      take: LATE_BATCH,
      select: { id: true, razorpayOrderId: true, total: true },
    }),
  );
  lateCursor = next.cursor;
  const expired = next.batch;
  for (const booking of expired) {
    try {
      const paid = await findPaidPayment(await keysForBooking(booking.id), {
        razorpayOrderId: booking.razorpayOrderId!,
        total: booking.total,
      });
      if (!paid) continue;
      const result = await settlePayment(booking.id, paid.id);
      console.log(`[payments] late payment for booking ${booking.id}: ${result.outcome}`);
    } catch (err) {
      console.error(`[payments] late-payment check failed for booking ${booking.id}`, err instanceof Error ? err.message : err);
    }
  }
}

export function startPaymentSweep(): void {
  const every = Number(process.env.PAYMENT_SWEEP_MS) || 60_000;
  setInterval(() => {
    sweepPendingPayments().catch((err) => console.error('[payments] sweep failed', err));
  }, every).unref();
}
