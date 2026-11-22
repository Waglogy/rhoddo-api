// Deleting a buyer's account.
//
// Paid bookings are kept, because they are the host's registrations and money records (and
// Rhoddo's commission): the runner's place, pass and payment stay, but every personal detail
// goes. The account row is kept only to hold those bookings, renamed "Deleted user", with no
// email, phone, Google link or password, and marked deletedAt so old sessions stop working.
// Without paid bookings the account is deleted completely.
import { prisma } from '../db.js';
import { deletePrivateFormImages, listPrivateFormImages } from './storage.js';
/** Booking statuses that are real money records and must survive an account deletion. */
const KEEP_STATUSES = ['confirmed', 'refunded', 'needs_refund'];
export async function deleteUserAccount(userId) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, deletedAt: true } });
    if (!user || user.deletedAt)
        return 'not_found';
    const paid = await prisma.booking.count({ where: { userId, status: { in: KEEP_STATUSES } } });
    let result;
    if (paid === 0) {
        // Cascades to everything else (unpaid checkouts, saved events, devices, notifications).
        await prisma.user.delete({ where: { id: userId } });
        result = 'deleted';
    }
    else {
        await prisma.$transaction([
            prisma.booking.deleteMany({ where: { userId, status: { notIn: KEEP_STATUSES } } }),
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
    }
    catch (err) {
        console.error('[privacy] could not delete photos for deleted account', err instanceof Error ? err.message : err);
    }
    return result;
}
