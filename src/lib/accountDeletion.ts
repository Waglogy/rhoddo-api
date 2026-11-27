// Deleting a buyer's account.
//
// Paid bookings are kept, because they are the host's registrations and money records (and
// Rhoddo's commission): the runner's place, pass and payment stay, but every personal detail
// goes. The account row is kept only to hold those bookings, renamed "Deleted user", with no
// email, phone, Google link or password, and marked deletedAt so old sessions stop working.
// Without paid bookings the account is deleted completely.

import { prisma } from '../db.js';
import { deletePrivateFormImages, listPrivateFormImages } from './storage.js';
import { abandonCheckout, LATE_PAYMENT_WINDOW } from './payments.js';
import { releaseHold } from './bookingFlow.js';
import { conflict } from './errors.js';

/** Booking statuses that are real money records and must survive an account deletion. */
const KEEP_STATUSES = ['confirmed', 'refunded', 'needs_refund'];

export async function deleteUserAccount(userId: string): Promise<'deleted' | 'anonymised' | 'not_found'> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, deletedAt: true } });
  if (!user || user.deletedAt) return 'not_found';

  // A checkout in progress: keep it if they paid (it becomes a sale), otherwise give the seats
  // back. Deleting it outright lost the seats for good and any payment that then arrived.
  const inProgress = await prisma.booking.findMany({
    where: { userId, status: 'pending' },
    select: { id: true, razorpayOrderId: true },
  });
  for (const b of inProgress) {
    try {
      if (b.razorpayOrderId) await abandonCheckout(b.id);
      else await releaseHold(b.id);
    } catch {
      throw conflict('A payment of yours is still being checked. Please try again in a few minutes.');
    }
  }

  // Also kept: recent checkouts a late UPI payment could still arrive on, so it can be
  // matched and the buyer refunded or given their place.
  const lateWindow = { status: 'expired', razorpayOrderId: { not: null }, createdAt: { gt: new Date(Date.now() - LATE_PAYMENT_WINDOW) } };
  const keep = { OR: [{ status: { in: KEEP_STATUSES } }, lateWindow] };
  const paid = await prisma.booking.count({ where: { userId, ...keep } });
  let result: 'deleted' | 'anonymised';
  if (paid === 0) {
    // Cascades to everything else (unpaid checkouts, saved events, devices, notifications).
    await prisma.user.delete({ where: { id: userId } });
    result = 'deleted';
  } else {
    await prisma.$transaction([
      prisma.booking.deleteMany({ where: { userId, NOT: keep } }),
      prisma.booking.updateMany({
        where: { userId },
        data: { formAnswers: null, contactEmail: null, contactPhone: null },
      }),
      prisma.savedEvent.deleteMany({ where: { userId } }),
      prisma.deviceToken.deleteMany({ where: { userId } }),
      prisma.notificationLog.deleteMany({ where: { userId } }),
      prisma.termsAcceptance.deleteMany({ where: { kind: 'user', subjectId: userId } }),
      prisma.user.update({
        where: { id: userId },
        data: {
          name: 'Deleted user',
          email: null,
          phone: null,
          passwordHash: null,
          googleSub: null,
          avatar: null,
          avatarUrl: null,
          gender: null,
          emailVerified: false,
          phoneVerified: false,
          notifPrefs: '',
          termsVersion: null,
          termsAcceptedAt: null,
          deletedAt: new Date(),
        },
      }),
    ]);
    result = 'anonymised';
  }

  // Their registration photos (ID cards etc.). The daily retention run catches any left over.
  try {
    await deletePrivateFormImages((await listPrivateFormImages(`form/${userId}/`)).map((o) => o.key));
  } catch (err) {
    console.error('[privacy] could not delete photos for deleted account', err instanceof Error ? err.message : err);
  }
  return result;
}
