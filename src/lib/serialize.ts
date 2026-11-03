// SQLite stores arrays as JSON strings. Serialize/deserialize helpers.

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
 */
export function publicImageUrl(url: string): string;
export function publicImageUrl(url: string | null | undefined): string | null | undefined;
export function publicImageUrl(url: string | null | undefined) {
  const base =
    process.env.PUBLIC_API_URL ||
    (process.env.NODE_ENV === 'production' ? 'https://api.rhoddo.com' : '');
  if (!url || !base) return url;
  try {
    const { pathname } = new URL(url);
    return pathname.startsWith('/uploads/') ? `${base.replace(/\/$/, '')}${pathname}` : url;
  } catch {
    return url;
  }
}

// Convert a Prisma Event record to the shape the mobile app expects.
export function serializeEvent(e: any) {
  return {
    id: e.id,
    title: e.title,
    tagline: e.tagline,
    category: e.category,
    district: e.district,
    date: e.date instanceof Date ? e.date.toISOString() : e.date,
    showFirstRank: e.showFirstRank ?? null,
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
    tags: fromJson<string>(e.tags),
    attendees: e.attendees,
    rating: e.rating,
    published: e.published,
    culturalStatus: e.culturalStatus,
    tiers: (e.tiers ?? []).map((t: any) => ({
      id: t.id,
      name: t.name,
      priceINR: t.priceINR,
      perks: fromJson<string>(t.perks),
      capacity: t.capacity,
      left: Math.max(0, t.capacity - t.sold),
    })),
    venue: e.venue ? serializeVenue(e.venue) : undefined,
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

export function serializeBooking(b: any) {
  return {
    id: b.id,
    orderNo: b.orderNo,
    qty: b.qty,
    subtotal: b.subtotal,
    discount: b.discount ?? 0,
    fee: b.fee, // legacy buyer fee — always 0 going forward
    platformFeeINR: b.platformFeeINR ?? 0,
    payoutINR: b.payoutINR ?? 0,
    total: b.total,
    status: b.status,
    tierId: b.tierId,
    eventId: b.eventId,
    userId: b.userId,
    promoCodeId: b.promoCodeId ?? null,
    createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : b.createdAt,
    event: b.event ? serializeEvent(b.event) : undefined,
    user: b.user ? { id: b.user.id, name: b.user.name, email: b.user.email } : undefined,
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
