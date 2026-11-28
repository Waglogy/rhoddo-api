// "Payments" for admins (every host) and hosts (only their own events): every booking that
// involved money, with filters, totals, a per-event breakdown, a CSV download, and a live
// look-up of the method used from Razorpay.
// There's no separate payments table: the money lives on Booking (see prisma/schema.prisma).
// Admins: mounted under adminRouter. Hosts: under organizerRouter, scoped to their venues.

import { Router, type Request } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { badRequest, notFound } from '../lib/errors.js';
import { keysForBooking } from '../lib/payments.js';
import { fetchPayment } from '../lib/razorpay.js';
import { getHostFeeBalance } from '../lib/hostFees.js';

/** Which bookings a caller may see: everything (admin) or one host's events. */
type Scope = { where: Prisma.BookingWhereInput; organizerId: string | null };

const STATUSES = ['confirmed', 'pending', 'expired', 'cancelled', 'refunded', 'needs_refund'] as const;
const PAGE_SIZE = 50;
const CSV_MAX_ROWS = 20000;

/** A YYYY-MM-DD day from the filters, as midnight in India. 400 for anything else. */
function istDay(value: string, name: string): Date {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+05:30`) : new Date(NaN);
  if (Number.isNaN(d.getTime())) throw badRequest(`${name} must be a date like 2026-12-05`);
  return d;
}

/** Filters shared by the list, the totals and the CSV. */
function whereFrom(query: Record<string, unknown>, scope: Scope): Prisma.BookingWhereInput {
  const str = (k: string) => (typeof query[k] === 'string' ? (query[k] as string).trim() : '');
  const where: Prisma.BookingWhereInput = {};
  const and: Prisma.BookingWhereInput[] = [];

  const status = str('status');
  if (status && status !== 'all') {
    if (!(STATUSES as readonly string[]).includes(status)) throw badRequest('Unknown status');
    where.status = status;
  }
  // Free registrations aren't payments unless asked for.
  if (str('free') !== '1') where.total = { gt: 0 };
  if (str('eventId')) where.eventId = str('eventId');
  // Hosts only ever see their own events, whatever the query says.
  if (str('hostId') && !scope.organizerId) where.event = { venue: { organizerId: str('hostId') } };

  const from = str('from');
  const to = str('to');
  if (from || to) {
    const range: Prisma.DateTimeFilter = {};
    if (from) range.gte = istDay(from, 'from');
    if (to) range.lt = new Date(istDay(to, 'to').getTime() + 24 * 60 * 60 * 1000);
    where.createdAt = range;
  }

  const q = str('q');
  if (q) {
    and.push({
      OR: [
        { orderNo: { contains: q, mode: 'insensitive' } },
        { razorpayPaymentId: { contains: q } },
        { razorpayOrderId: { contains: q } },
        { contactEmail: { contains: q, mode: 'insensitive' } },
        { contactPhone: { contains: q } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
        { user: { phone: { contains: q } } },
        { user: { name: { contains: q, mode: 'insensitive' } } },
        { userId: q },
      ],
    });
  }
  and.push(scope.where);
  where.AND = and;
  return where;
}

const include = {
  user: { select: { id: true, name: true, email: true, phone: true } },
  tier: { select: { name: true } },
  promoCode: { select: { code: true } },
  event: {
    select: {
      id: true,
      title: true,
      venue: { select: { organizer: { select: { id: true, businessName: true } } } },
    },
  },
} satisfies Prisma.BookingInclude;

type Row = Prisma.BookingGetPayload<{ include: typeof include }>;

/**
 * One payment row. Hosts get only the contact details the buyer gave for this booking:
 * not the buyer's own account email or user id, which the buyer never chose to share with
 * the host (e.g. when booking for a friend). Admins see everything.
 */
function serialize(b: Row, forHost: boolean) {
  return {
    id: b.id,
    orderNo: b.orderNo,
    createdAt: b.createdAt.toISOString(),
    status: b.status,
    qty: b.qty,
    subtotal: b.subtotal,
    discount: b.discount,
    total: b.total,
    platformFeeINR: b.platformFeeINR,
    payoutINR: b.payoutINR,
    commissionPercent: b.commissionPercent,
    promoCode: b.promoCode?.code ?? null,
    razorpayOrderId: b.razorpayOrderId,
    razorpayPaymentId: b.razorpayPaymentId,
    tierName: b.tier.name,
    event: { id: b.event.id, title: b.event.title },
    host: b.event.venue.organizer ? { id: b.event.venue.organizer.id, name: b.event.venue.organizer.businessName } : null,
    buyer: {
      name: b.user.name,
      email: b.contactEmail ?? b.user.email,
      phone: b.contactPhone ?? b.user.phone,
      // Admins only: the account itself, when the booking used a different contact email.
      ...(!forHost && { id: b.user.id, accountEmail: b.user.email }),
    },
  };
}

export function paymentsRouter(scopeFor: (req: Request) => Promise<Scope>) {
  const router = Router();

  // GET /payments?status=&eventId=&hostId=&from=YYYY-MM-DD&to=&q=&free=1&page=1
  router.get('/', async (req, res, next) => {
    try {
      const scope = await scopeFor(req);
      const where = whereFrom(req.query, scope);
      const page = Math.max(1, Number(req.query.page) || 1);
      const confirmedInScope: Prisma.BookingWhereInput = { AND: [scope.where, { status: 'confirmed', total: { gt: 0 } }] };

      const [rows, count, byStatus, events, hosts, perEvent, balance] = await Promise.all([
        prisma.booking.findMany({ where, include, orderBy: { createdAt: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
        prisma.booking.count({ where }),
        prisma.booking.groupBy({
          by: ['status'],
          where,
          _count: { _all: true },
          _sum: { total: true, platformFeeINR: true, payoutINR: true, discount: true },
        }),
        prisma.event.findMany({
          where: scope.organizerId ? { venue: { organizerId: scope.organizerId } } : {},
          select: { id: true, title: true, date: true },
          orderBy: { date: 'desc' },
          take: 200,
        }),
        scope.organizerId
          ? Promise.resolve([])
          : prisma.organizer.findMany({ select: { id: true, businessName: true }, orderBy: { businessName: 'asc' } }),
        // Every event's paid totals (not affected by the filters), for the breakdown table.
        prisma.booking.groupBy({
          by: ['eventId'],
          where: confirmedInScope,
          _count: { _all: true },
          _sum: { qty: true, total: true, platformFeeINR: true, payoutINR: true },
        }),
        scope.organizerId ? getHostFeeBalance(scope.organizerId) : Promise.resolve(null),
      ]);

      const sum = (status: string, k: 'total' | 'platformFeeINR' | 'payoutINR' | 'discount') =>
        byStatus.find((x) => x.status === status)?._sum[k] ?? 0;
      const cnt = (status: string) => byStatus.find((x) => x.status === status)?._count._all ?? 0;
      const titles = new Map(events.map((e) => [e.id, e]));
      const missing = perEvent.filter((e) => !titles.has(e.eventId)).map((e) => e.eventId);
      if (missing.length) {
        for (const e of await prisma.event.findMany({ where: { id: { in: missing } }, select: { id: true, title: true, date: true } })) {
          titles.set(e.id, e);
        }
      }

      res.json({
        payments: rows.map((b) => serialize(b, !!scope.organizerId)),
        page,
        pageSize: PAGE_SIZE,
        count,
        summary: {
          paidCount: cnt('confirmed'),
          collectedINR: sum('confirmed', 'total'),
          rhoddoFeesINR: sum('confirmed', 'platformFeeINR'),
          hostPayoutINR: sum('confirmed', 'payoutINR'),
          discountsINR: sum('confirmed', 'discount'),
          needsRefundCount: cnt('needs_refund'),
          needsRefundINR: sum('needs_refund', 'total'),
          refundedINR: sum('refunded', 'total'),
          unfinishedCount: cnt('pending') + cnt('expired'),
          byStatus: Object.fromEntries(byStatus.map((x) => [x.status, x._count._all])),
        },
        // What this host owes Rhoddo across all events (hosts only).
        feeBalance: balance && { feesToDateINR: balance.feesToDateINR, paidINR: balance.paidINR, dueINR: balance.dueINR },
        byEvent: perEvent
          .map((e) => ({
            eventId: e.eventId,
            title: titles.get(e.eventId)?.title ?? 'Event',
            date: titles.get(e.eventId)?.date.toISOString() ?? null,
            payments: e._count._all,
            people: e._sum.qty ?? 0,
            collectedINR: e._sum.total ?? 0,
            rhoddoFeesINR: e._sum.platformFeeINR ?? 0,
            hostPayoutINR: e._sum.payoutINR ?? 0,
          }))
          .sort((a, b) => b.collectedINR - a.collectedINR),
        filters: {
          events: events.map((e) => ({ id: e.id, title: e.title })),
          hosts: hosts.map((h) => ({ id: h.id, name: h.businessName })),
        },
      });
    } catch (err) {
      next(err);
    }
  });

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Stops spreadsheet apps from running a cell as a formula.
  // Phone numbers like +91… and negative amounts are left alone.
  const safe = /^[=@\t\r]/.test(s) || /^[+-](?![\d\s]+$)/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

  // GET /payments/export.csv  (same filters, every row)
  router.get('/export.csv', async (req, res, next) => {
  try {
    const scope = await scopeFor(req);
    const forHost = !!scope.organizerId;
    // One extra row tells us whether the download had to stop at the limit.
    const found = await prisma.booking.findMany({ where: whereFrom(req.query, scope), include, orderBy: { createdAt: 'desc' }, take: CSV_MAX_ROWS + 1 });
    const cut = found.length > CSV_MAX_ROWS;
    const rows = found.slice(0, CSV_MAX_ROWS);
    // Hosts don't get the buyer's own account details (see serialize).
    const header = [
      'Date (IST)', 'Order', 'Status', 'Event', 'Host', 'Pass', 'Qty', 'Subtotal', 'Discount', 'Promo code',
      'Paid', 'Rhoddo fee', 'Commission %', 'Host payout',
      ...(forHost ? ['Name', 'Email', 'Phone'] : ['User ID', 'User name', 'Account email', 'Contact email', 'Phone']),
      'Razorpay payment ID', 'Razorpay order ID',
    ];
    const lines = [header.map(csvCell).join(',')];
    for (const b of rows.map((r) => serialize(r, forHost))) {
      lines.push(
        [
          new Date(b.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
          b.orderNo, b.status, b.event.title, b.host?.name ?? 'Rhoddo', b.tierName, b.qty, b.subtotal, b.discount, b.promoCode,
          b.total, b.platformFeeINR, b.commissionPercent, b.payoutINR,
          ...(forHost ? [b.buyer.name, b.buyer.email, b.buyer.phone] : [b.buyer.id, b.buyer.name, b.buyer.accountEmail, b.buyer.email, b.buyer.phone]),
          b.razorpayPaymentId, b.razorpayOrderId,
        ].map(csvCell).join(','),
      );
    }
    if (cut) {
      lines.push(csvCell(`Only the newest ${CSV_MAX_ROWS.toLocaleString('en-IN')} rows are included. Choose a shorter date range to get the rest.`));
    }
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="rhoddo-payments-${day}.csv"`);
    res.send('﻿' + lines.join('\r\n') + '\r\n');
  } catch (err) {
    next(err);
  }
});

type RazorpayPaymentDetails = {
  id: string;
  status: string;
  method?: string;
  amount: number;
  fee?: number | null;
  tax?: number | null;
  vpa?: string | null;
  bank?: string | null;
  wallet?: string | null;
  card?: { network?: string; last4?: string; type?: string; issuer?: string | null } | null;
  upi?: { vpa?: string; payer_account_type?: string } | null;
  acquirer_data?: { rrn?: string; upi_transaction_id?: string; bank_transaction_id?: string } | null;
  amount_refunded?: number;
  refund_status?: string | null;
  error_description?: string | null;
  created_at?: number;
};

  // GET /payments/:id/razorpay — the payment as Razorpay sees it (method, UPI ID, card, bank ref).
  // Asked live with the host's keys; nothing is stored.
  router.get('/:id/razorpay', async (req, res, next) => {
  try {
    const scope = await scopeFor(req);
    const booking = await prisma.booking.findFirst({
      where: { AND: [{ id: req.params.id }, scope.where] },
      include: { event: { include: { venue: { include: { organizer: true } } } } },
    });
    if (!booking) throw notFound('Payment not found');
    if (!booking.razorpayPaymentId) {
      res.json({ razorpay: null, reason: 'No Razorpay payment on this booking (free, or the checkout was not finished).' });
      return;
    }
    if (!booking.event.venue.organizer) throw notFound('This event has no host account');
    // The keys this payment was made with, which may be the host's previous ones.
    const p = (await fetchPayment(await keysForBooking(booking.id), booking.razorpayPaymentId)) as unknown as RazorpayPaymentDetails;
    res.json({
      razorpay: {
        id: p.id,
        status: p.status,
        method: p.method ?? null,
        amountINR: p.amount / 100,
        razorpayFeeINR: p.fee != null ? p.fee / 100 : null,
        taxINR: p.tax != null ? p.tax / 100 : null,
        upiId: p.vpa ?? p.upi?.vpa ?? null,
        bank: p.bank ?? null,
        wallet: p.wallet ?? null,
        card: p.card ? { network: p.card.network ?? null, last4: p.card.last4 ?? null, type: p.card.type ?? null, issuer: p.card.issuer ?? null } : null,
        reference: p.acquirer_data?.rrn ?? p.acquirer_data?.upi_transaction_id ?? p.acquirer_data?.bank_transaction_id ?? null,
        refundedINR: (p.amount_refunded ?? 0) / 100,
        refundStatus: p.refund_status ?? null,
        error: p.error_description ?? null,
        createdAt: p.created_at ? new Date(p.created_at * 1000).toISOString() : null,
      },
    });
  } catch (err) {
    next(err);
  }
});

  return router;
}

/** Admins: every host's payments. */
export const adminPaymentsRouter = paymentsRouter(async () => ({ where: {}, organizerId: null }));
