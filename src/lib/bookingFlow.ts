// The steps every sale goes through, for free and paid tickets alike:
//   hold seats -> (paid tickets: take payment) -> finalise, which issues the tickets
//                                              or release, which frees the seats again

import { randomBytes } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound, HttpError } from './errors.js';
import { eventHasEnded } from './eventRules.js';
import { computeBookingFee, effectiveCommissionPercent } from './fees.js';
import { formImageKeys, parseStoredForm, validateFormAnswers } from './eventForms.js';
import { privateFormImageExists } from './storage.js';
import { sendPushToUser } from './push.js';
import { sendBookingConfirmationEmail } from './bookingEmail.js';
import { parseIndianPhone } from './phoneOtp.js';
import { eventWords } from './eventWords.js';

type Tx = Prisma.TransactionClient;

/** Most people one registration or booking can cover. Keep in step with the website and app. */
export const MAX_PER_BOOKING = 5;
export const MAX_PER_BOOKING_MESSAGE = `You can add up to ${MAX_PER_BOOKING} people at a time. Make another registration for more.`;

/** How long seats stay reserved while a buyer pays. */
export const HOLD_MINUTES = 15;
/** Stops one person reserving a whole event by repeatedly starting checkout. */
export const MAX_ACTIVE_HOLDS_PER_USER = 3;
/**
 * Most free places one person can hold at one event, across all their bookings. Stops one
 * account taking every free place at a free event, 5 at a time. Paid tickets aren't
 * limited this way: payment already makes that costly.
 */
export const MAX_FREE_PER_PERSON_PER_EVENT = 10;
/** Bookings people should see. Unfinished and abandoned checkouts aren't sales. */
export const VISIBLE_BOOKING_STATUSES = ['confirmed', 'cancelled', 'refunded', 'needs_refund'];

export type SaleInput = {
  eventId: string;
  tierId: string;
  qty: number;
  promoCode?: string;
  /** Answers to the event's registration form: one set per booking, or one per ticket. */
  formAnswers?: unknown;
  /** Where to send the confirmation, for buyers with no email on their profile. */
  email?: string;
  /** Mobile number typed on the website, for the host. Not verified. */
  phone?: string;
  /** The buyer ticked "I accept the event's terms". Required when the event has terms. */
  acceptEventTerms?: boolean;
};

/** True when the event has its own terms that people must accept before registering. */
export const eventHasTerms = (event: { termsText: string; termsPdfUrl: string | null }) =>
  Boolean(event.termsText.trim() || event.termsPdfUrl);

/** Everything that decides whether this sale may happen, and what it costs. */
export async function prepareSale(input: SaleInput, userId?: string) {
  const tier = await prisma.ticketTier.findUnique({
    where: { id: input.tierId },
    include: { event: { include: { form: true, venue: { include: { organizer: true } } } } },
  });
  if (!tier || tier.eventId !== input.eventId) throw notFound('Tier not found for this event');
  const { event } = tier;
  if (!event.published || event.reviewStatus !== 'approved') throw notFound('Event not found');
  if (eventHasEnded(event.date, event.endDate)) throw conflict('This event has already ended');
  if (event.registrationClosesAt && event.registrationClosesAt.getTime() <= Date.now()) {
    throw conflict(`${eventWords(event.category).registration ? 'Registration' : 'Booking'} for this event has closed`);
  }
  if (eventHasTerms(event) && input.acceptEventTerms !== true) {
    // The website always sends it, so this mostly reaches older app versions.
    throw badRequest("Please accept this event's terms and conditions first. In the app? Register on rhoddo.com.");
  }
  const organizer = event.venue.organizer;
  if (organizer && organizer.status !== 'approved') {
    throw conflict(`This event isn't taking ${eventWords(event.category).bookings} right now`);
  }
  if (tier.capacity - tier.sold < input.qty) throw conflict(notEnoughLeft(event.category));
  const formAnswers = validateFormAnswers(
    event.form ? parseStoredForm(event.form) : null,
    input.qty,
    input.formAnswers,
    userId,
    { eventDate: event.date, minAge: tier.minAge, passName: tier.name },
  );
  for (const key of formImageKeys(formAnswers)) {
    if (!(await privateFormImageExists(key))) throw badRequest('One of your files did not upload. Please add it again.');
  }

  const subtotal = tier.priceINR * input.qty;
  const { discount, promoCodeId } = input.promoCode
    ? await applyPromo({ eventId: input.eventId, code: input.promoCode, subtotal, qty: input.qty, userId })
    : { discount: 0, promoCodeId: null };

  return {
    tier,
    event,
    organizer,
    subtotal,
    discount,
    promoCodeId,
    formAnswers,
    eventTermsAcceptedAt: eventHasTerms(event) ? new Date() : null,
    contactEmail: input.email?.trim().toLowerCase() || null,
    contactPhone: input.phone?.trim() ? parseIndianPhone(input.phone) : null,
    total: Math.max(0, subtotal - discount), // what the buyer pays, with no fee on top
  };
}

// ---------- Promo codes ----------
//
// Checked in one place for the price preview, free bookings and paid checkout. Wrong
// codes are counted per account, so nobody can try code after code (FREE100, VIP,
// STAFF...) to find the private discounts hosts give to particular people.

const MAX_PROMO_MISSES = 10;
const PROMO_MISS_WINDOW_MS = 60 * 60 * 1000;
const promoMisses = new Map<string, { count: number; firstAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [key, m] of promoMisses) if (now - m.firstAt > PROMO_MISS_WINDOW_MS) promoMisses.delete(key);
}, 10 * 60 * 1000).unref();

function assertPromoTriesLeft(userId: string | undefined) {
  const m = userId ? promoMisses.get(userId) : undefined;
  if (m && Date.now() - m.firstAt <= PROMO_MISS_WINDOW_MS && m.count >= MAX_PROMO_MISSES) {
    throw new HttpError(429, 'Too many promo codes tried. Please try again in an hour.');
  }
}

function recordPromoMiss(userId: string | undefined) {
  if (!userId) return;
  const m = promoMisses.get(userId);
  if (m && Date.now() - m.firstAt <= PROMO_MISS_WINDOW_MS) m.count += 1;
  else promoMisses.set(userId, { count: 1, firstAt: Date.now() });
}

/** The discount a promo code gives, or a 400 saying why it can't be used. */
export async function applyPromo(args: {
  eventId: string;
  code: string;
  subtotal: number;
  qty: number;
  userId?: string;
}): Promise<{ discount: number; promoCodeId: string }> {
  assertPromoTriesLeft(args.userId);
  const promo = await prisma.promoCode.findUnique({
    where: { eventId_code: { eventId: args.eventId, code: args.code.trim().toUpperCase() } },
  });
  if (!promo) {
    recordPromoMiss(args.userId);
    throw badRequest('Invalid promo code');
  }
  if (!promo.active) throw badRequest('This promo is not active');
  const now = new Date();
  if (promo.startsAt && promo.startsAt > now) throw badRequest('Promo not yet active');
  if (promo.endsAt && promo.endsAt < now) throw badRequest('Promo has expired');
  if (promo.maxRedemptions && promo.redeemedCount >= promo.maxRedemptions) {
    throw badRequest('Promo fully redeemed');
  }
  const discount =
    promo.kind === 'percent'
      ? Math.floor((args.subtotal * promo.amount) / 100)
      : Math.min(args.subtotal, promo.amount * args.qty);
  return { discount: Math.min(discount, args.subtotal), promoCodeId: promo.id };
}

const notEnoughLeft = (category: string) =>
  eventWords(category).registration ? 'Not enough places left' : 'Not enough tickets left';

async function takeSeats(tx: Tx, tierId: string, qty: number): Promise<boolean> {
  const taken = await tx.$executeRaw`
    UPDATE "TicketTier" SET sold = sold + ${qty}
    WHERE id = ${tierId} AND capacity - sold >= ${qty}`;
  return taken === 1;
}

async function takePromo(tx: Tx, promoCodeId: string): Promise<boolean> {
  const taken = await tx.$executeRaw`
    UPDATE "PromoCode" SET "redeemedCount" = "redeemedCount" + 1
    WHERE id = ${promoCodeId}
      AND ("maxRedemptions" IS NULL OR "redeemedCount" < "maxRedemptions")`;
  return taken === 1;
}

/**
 * Order numbers buyers quote, e.g. TSH-CMWZ-3F9A1C07B2. The random part is 10 characters
 * (about a trillion values): the 4 from the event id barely vary, because event ids start
 * with a timestamp, so they add almost nothing.
 */
async function newOrderNo(tx: Tx, eventId: string): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const orderNo = `TSH-${eventId.slice(0, 4).toUpperCase()}-${randomBytes(5).toString('hex').toUpperCase()}`;
    if (!(await tx.booking.findUnique({ where: { orderNo }, select: { id: true } }))) return orderNo;
  }
  throw conflict('Could not create your order. Please try again.');
}

/**
 * Free places: one person can't hold more than MAX_FREE_PER_PERSON_PER_EVENT at one event.
 * Locks the person's row first, so two bookings sent at once are counted one after the other.
 */
export async function assertFreePlacesLeftForPerson(
  tx: Tx,
  args: { userId: string; eventId: string; qty: number; category: string },
) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${args.userId} FOR UPDATE`;
  const held = await tx.booking.aggregate({
    where: { userId: args.userId, eventId: args.eventId, total: 0, status: { in: ['pending', 'confirmed'] } },
    _sum: { qty: true },
  });
  const already = held._sum.qty ?? 0;
  if (already + args.qty > MAX_FREE_PER_PERSON_PER_EVENT) {
    const what = eventWords(args.category).registration ? 'places' : 'tickets';
    const left = Math.max(0, MAX_FREE_PER_PERSON_PER_EVENT - already);
    throw conflict(
      left === 0
        ? `You already have ${already} ${what} for this event, the most one person can have.`
        : `You already have ${already} ${what} for this event. You can add ${left} more.`,
    );
  }
}

/** Reserves the seats and promo and creates a pending booking. */
export async function holdSeats(
  tx: Tx,
  sale: Awaited<ReturnType<typeof prepareSale>>,
  args: { userId: string; qty: number; holdExpiresAt: Date | null },
) {
  if (!(await takeSeats(tx, sale.tier.id, args.qty))) throw conflict(notEnoughLeft(sale.event.category));
  if (sale.promoCodeId && !(await takePromo(tx, sale.promoCodeId))) {
    throw badRequest('Promo fully redeemed');
  }
  return tx.booking.create({
    data: {
      orderNo: await newOrderNo(tx, sale.event.id),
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
      formAnswers: sale.formAnswers ? JSON.stringify(sale.formAnswers) : null,
      eventTermsAcceptedAt: sale.eventTermsAcceptedAt,
      contactEmail: sale.contactEmail,
      contactPhone: sale.contactPhone,
    },
  });
}

/**
 * Turns a pending booking into a confirmed one: works out Rhoddo's fee and issues
 * the tickets. Fees are worked out here, not when seats are held, so abandoned
 * checkouts never affect a host's bill.
 */
export async function finaliseBooking(tx: Tx, bookingId: string, paymentId: string | null) {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { event: { include: { venue: { include: { organizer: true } } } } },
  });
  const organizer = booking.event.venue.organizer;

  // Rhoddo's own venues pay no fee.
  const commissionPercent = organizer
    ? effectiveCommissionPercent(booking.event.commissionPercent, organizer.commissionPercent)
    : 0;
  const platformFeeINR = computeBookingFee(booking.total, commissionPercent);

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
      commissionPercent,
      payoutINR: Math.max(0, booking.total - platformFeeINR),
      ...(paymentId && { paymentRef: paymentId, razorpayPaymentId: paymentId }),
    },
    include: { tickets: true, event: { include: { tiers: true, venue: true } } },
  });
}

/** Frees the seats and promo held by a pending booking. Safe to call twice. */
export async function releaseHold(bookingId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
    if (rows[0]?.status !== 'pending') return;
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
export async function retakeSeats(
  tx: Tx,
  booking: { tierId: string; qty: number; promoCodeId: string | null },
): Promise<boolean> {
  if (!(await takeSeats(tx, booking.tierId, booking.qty))) return false;
  // The buyer has already paid the discounted price, so honour it even if the promo has run out.
  if (booking.promoCodeId) {
    await tx.promoCode.update({
      where: { id: booking.promoCodeId },
      data: { redeemedCount: { increment: 1 } },
    });
  }
  return true;
}

/**
 * Saves an email given at checkout to the buyer's profile, when they have none and no
 * other account uses it. Best effort: the booking keeps its own copy either way.
 */
export async function rememberCheckoutEmail(userId: string, email: string | undefined) {
  const clean = email?.trim().toLowerCase();
  if (!clean) return;
  try {
    const taken = await prisma.user.findUnique({ where: { email: clean }, select: { id: true } });
    if (!taken) await prisma.user.updateMany({ where: { id: userId, email: null }, data: { email: clean } });
  } catch {
    // Someone else claimed it at the same moment. Not worth failing over.
  }
}

/** Tells the buyer their tickets are ready. A push or email failure never affects the sale. */
export function notifyBookingConfirmed(booking: {
  id: string;
  userId: string;
  qty: number;
  tierId: string;
  event: { id: string; title: string; date: Date; category?: string; tiers: Array<{ id: string; name: string }> };
}): void {
  const w = eventWords(booking.event.category);
  // India time, like the confirmation email: the server runs on UTC, which shows the
  // previous day for events between midnight and 5:30 am.
  const when = new Date(booking.event.date).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  });
  const tierName = booking.event.tiers.find((t) => t.id === booking.tierId)?.name ?? (w.registration ? 'Pass' : 'Tickets');
  sendPushToUser({
    userId: booking.userId,
    kind: 'booking_confirmed',
    eventId: booking.event.id,
    title: "You're in!",
    body: `${booking.qty} × ${tierName} for ${booking.event.title} on ${when}. ${w.registration ? 'Show the QR at the start.' : 'Show the QR at the gate.'}`,
    data: { route: `/ticket/${booking.id}`, bookingId: booking.id },
  }).catch((e) => console.error('[push] booking_confirmed', e));
  void sendBookingConfirmationEmail(booking.id);
}
