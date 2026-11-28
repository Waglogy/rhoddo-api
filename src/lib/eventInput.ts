// What an event (and its passes) may contain, and the rules for publishing and deleting
// one. Shared by the host panel (routes/organizer.ts) and the admin panel (routes/admin.ts),
// so the two can't drift apart.

import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { badRequest } from './errors.js';
import { LATE_PAYMENT_WINDOW } from './payments.js';

export const url = () => z.string().url().max(1000);

export const tierInputSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(80),
  priceINR: z.number().int().min(0).max(1_000_000),
  perks: z.array(z.string().max(200)).max(20, 'Up to 20 perks per pass').default([]),
  capacity: z.number().int().min(1).default(100),
  /** Youngest age allowed on the event day. Needs a date-of-birth question in the form. */
  minAge: z.number().int().min(1).max(100).nullable().optional(),
});

/**
 * A date the server can read, or a clear 400 (an unreadable one used to cause a 500).
 * Empty is allowed and means "none", as the host forms send it for optional dates.
 */
export const dateText = (message: string) => z.string().refine((v) => v === '' || !Number.isNaN(Date.parse(v)), message);

export const eventSchema = z.object({
  title: z.string().min(1).max(150),
  tagline: z.string().min(1).max(200),
  category: z.string().min(1, 'Please choose a category').max(50),
  district: z.string().min(1).max(80),
  date: z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Enter a valid date'),
  endDate: dateText('Enter a valid end date').optional(),
  venueId: z.string(),
  hostName: z.string().min(1).max(120),
  image: url(),
  gallery: z.array(url()).max(4, 'Add up to 4 extra photos').default([]),
  colorHint: z.string().max(30).default('#C8402B'),
  priceFromINR: z.number().int().min(0),
  about: z.string().min(1).max(20000),
  tags: z.array(z.string().max(40)).max(20, 'Up to 20 tags').default([]),
  published: z.boolean().default(true),
  tiers: z.array(tierInputSchema).min(1).max(20, 'Up to 20 passes per event'),
  slug: z.string().max(200).optional(),
  // The host's own terms, and printable forms. See prepareSale.
  termsText: z.string().max(30000).default(''),
  termsPdfUrl: z.string().url().nullable().optional(),
  consentFormUrl: z.string().url().nullable().optional(),
  registrationClosesAt: z
    .string()
    .refine((v) => !Number.isNaN(Date.parse(v)), 'Enter a valid closing date')
    .nullable()
    .optional(),
});

/**
 * Bookings that keep an event (or venue) from being deleted, because deleting it would delete
 * them too: sales, checkouts in progress, money owed or returned (refunded, cancelled), and
 * recent checkouts a late UPI payment could still arrive on.
 */
export function bookingsBlockingDeletion(where: Prisma.BookingWhereInput) {
  return prisma.booking.count({
    where: {
      AND: [
        where,
        {
          OR: [
            { status: { in: ['confirmed', 'pending', 'needs_refund', 'refunded', 'cancelled'] } },
            {
              status: 'expired',
              razorpayOrderId: { not: null },
              createdAt: { gt: new Date(Date.now() - LATE_PAYMENT_WINDOW) },
            },
          ],
        },
      ],
    },
  });
}

/** An event can't end before it starts. `endDate` may be empty (a one-day event). */
export function assertDatesInOrder(date: Date, endDate: Date | null) {
  if (endDate && endDate.getTime() < date.getTime()) throw badRequest('The end date is before the start date');
}

/** A paid event can't go live until its host can actually take the money. */
export function assertCanSell(org: { razorpayKeyId: string | null }, tiers: Array<{ priceINR: number }>) {
  if (!org.razorpayKeyId && tiers.some((t) => t.priceINR > 0)) {
    throw badRequest('Add your Razorpay keys in Account before publishing a paid event.');
  }
}
