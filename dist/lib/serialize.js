// SQLite stores arrays as JSON strings. Serialize/deserialize helpers.
import { networkInterfaces } from 'os';
import { serializeEventForm } from './eventForms.js';
import { r2PublicBaseUrl } from './storage.js';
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
export function publicImageUrl(url) {
    const base = r2PublicBaseUrl() ?? publicApiBase();
    if (!url || !base)
        return url;
    try {
        const { pathname } = new URL(url);
        return pathname.startsWith('/uploads/') ? `${base.replace(/\/$/, '')}${pathname}` : url;
    }
    catch {
        return url;
    }
}
/** This computer's Wi-Fi or network address right now, e.g. 192.168.29.13. */
function currentLanAddress() {
    for (const addresses of Object.values(networkInterfaces())) {
        for (const a of addresses ?? []) {
            if (a.family === 'IPv4' && !a.internal)
                return a.address;
        }
    }
    return null;
}
export function publicApiBase() {
    const configured = process.env.PUBLIC_API_URL?.trim();
    // "auto" (local testing only) follows the computer's current network address, so
    // image links keep working on phones and on this computer after the network changes.
    if (configured === 'auto' && process.env.NODE_ENV !== 'production') {
        const lan = currentLanAddress();
        return lan ? `http://${lan}:${process.env.PORT || 4001}` : '';
    }
    if (configured && configured !== 'auto')
        return configured;
    return process.env.NODE_ENV === 'production' ? 'https://api.rhoddo.com' : '';
}
// Convert a Prisma Event record to the shape the mobile app expects.
export function serializeEvent(e) {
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
        gallery: fromJson(e.gallery).map(publicImageUrl),
        colorHint: e.colorHint,
        // The real lowest ticket price, so a buyer is never shown less than they'd pay.
        priceFromINR: e.tiers?.length
            ? Math.min(...e.tiers.map((t) => t.priceINR))
            : e.priceFromINR,
        about: e.about,
        termsText: e.termsText ?? '',
        termsPdfUrl: e.termsPdfUrl ? publicImageUrl(e.termsPdfUrl) : null,
        consentFormUrl: e.consentFormUrl ? publicImageUrl(e.consentFormUrl) : null,
        registrationClosesAt: e.registrationClosesAt instanceof Date ? e.registrationClosesAt.toISOString() : e.registrationClosesAt ?? null,
        tags: fromJson(e.tags),
        attendees: e.attendees,
        rating: e.rating,
        published: e.published,
        reviewStatus: e.reviewStatus,
        tiers: (e.tiers ?? []).map((t) => ({
            id: t.id,
            name: t.name,
            priceINR: t.priceINR,
            perks: fromJson(t.perks),
            capacity: t.capacity,
            left: Math.max(0, t.capacity - t.sold),
            minAge: t.minAge ?? null,
        })),
        venue: e.venue ? serializeVenue(e.venue) : undefined,
        // Only present when the query loaded it. null = no registration form.
        ...(e.form !== undefined && { form: serializeEventForm(e.form) }),
    };
}
export function serializeVenue(v) {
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
export function serializeBooking(b) {
    return {
        id: b.id,
        orderNo: b.orderNo,
        qty: b.qty,
        subtotal: b.subtotal,
        discount: b.discount ?? 0,
        fee: b.fee, // legacy buyer fee — always 0 going forward
        platformFeeINR: b.platformFeeINR ?? 0,
        commissionPercent: b.commissionPercent ?? null,
        formAnswers: b.formAnswers ? JSON.parse(b.formAnswers) : null,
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
