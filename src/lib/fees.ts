// Rhoddo platform fee model.
//
// USP: NO buyer convenience fee. Hosts pay a flat per-ticket commission,
// capped as a % of ticket price so premium tickets aren't punished.
//
// Cultural / monastery / community events are FREE forever — that's the brand.
// New organizers get their first 100 tickets free as a launch credit.

export type FeeRule = {
  perTicketINR: number; // flat per sold ticket
  capPercent: number;   // cap as fraction of ticket price (0..1)
};

// Keyed by Event.category
export const FEE_RULES: Record<string, FeeRule> = {
  cultural:  { perTicketINR: 0,  capPercent: 0    }, // free forever
  festival:  { perTicketINR: 25, capPercent: 0.04 },
  music:     { perTicketINR: 25, capPercent: 0.04 },
  food:      { perTicketINR: 15, capPercent: 0.03 },
  resort:    { perTicketINR: 15, capPercent: 0.03 },
  adventure: { perTicketINR: 20, capPercent: 0.03 },
};

const DEFAULT_RULE: FeeRule = { perTicketINR: 15, capPercent: 0.03 };

/**
 * Compute Rhoddo's commission for a single sold ticket at a given price.
 * Returns the per-ticket fee in whole INR, after applying the percentage cap.
 * Free tickets (price = 0) always cost the host 0.
 */
export function computePerTicketFee(category: string, ticketPriceINR: number): number {
  if (ticketPriceINR <= 0) return 0;
  const rule = FEE_RULES[category] ?? DEFAULT_RULE;
  if (rule.perTicketINR === 0) return 0;
  const capped = Math.floor(ticketPriceINR * rule.capPercent);
  return Math.min(rule.perTicketINR, capped);
}

/**
 * Compute the platform fee for an entire booking, after promo discount has been
 * applied to the subtotal. Honours the organizer's free-ticket credit: any
 * tickets covered by remaining credit cost the host 0.
 *
 * Returns:
 *   platformFeeINR  — total commission Rhoddo takes from the host
 *   freeTicketsUsed — how many tickets to deduct from the organizer's credit
 */
export function computeBookingFee(args: {
  category: string;
  ticketPriceINR: number; // per-ticket effective price after discount (rounded)
  qty: number;
  organizerFreeRemaining: number;
}): { platformFeeINR: number; freeTicketsUsed: number } {
  const { category, ticketPriceINR, qty, organizerFreeRemaining } = args;
  const perTicket = computePerTicketFee(category, ticketPriceINR);
  if (perTicket === 0) {
    return { platformFeeINR: 0, freeTicketsUsed: 0 };
  }
  const freeUsed = Math.max(0, Math.min(qty, organizerFreeRemaining));
  const billable = qty - freeUsed;
  return {
    platformFeeINR: perTicket * billable,
    freeTicketsUsed: freeUsed,
  };
}
