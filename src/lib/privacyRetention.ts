// Privacy retention: registration-form answers and uploaded photos (ID cards etc.) are
// kept only as long as the event needs them. Promised in the privacy policy, so keep in step.
//
//   - 30 days after an event ends, every booking's form answers are erased and its photos
//     deleted. The booking itself (who, which pass, what was paid) stays for accounts.
//   - Checkouts that were never paid lose their answers and photos after 7 days.
//   - Photos that no booking points to (abandoned uploads, deleted accounts or hosts) are
//     deleted after 2 days.
// Encrypted database backups keep older copies for up to 6 months, then those go too.

import { prisma } from '../db.js';
import { formImageKeys, type BookingFormAnswers } from './eventForms.js';
import { deletePrivateFormImages, listPrivateFormImages } from './storage.js';

export const FORM_DATA_RETENTION_DAYS = 30;
const UNPAID_RETENTION_DAYS = 7;
const ORPHAN_GRACE_DAYS = 2;
const DAY = 24 * 60 * 60 * 1000;

const keysOf = (raw: string | null) => (raw ? formImageKeys(JSON.parse(raw) as BookingFormAnswers) : []);

/** Erases form answers + photos on the given bookings. Returns [bookings cleared, photos deleted]. */
async function eraseFormData(bookings: Array<{ id: string; formAnswers: string | null }>): Promise<[number, number]> {
  if (!bookings.length) return [0, 0];
  const photos = await deletePrivateFormImages(bookings.flatMap((b) => keysOf(b.formAnswers)));
  await prisma.booking.updateMany({ where: { id: { in: bookings.map((b) => b.id) } }, data: { formAnswers: null } });
  return [bookings.length, photos];
}

export async function runPrivacyRetention(now = Date.now()): Promise<{ ended: number; unpaid: number; photos: number; orphans: number }> {
  // 1) Events that ended more than 30 days ago (endDate if set, else the start date).
  const cutoff = new Date(now - FORM_DATA_RETENTION_DAYS * DAY);
  const endedEvents = await prisma.event.findMany({
    where: { OR: [{ endDate: { lt: cutoff } }, { endDate: null, date: { lt: cutoff } }] },
    select: { id: true },
  });
  const endedBookings = endedEvents.length
    ? await prisma.booking.findMany({
        where: { eventId: { in: endedEvents.map((e) => e.id) }, formAnswers: { not: null } },
        select: { id: true, formAnswers: true },
      })
    : [];
  const [ended, endedPhotos] = await eraseFormData(endedBookings);

  // 2) Checkouts that were never paid.
  const unpaidBookings = await prisma.booking.findMany({
    where: {
      status: { in: ['expired', 'cancelled'] },
      createdAt: { lt: new Date(now - UNPAID_RETENTION_DAYS * DAY) },
      formAnswers: { not: null },
    },
    select: { id: true, formAnswers: true },
  });
  const [unpaid, unpaidPhotos] = await eraseFormData(unpaidBookings);

  // 3) Photos no booking points to any more.
  const stored = await listPrivateFormImages('form/');
  const referenced = new Set(
    (await prisma.booking.findMany({ where: { formAnswers: { not: null } }, select: { formAnswers: true } })).flatMap((b) =>
      keysOf(b.formAnswers),
    ),
  );
  const orphanCutoff = now - ORPHAN_GRACE_DAYS * DAY;
  const orphans = await deletePrivateFormImages(
    stored.filter((o) => !referenced.has(o.key) && o.savedAt.getTime() < orphanCutoff).map((o) => o.key),
  );

  const photos = endedPhotos + unpaidPhotos;
  if (ended || unpaid || orphans) {
    console.log(`[privacy] erased answers on ${ended} past-event and ${unpaid} unpaid bookings; deleted ${photos} photos and ${orphans} orphan photos`);
  }
  return { ended, unpaid, photos, orphans };
}

/** Runs shortly after start-up, then every 12 hours. */
export function startPrivacyRetention(): void {
  const run = () => runPrivacyRetention().catch((err) => console.error('[privacy] retention run failed', err instanceof Error ? err.message : err));
  setTimeout(run, 5 * 60 * 1000).unref();
  setInterval(run, 12 * 60 * 60 * 1000).unref();
}
