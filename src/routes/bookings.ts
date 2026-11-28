import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireUser } from '../middleware/auth.js';
import { badRequest, notFound, conflict } from '../lib/errors.js';
import { serializeBooking } from '../lib/serialize.js';
import { assertUserAcceptedTerms } from '../lib/legal.js';
import { eventWords } from '../lib/eventWords.js';
import { MAX_PER_BOOKING, MAX_PER_BOOKING_MESSAGE } from '../lib/bookingFlow.js';
import { HttpError } from '../lib/errors.js';
import { rateLimit } from '../lib/rateLimit.js';
import { PUBLIC_EVENT } from '../lib/publicEvents.js';
import {
  VISIBLE_BOOKING_STATUSES,
  applyPromo,
  assertFreePlacesLeftForPerson,
  finaliseBooking,
  holdSeats,
  notifyBookingConfirmed,
  prepareSale,
  rememberCheckoutEmail,
} from '../lib/bookingFlow.js';

export const bookingsRouter = Router();

/** Price previews per IP (on top of the per-account limit on wrong promo codes). */
const limitPreviews = rateLimit('booking-preview', 60, 15 * 60 * 1000);

const createSchema = z.object({
  eventId: z.string(),
  tierId: z.string(),
  qty: z.number().int().min(1).max(MAX_PER_BOOKING, MAX_PER_BOOKING_MESSAGE),
  promoCode: z.string().trim().optional(),
  formAnswers: z.array(z.record(z.string(), z.unknown())).max(MAX_PER_BOOKING).optional(),
  acceptEventTerms: z.boolean().optional(),
  email: z.string().trim().pipe(z.union([z.literal(''), z.email('Enter a valid email').max(200)])).optional(),
  phone: z.string().trim().max(20).optional(),
});

// POST /bookings: free tickets only. Paid tickets go through /payments, so a ticket
// can never be issued without a verified payment.
bookingsRouter.post('/', requireUser, async (req, res, next) => {
  try {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    const { qty } = parsed.data;
    const userId = req.auth!.sub;
    await assertUserAcceptedTerms(userId);

    const sale = await prepareSale(parsed.data, userId);
    if (sale.total > 0) throw conflict(eventWords(sale.event.category).registration ? 'This registration needs to be paid for' : 'These tickets need to be paid for');

    const booking = await prisma.$transaction(async (tx) => {
      await assertFreePlacesLeftForPerson(tx, { userId, eventId: sale.event.id, qty, category: sale.event.category });
      const held = await holdSeats(tx, sale, { userId, qty, holdExpiresAt: null });
      return finaliseBooking(tx, held.id, null);
    });

    await rememberCheckoutEmail(userId, parsed.data.email);
    notifyBookingConfirmed(booking);
    res.status(201).json({ booking: serializeBooking(booking) });
  } catch (err) {
    next(err);
  }
});

// POST /bookings/preview — buyer-side promo preview (no commit)
bookingsRouter.post('/preview', requireUser, limitPreviews, async (req, res, next) => {
  try {
    const schema = z.object({
      eventId: z.string(),
      tierId: z.string(),
      qty: z.number().int().min(1).max(MAX_PER_BOOKING, MAX_PER_BOOKING_MESSAGE),
      promoCode: z.string().trim().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    const { eventId, tierId, qty, promoCode } = parsed.data;

    // Only events people can see and book (so codes can't be tried on hidden events).
    const tier = await prisma.ticketTier.findFirst({ where: { id: tierId, eventId, event: PUBLIC_EVENT } });
    if (!tier) throw notFound('Tier not found for this event');

    const subtotal = tier.priceINR * qty;
    let discount = 0;
    let promoStatus: 'none' | 'applied' | 'invalid' = 'none';
    let message: string | undefined;

    if (promoCode) {
      // Same check as the real sale, so the preview can never promise a different price.
      try {
        ({ discount } = await applyPromo({ eventId, code: promoCode, subtotal, qty, userId: req.auth!.sub }));
        promoStatus = 'applied';
      } catch (err) {
        if (!(err instanceof HttpError) || err.status !== 400) throw err; // e.g. too many tries
        promoStatus = 'invalid';
        message = 'Promo not valid';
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
  } catch (err) {
    next(err);
  }
});

// GET /bookings/me — current user's bookings (upcoming + past)
bookingsRouter.get('/me', requireUser, async (req, res, next) => {
  try {
    const userId = req.auth!.sub;
    const bookings = await prisma.booking.findMany({
      where: { userId, status: { in: VISIBLE_BOOKING_STATUSES } },
      include: {
        tickets: true,
        event: { include: { tiers: true, venue: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ bookings: bookings.map(serializeBooking) });
  } catch (err) {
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
    if (!booking || booking.userId !== req.auth!.sub) throw notFound('Booking not found');
    res.json({ booking: serializeBooking(booking) });
  } catch (err) {
    next(err);
  }
});
