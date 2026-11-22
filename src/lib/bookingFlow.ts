// The steps every sale goes through, for free and paid tickets alike:
//   hold seats -> (paid tickets: take payment) -> finalise, which issues the tickets
//                                              or release, which frees the seats again

import { randomBytes } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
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
  let discount = 0;
  let promoCodeId: string | null = null;
  if (input.promoCode) {
    const promo = await prisma.promoCode.findUnique({
      where: { eventId_code: { eventId: input.eventId, code: input.promoCode.toUpperCase() } },
    });
    if (!promo) throw badRequest('Invalid promo code');
    if (!promo.active) throw badRequest('This promo is not active');
    const now = new Date();
    if (promo.startsAt && promo.startsAt > now) throw badRequest('Promo not yet active');
    if (promo.endsAt && promo.endsAt < now) throw badRequest('Promo has expired');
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
    formAnswers,
    eventTermsAcceptedAt: eventHasTerms(event) ? new Date() : null,
    contactEmail: input.email?.trim().toLowerCase() || null,
    contactPhone: input.phone?.trim() ? parseIndianPhone(input.phone) : null,
    total: Math.max(0, subtotal - discount), // what the buyer pays, with no fee on top
  };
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
  const when = new Date(booking.event.date).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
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
