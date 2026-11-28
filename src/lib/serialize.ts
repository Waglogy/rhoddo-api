// SQLite stores arrays as JSON strings. Serialize/deserialize helpers.

import { networkInterfaces } from 'os';

import { serializeEventForm, type BookingFormAnswers } from './eventForms.js';
import { r2PublicBaseUrl } from './storage.js';

export const toJson = (arr: unknown): string => JSON.stringify(arr ?? []);

export const fromJson = <T = unknown>(s: string | null | undefined): T[] => {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
};

/**
 * Uploaded images are saved with whichever address they were uploaded through,
 * which may not work for the person viewing them (localhost means nothing on a
 * phone). Points them at the API's public address instead. Outside images are untouched.
 * Once images are on Cloudflare R2, every /uploads/ link points at R2 instead, including
 * older ones saved with the API's address (their files were copied with the same names).
 */
export function publicImageUrl(url: string): string;
export function publicImageUrl(url: string | null | undefined): string | null | undefined;
export function publicImageUrl(url: string | null | undefined) {
  const base = r2PublicBaseUrl() ?? publicApiBase();
  if (!url || !base) return url;
  try {
    const { pathname } = new URL(url);
    return pathname.startsWith('/uploads/') ? `${base.replace(/\/$/, '')}${pathname}` : url;
  } catch {
    return url;
  }
}

/** This computer's Wi-Fi or network address right now, e.g. 192.168.29.13. */
function currentLanAddress(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const a of addresses ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

export function publicApiBase(): string {
  const configured = process.env.PUBLIC_API_URL?.trim();
  // "auto" (local testing only) follows the computer's current network address, so
  // image links keep working on phones and on this computer after the network changes.
  if (configured === 'auto' && process.env.NODE_ENV !== 'production') {
    const lan = currentLanAddress();
    return lan ? `http://${lan}:${process.env.PORT || 4001}` : '';
  }
  if (configured && configured !== 'auto') return configured;
  return process.env.NODE_ENV === 'production' ? 'https://api.rhoddo.com' : '';
}

/**
 * Perks were once saved split at every comma, so "₹15,000" became "₹15" and "000 / …".
 * Glue a piece that starts with a 2- or 3-digit group back onto the number before it.
 */
export function joinSplitAmounts(perks: string[]): string[] {
  const out: string[] = [];
  for (const perk of perks) {
    const prev = out[out.length - 1];
    // 2 or 3 digits: Indian amounts group in twos above a thousand (₹3,14,000).
    if (prev !== undefined && /\d$/.test(prev) && /^\d{2,3}(?!\d)/.test(perk)) out[out.length - 1] = `${prev},${perk}`;
    else out.push(perk);
  }
  // "₹15, 000" (a space after the comma) reads as two numbers: tidy it to "₹15,000".
  return out.map((p) => p.replace(/(\d),\s+(\d{2,3})(?!\d)/g, '$1,$2'));
}

// Convert a Prisma Event record to the shape the mobile app expects.
export function serializeEvent(e: any) {
  return {
    id: e.id,
    title: e.title,
    slug: e.slug ?? null,
    tagline: e.tagline,
    category: e.category,
    district: e.district,
    date: e.date instanceof Date ? e.date.toISOString() : e.date,
    showFirstRank: e.showFirstRank ?? null,
    // When the event was added, so "newest first" lists work.
    createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt ?? null,
    endDate: e.endDate instanceof Date ? e.endDate.toISOString() : e.endDate,
    venueId: e.venueId,
    hostName: e.hostName,
    image: publicImageUrl(e.image),
    gallery: fromJson<string>(e.gallery).map(publicImageUrl),
    colorHint: e.colorHint,
    // The real lowest ticket price, so a buyer is never shown less than they'd pay.
    priceFromINR: e.tiers?.length
      ? Math.min(...e.tiers.map((t: { priceINR: number }) => t.priceINR))
      : e.priceFromINR,
    about: e.about,
    termsText: e.termsText ?? '',
    termsPdfUrl: e.termsPdfUrl ? publicImageUrl(e.termsPdfUrl) : null,
    consentFormUrl: e.consentFormUrl ? publicImageUrl(e.consentFormUrl) : null,
    registrationClosesAt:
      e.registrationClosesAt instanceof Date ? e.registrationClosesAt.toISOString() : e.registrationClosesAt ?? null,
    tags: fromJson<string>(e.tags),
    attendees: e.attendees,
    rating: e.rating,
    published: e.published,
    reviewStatus: e.reviewStatus,
    tiers: (e.tiers ?? []).map((t: any) => ({
      id: t.id,
      name: t.name,
      priceINR: t.priceINR,
      perks: joinSplitAmounts(fromJson<string>(t.perks)),
      capacity: t.capacity,
      left: Math.max(0, t.capacity - t.sold),
      minAge: t.minAge ?? null,
    })),
    venue: e.venue ? serializeVenue(e.venue) : undefined,
    // Only present when the query loaded it. null = no registration form.
    ...(e.form !== undefined && { form: serializeEventForm(e.form) }),
  };
}

export function serializeVenue(v: any) {
  return {
    id: v.id,
    name: v.name,
    kind: v.kind,
    district: v.district,
    address: v.address,
    image: publicImageUrl(v.image),
    cover: publicImageUrl(v.cover),
    rating: v.rating,
    blurb: v.blurb,
  };
}

/**
 * A booking as a host sees it: the buyer's name and the contact details they gave for this
 * booking, but not their own account email or user id, which they never chose to share
 * with the host (e.g. when booking for a friend). Admins and the buyer get serializeBooking.
 */
export function serializeBookingForHost(b: any) {
  const { userId: _userId, ...full } = serializeBooking(b);
  return {
    ...full,
    user: b.user
      ? { name: b.user.name, email: b.contactEmail ?? b.user.email ?? null, phone: b.contactPhone ?? b.user.phone ?? null }
      : undefined,
  };
}

export function serializeBooking(b: any) {
  return {
    id: b.id,
    orderNo: b.orderNo,
    qty: b.qty,
    subtotal: b.subtotal,
    discount: b.discount ?? 0,
    fee: b.fee, // legacy buyer fee — always 0 going forward
    platformFeeINR: b.platformFeeINR ?? 0,
    commissionPercent: b.commissionPercent ?? null,
    formAnswers: b.formAnswers ? (JSON.parse(b.formAnswers) as BookingFormAnswers) : null,
    payoutINR: b.payoutINR ?? 0,
    total: b.total,
    status: b.status,
    tierId: b.tierId,
    eventId: b.eventId,
    userId: b.userId,
    promoCodeId: b.promoCodeId ?? null,
    createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : b.createdAt,
    // Razorpay's payment ID, so buyers can quote it to their bank or the organiser.
    paymentId: b.razorpayPaymentId ?? null,
    event: b.event ? serializeEvent(b.event) : undefined,
    contactPhone: b.contactPhone ?? null,
    user: b.user ? { id: b.user.id, name: b.user.name, email: b.user.email, phone: b.user.phone ?? null } : undefined,
    tickets: (b.tickets ?? []).map((t: any) => ({
      id: t.id,
      code: t.code,
      checkedIn: t.checkedIn,
      checkedInAt:
        t.checkedInAt instanceof Date
          ? t.checkedInAt.toISOString()
          : (t.checkedInAt ?? null),
      tierId: t.tierId,
    })),
  };
}
