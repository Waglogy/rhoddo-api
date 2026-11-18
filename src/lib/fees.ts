// Rhoddo pricing.
//
// Buyers never pay Rhoddo a fee. Hosts pay a percentage of each booking:
//   1. An admin sets a host's commission (usually 5-10%) when approving them.
//   2. Every event a host adds is reviewed once by an admin, who sets that event's
//      commission, starting from the host's rate.
//   3. Each confirmed booking costs the host the event's percentage of what the
//      buyer paid, rounded to the nearest rupee. ₹0 bookings cost nothing.

export const MIN_COMMISSION_PERCENT = 0;
export const MAX_COMMISSION_PERCENT = 50;
/** What the admin screens suggest. Not enforced. */
export const TYPICAL_COMMISSION_RANGE = { min: 5, max: 10 };

/** Validates an admin-entered rate and keeps it to two decimal places. */
export function normaliseCommissionPercent(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value < MIN_COMMISSION_PERCENT || value > MAX_COMMISSION_PERCENT) return null;
  return Math.round(value * 100) / 100;
}

/** The rate a booking is charged at: the event's own, else its host's, else nothing. */
export function effectiveCommissionPercent(
  eventPercent: number | null | undefined,
  hostPercent: number | null | undefined,
): number {
  return eventPercent ?? hostPercent ?? 0;
}

/** Rhoddo's fee for one booking. */
export function computeBookingFee(bookingTotalINR: number, commissionPercent: number): number {
  if (bookingTotalINR <= 0 || commissionPercent <= 0) return 0;
  return Math.round((bookingTotalINR * commissionPercent) / 100);
}

/** A host-readable breakdown of what one event has cost so far. */
export function summariseEventFees(args: {
  commissionPercent: number;
  paidTickets: number;
  salesINR: number;
  feesRecordedINR: number;
}) {
  return {
    commissionPercent: args.commissionPercent,
    paidTickets: args.paidTickets,
    salesINR: args.salesINR,
    feeINR: args.feesRecordedINR,
  };
}
