// Rules for editing events that may already have ticket sales, and for the
// one-time admin review every host event needs before it can go live.

import type { Prisma } from '@prisma/client';
import { badRequest, conflict } from './errors.js';
import { toJson } from './serialize.js';

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export type TierInput = {
  id?: string;
  name: string;
  priceINR: number;
  perks: string[];
  capacity: number;
  minAge?: number | null;
};

/**
 * Applies edited tiers without touching existing rows' sales. Bookings and tickets
 * belong to a tier, so a tier with sales must be updated in place, never replaced.
 */
export async function syncEventTiers(
  tx: Prisma.TransactionClient,
  eventId: string,
  tiers: TierInput[]
) {
  const existing = await tx.ticketTier.findMany({
    where: { eventId },
    include: { _count: { select: { bookings: { where: { status: { not: 'expired' } } } } } },
  });
  const unmatched = new Map(existing.map((t) => [t.id, t]));

  for (const input of tiers) {
    const match =
      (input.id && unmatched.get(input.id)) ||
      [...unmatched.values()].find((t) => t.name === input.name);

    const data = {
      name: input.name,
      priceINR: input.priceINR,
      perks: toJson(input.perks),
      capacity: input.capacity,
      minAge: input.minAge ?? null,
    };

    if (match) {
      if (input.capacity < match.sold) {
        throw badRequest(`"${match.name}" has ${match.sold} people signed up, so its capacity can't be lower`);
      }
      unmatched.delete(match.id);
      await tx.ticketTier.update({ where: { id: match.id }, data });
    } else {
      await tx.ticketTier.create({ data: { ...data, eventId } });
    }
  }

  for (const removed of unmatched.values()) {
    if (removed._count.bookings > 0) {
      throw conflict(`"${removed.name}" already has people signed up, so it can't be removed`);
    }
    await tx.ticketTier.delete({ where: { id: removed.id } });
  }
}

/** True once an event's last day has passed. Used to stop past events going live. */
export function eventHasEnded(date: Date, endDate: Date | null): boolean {
  return (endDate ?? date).getTime() < Date.now();
}

export const EVENT_ENDED_MESSAGE = "This event's date has passed. Change the date to publish it.";

/**
 * An event is reviewed once. Later edits keep its approval, but editing a rejected
 * event sends it back for review.
 */
export function reviewStatusAfterHostEdit(previous: ReviewStatus): ReviewStatus {
  return previous === 'rejected' ? 'pending' : previous;
}

export const IN_REVIEW_MESSAGE = 'Rhoddo is reviewing this event. It can go live once approved.';
export const REJECTED_MESSAGE = 'Rhoddo did not approve this event. Edit it to send it for review again.';
