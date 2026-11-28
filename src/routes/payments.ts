import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireUser } from '../middleware/auth.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { serializeBooking } from '../lib/serialize.js';
import { assertUserAcceptedTerms } from '../lib/legal.js';
import {
  HOLD_MINUTES,
  MAX_ACTIVE_HOLDS_PER_USER,
  holdSeats,
  prepareSale,
  releaseHold,
  rememberCheckoutEmail,
} from '../lib/bookingFlow.js';
import { abandonCheckout, hostKeys, keysForBooking, settlePayment, type SettleResult } from '../lib/payments.js';
import { createOrder, isValidCheckoutSignature } from '../lib/razorpay.js';
import { eventWords } from '../lib/eventWords.js';
import { MAX_PER_BOOKING, MAX_PER_BOOKING_MESSAGE } from '../lib/bookingFlow.js';
import { rateLimit } from '../lib/rateLimit.js';

export const paymentsRouter = Router();
paymentsRouter.use(requireUser);

/** Each checkout opens an order in the host's Razorpay account, so starting one is limited per account. */
const limitCheckouts = rateLimit('checkout', 20, 15 * 60 * 1000, (req) => req.auth?.sub);

const createOrderSchema = z.object({
  eventId: z.string(),
  tierId: z.string(),
  qty: z.number().int().min(1).max(MAX_PER_BOOKING, MAX_PER_BOOKING_MESSAGE),
  promoCode: z.string().trim().optional(),
  formAnswers: z.array(z.record(z.string(), z.unknown())).max(MAX_PER_BOOKING).optional(),
  acceptEventTerms: z.boolean().optional(),
  email: z.string().trim().pipe(z.union([z.literal(''), z.email('Enter a valid email').max(200)])).optional(),
  phone: z.string().trim().max(20).optional(),
});

// POST /payments/create-order: holds the seats and opens a Razorpay order on the host's account.
paymentsRouter.post('/create-order', limitCheckouts, async (req, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    const userId = req.auth!.sub;
    await assertUserAcceptedTerms(userId);

    const sale = await prepareSale(parsed.data, userId);
    if (sale.total <= 0) throw conflict(eventWords(sale.event.category).registration ? 'This registration is free, so no payment is needed' : 'These tickets are free, so no payment is needed');
    const keys = hostKeys(sale.organizer ?? { razorpayKeyId: null, razorpayKeySecretEnc: null });

    const holdExpiresAt = new Date(Date.now() + HOLD_MINUTES * 60 * 1000);
    const booking = await prisma.$transaction(async (tx) => {
      // Counted and held in one locked step: with a separate count, checkouts started at
      // the same moment all saw "none in progress" and could hold far more than the limit.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      const activeHolds = await tx.booking.count({
        where: { userId, status: 'pending', holdExpiresAt: { gt: new Date() } },
      });
      if (activeHolds >= MAX_ACTIVE_HOLDS_PER_USER) {
        throw new HttpError(429, 'You have checkouts in progress. Finish them or try again in a few minutes.');
      }
      return holdSeats(tx, sale, { userId, qty: parsed.data.qty, holdExpiresAt });
    });
    await rememberCheckoutEmail(userId, parsed.data.email);

    // Razorpay is called outside the transaction, so a slow response doesn't lock seats for everyone.
    const amountPaise = sale.total * 100;
    let orderId: string;
    try {
      ({ id: orderId } = await createOrder(keys, {
        amountPaise,
        receipt: booking.orderNo,
        bookingId: booking.id,
      }));
    } catch (err) {
      await releaseHold(booking.id);
      console.error('[payments] order failed', err instanceof Error ? err.message : err);
      throw new HttpError(502, "Couldn't start the payment. Try again.");
    }
    await prisma.booking.update({
      where: { id: booking.id },
      data: { razorpayOrderId: orderId, razorpayKeyId: keys.keyId },
    });

    res.status(201).json({
      order: {
        orderId,
        amountPaise,
        currency: 'INR',
        bookingId: booking.id,
        // Public by design: checkout needs it to open on the host's account.
        keyId: keys.keyId,
        hostName: sale.organizer?.businessName ?? 'Rhoddo',
        holdExpiresAt: holdExpiresAt.toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
});

const verifySchema = z.object({
  bookingId: z.string(),
  razorpayOrderId: z.string(),
  razorpayPaymentId: z.string(),
  razorpaySignature: z.string(),
});

async function loadOwnBooking(bookingId: string, userId: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.userId !== userId) throw notFound('Booking not found');
  return booking;
}

async function respondWithResult(res: import('express').Response, bookingId: string, result: SettleResult) {
  if (result.outcome === 'unpaid') throw conflict("We haven't received this payment");
  if (result.outcome === 'seats_gone') {
    throw conflict(
      result.refunded
        ? 'Tickets sold out before your payment finished. Your money is being refunded.'
        : 'Tickets sold out before your payment finished. The host will refund you.',
    );
  }
  const booking = await prisma.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { tickets: true, event: { include: { tiers: true, venue: true } } },
  });
  res.json({ booking: serializeBooking(booking) });
}

// POST /payments/verify: the app reports a finished payment and gets its tickets.
paymentsRouter.post('/verify', async (req, res, next) => {
  try {
    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    const d = parsed.data;

    const booking = await loadOwnBooking(d.bookingId, req.auth!.sub);
    if (!booking.razorpayOrderId || booking.razorpayOrderId !== d.razorpayOrderId) {
      throw badRequest("This payment doesn't match your booking");
    }
    const keys = await keysForBooking(booking.id);
    const signatureOk = isValidCheckoutSignature({
      orderId: booking.razorpayOrderId,
      paymentId: d.razorpayPaymentId,
      signature: d.razorpaySignature,
      keySecret: keys.keySecret,
    });
    if (!signatureOk) throw badRequest('This payment could not be verified');

    await respondWithResult(res, booking.id, await settlePayment(booking.id, d.razorpayPaymentId));
  } catch (err) {
    next(err);
  }
});

// POST /payments/:bookingId/cancel: the buyer closed checkout.
paymentsRouter.post('/:bookingId/cancel', async (req, res, next) => {
  try {
    const booking = await loadOwnBooking(String(req.params.bookingId), req.auth!.sub);
    const result = await abandonCheckout(booking.id);
    if (result.outcome === 'unpaid') {
      res.json({ ok: true });
      return;
    }
    // They had actually paid, so this is a sale rather than a cancellation.
    await respondWithResult(res, booking.id, result);
  } catch (err) {
    next(err);
  }
});
