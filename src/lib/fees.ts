// Rhoddo pricing, kept deliberately simple for now.
//
// Buyers never pay Rhoddo a fee. Hosts pay, and only like this:
//   1. Every host's first 30 paid tickets are free.
//   2. After that, an event with more than 10 paid tickets costs Rhoddo's fee of
//      ₹9 for each of its tickets not covered by the free allowance.
//   3. Events with 10 or fewer paid tickets cost nothing.
//   4. Cultural events and ₹0 tickets are always free, and don't use the allowance.

export const FREE_TICKET_ALLOWANCE = 30;
export const PER_TICKET_FEE_INR = 9;
export const SMALL_EVENT_MAX_TICKETS = 10;

/** Categories that never pay a fee or use up a host's free tickets. */
const ALWAYS_FREE_CATEGORIES = new Set(['cultural']);

export function isAlwaysFreeCategory(category: string): boolean {
  return ALWAYS_FREE_CATEGORIES.has(category);
}

export type EventFeeHistory = {
  /** Paid tickets already sold for this event (confirmed bookings only). */
  ticketsSold: number;
  /** How many of those were covered by the host's free allowance. */
  freeTicketsUsed: number;
  /** Fees already recorded against this event. */
  feesRecordedINR: number;
};

/**
 * Works out what one new booking adds to a host's bill.
 *
 * The fee is calculated for the whole event, then the amount already recorded is
 * subtracted. So the booking that takes an event past 10 tickets also carries the
 * catch-up for the earlier tickets, and earlier bookings never change.
 */
export function computeBookingFee(args: {
  category: string;
  /** What the buyer pays for this booking, after any promo. */
  bookingTotalINR: number;
  qty: number;
  organizerFreeRemaining: number;
  history: EventFeeHistory;
}): { platformFeeINR: number; freeTicketsUsed: number } {
  const { category, bookingTotalINR, qty, organizerFreeRemaining, history } = args;

  if (isAlwaysFreeCategory(category) || bookingTotalINR <= 0) {
    return { platformFeeINR: 0, freeTicketsUsed: 0 };
  }

  const freeTicketsUsed = Math.max(0, Math.min(qty, organizerFreeRemaining));
  const eventTickets = history.ticketsSold + qty;

  if (eventTickets <= SMALL_EVENT_MAX_TICKETS) {
    return { platformFeeINR: 0, freeTicketsUsed };
  }

  const eventFreeTickets = history.freeTicketsUsed + freeTicketsUsed;
  const eventFeeINR = (eventTickets - eventFreeTickets) * PER_TICKET_FEE_INR;

  return {
    platformFeeINR: Math.max(0, eventFeeINR - history.feesRecordedINR),
    freeTicketsUsed,
  };
}

/** A host-readable breakdown of what one event has cost so far. */
export function summariseEventFees(category: string, history: EventFeeHistory) {
  const { ticketsSold, freeTicketsUsed, feesRecordedINR } = history;
  const alwaysFree = isAlwaysFreeCategory(category);
  const overLimit = !alwaysFree && ticketsSold > SMALL_EVENT_MAX_TICKETS;
  return {
    alwaysFree,
    paidTickets: ticketsSold,
    freeTicketsUsed,
    chargedTickets: overLimit ? Math.max(0, ticketsSold - freeTicketsUsed) : 0,
    feeINR: feesRecordedINR,
    ticketsUntilFeeApplies:
      alwaysFree || overLimit ? null : SMALL_EVENT_MAX_TICKETS + 1 - ticketsSold,
  };
}
