// Admin "Payments": every booking that involved money (or an attempt at it), with filters,
// totals, a CSV download, and a live look-up of the method used from Razorpay.
// There's no separate payments table: the money lives on Booking (see prisma/schema.prisma).
// Mounted under adminRouter, so only admins reach it.

import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { badRequest, notFound } from '../lib/errors.js';
import { hostKeys } from '../lib/payments.js';
import { fetchPayment } from '../lib/razorpay.js';

export const adminPaymentsRouter = Router();

const STATUSES = ['confirmed', 'pending', 'expired', 'cancelled', 'refunded', 'needs_refund'] as const;
const PAGE_SIZE = 50;

/** Filters shared by the list, the totals and the CSV. */
function whereFrom(query: Record<string, unknown>): Prisma.BookingWhereInput {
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
  if (str('hostId')) where.event = { venue: { organizerId: str('hostId') } };

  const from = str('from');
  const to = str('to');
  if (from || to) {
    const range: Prisma.DateTimeFilter = {};
    if (from) range.gte = new Date(`${from}T00:00:00+05:30`);
    if (to) range.lt = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 24 * 60 * 60 * 1000);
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
      ],
    });
  }
  if (and.length) where.AND = and;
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

function serialize(b: Row) {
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
      id: b.user.id,
      name: b.user.name,
      email: b.contactEmail ?? b.user.email,
      phone: b.contactPhone ?? b.user.phone,
    },
  };
}

// GET /admin/payments?status=&eventId=&hostId=&from=YYYY-MM-DD&to=&q=&free=1&page=1
adminPaymentsRouter.get('/', async (req, res, next) => {
  try {
    const where = whereFrom(req.query);
    const page = Math.max(1, Number(req.query.page) || 1);

    const [rows, count, byStatus, events, hosts] = await Promise.all([
      prisma.booking.findMany({ where, include, orderBy: { createdAt: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
      prisma.booking.count({ where }),
      prisma.booking.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
        _sum: { total: true, platformFeeINR: true, payoutINR: true, discount: true },
      }),
      prisma.event.findMany({ select: { id: true, title: true }, orderBy: { date: 'desc' }, take: 200 }),
      prisma.organizer.findMany({ select: { id: true, businessName: true }, orderBy: { businessName: 'asc' } }),
    ]);

    const sum = (status: string, k: 'total' | 'platformFeeINR' | 'payoutINR' | 'discount') =>
      byStatus.find((s) => s.status === status)?._sum[k] ?? 0;
    const cnt = (status: string) => byStatus.find((s) => s.status === status)?._count._all ?? 0;

    res.json({
      payments: rows.map(serialize),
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
        byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])),
      },
      filters: {
        events,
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

// GET /admin/payments/export.csv  (same filters, every row)
adminPaymentsRouter.get('/export.csv', async (req, res, next) => {
  try {
    const rows = await prisma.booking.findMany({ where: whereFrom(req.query), include, orderBy: { createdAt: 'desc' }, take: 20000 });
    const header = [
      'Date (IST)', 'Order', 'Status', 'Event', 'Host', 'Pass', 'Qty', 'Subtotal', 'Discount', 'Promo code',
      'Paid', 'Rhoddo fee', 'Commission %', 'Host payout', 'Buyer', 'Email', 'Phone', 'Razorpay payment ID', 'Razorpay order ID',
    ];
    const lines = [header.map(csvCell).join(',')];
    for (const b of rows.map(serialize)) {
      lines.push(
        [
          new Date(b.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
          b.orderNo, b.status, b.event.title, b.host?.name ?? 'Rhoddo', b.tierName, b.qty, b.subtotal, b.discount, b.promoCode,
          b.total, b.platformFeeINR, b.commissionPercent, b.payoutINR, b.buyer.name, b.buyer.email, b.buyer.phone,
          b.razorpayPaymentId, b.razorpayOrderId,
        ].map(csvCell).join(','),
      );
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

// GET /admin/payments/:id/razorpay — the payment as Razorpay sees it (method, UPI ID, card, bank ref).
// Asked live with the host's keys; nothing is stored.
adminPaymentsRouter.get('/:id/razorpay', async (req, res, next) => {
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: req.params.id },
      include: { event: { include: { venue: { include: { organizer: true } } } } },
    });
    if (!booking) throw notFound('Payment not found');
    if (!booking.razorpayPaymentId) {
      res.json({ razorpay: null, reason: 'No Razorpay payment on this booking (free, or the checkout was not finished).' });
      return;
    }
    const organizer = booking.event.venue.organizer;
    if (!organizer) throw notFound('This event has no host account');
    const p = (await fetchPayment(hostKeys(organizer), booking.razorpayPaymentId)) as unknown as RazorpayPaymentDetails;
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
