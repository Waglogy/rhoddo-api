// What each host has been charged and paid. Rhoddo collects fees manually for now,
// so an admin records each payment as it arrives.

import type { Prisma } from '@prisma/client';
import { prisma } from '../db.js';

type Db = Prisma.TransactionClient | typeof prisma;

export async function getHostFeeBalance(organizerId: string, db: Db = prisma) {
  const [fees, payments] = await Promise.all([
    db.booking.aggregate({
      where: { status: 'confirmed', event: { venue: { organizerId } } },
      _sum: { platformFeeINR: true, qty: true },
    }),
    db.feePayment.aggregate({
      where: { organizerId },
      _sum: { amountINR: true },
    }),
  ]);
  const feesToDateINR = fees._sum.platformFeeINR ?? 0;
  const paidINR = payments._sum.amountINR ?? 0;
  return {
    ticketsSold: fees._sum.qty ?? 0,
    feesToDateINR,
    paidINR,
    dueINR: Math.max(0, feesToDateINR - paidINR),
  };
}

export function serializeFeePayment(p: {
  id: string;
  amountINR: number;
  note: string | null;
  paidAt: Date;
}) {
  return { id: p.id, amountINR: p.amountINR, note: p.note, paidAt: p.paidAt.toISOString() };
}
