// SQLite stores arrays as JSON strings. Serialize/deserialize helpers.
export const toJson = (arr) => JSON.stringify(arr ?? []);
export const fromJson = (s) => {
    if (!s)
        return [];
    try {
        const v = JSON.parse(s);
        return Array.isArray(v) ? v : [];
    }
    catch {
        return [];
    }
};
// Convert a Prisma Event record to the shape the mobile app expects.
export function serializeEvent(e) {
    return {
        id: e.id,
        title: e.title,
        tagline: e.tagline,
        category: e.category,
        district: e.district,
        date: e.date instanceof Date ? e.date.toISOString() : e.date,
        endDate: e.endDate instanceof Date ? e.endDate.toISOString() : e.endDate,
        venueId: e.venueId,
        hostName: e.hostName,
        image: e.image,
        gallery: fromJson(e.gallery),
        colorHint: e.colorHint,
        priceFromINR: e.priceFromINR,
        about: e.about,
        tags: fromJson(e.tags),
        attendees: e.attendees,
        rating: e.rating,
        published: e.published,
        culturalStatus: e.culturalStatus,
        tiers: (e.tiers ?? []).map((t) => ({
            id: t.id,
            name: t.name,
            priceINR: t.priceINR,
            perks: fromJson(t.perks),
            capacity: t.capacity,
            left: Math.max(0, t.capacity - t.sold),
        })),
        venue: e.venue ? serializeVenue(e.venue) : undefined,
    };
}
export function serializeVenue(v) {
    return {
        id: v.id,
        name: v.name,
        kind: v.kind,
        district: v.district,
        address: v.address,
        image: v.image,
        cover: v.cover,
        rating: v.rating,
        blurb: v.blurb,
    };
}
export function serializeBooking(b) {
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
        tickets: (b.tickets ?? []).map((t) => ({
            id: t.id,
            code: t.code,
            checkedIn: t.checkedIn,
            checkedInAt: t.checkedInAt instanceof Date
                ? t.checkedInAt.toISOString()
                : (t.checkedInAt ?? null),
            tierId: t.tierId,
        })),
    };
}
