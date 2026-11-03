// What each host has been charged and paid. Rhoddo collects fees manually for now,
// so an admin records each payment as it arrives.
import { prisma } from '../db.js';
export async function getHostFeeBalance(organizerId, db = prisma) {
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
export function serializeFeePayment(p) {
    return { id: p.id, amountINR: p.amountINR, note: p.note, paidAt: p.paidAt.toISOString() };
}
