import { onlySent } from '../lib/onlySent.js';
import { assertCategoryAllowed } from '../lib/categories.js';
import { VISIBLE_BOOKING_STATUSES } from '../lib/bookingFlow.js';
import { RazorpayKeysRejected, checkKeys } from '../lib/razorpay.js';
import { encryptSecret } from '../lib/secretBox.js';
import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { prisma } from '../db.js';
import { requireOrganizer } from '../middleware/auth.js';
import { assertPhoneFreeForHost, parseIndianPhone, sendPhoneOtp, verifyPhoneOtp } from '../lib/phoneOtp.js';
import { badRequest, conflict, notFound, forbidden } from '../lib/errors.js';
import { getHostFeeBalance, serializeFeePayment } from '../lib/hostFees.js';
import { hostHasAcceptedTerms, recordTermsAcceptance, termsRequired } from '../lib/legal.js';
import { answersToTable, assertFormChangeKeepsAnswers, eventFormInputSchema, parseStoredForm, serializeEventForm, } from '../lib/eventForms.js';
import { reviewStatusAfterHostEdit, syncEventTiers, eventHasEnded, EVENT_ENDED_MESSAGE, IN_REVIEW_MESSAGE, REJECTED_MESSAGE, } from '../lib/eventRules.js';
import { serializeEvent, serializeVenue, serializeBooking, toJson, } from '../lib/serialize.js';
import { computeBookingFee, effectiveCommissionPercent, summariseEventFees } from '../lib/fees.js';
import { assertSlugFree, cleanSlugInput, uniqueSlugFromTitle } from '../lib/eventSlug.js';
import { isRegistrationEvent } from '../lib/eventWords.js';
import { isAllowedFileType, savePublicImage } from '../lib/storage.js';
import { apiBaseFor, formFileUrls } from '../lib/formFiles.js';
import { paymentsRouter } from './adminPayments.js';
export const organizerRouter = Router();
organizerRouter.use(requireOrganizer);
// ---------- Helper: load + gate the organizer ----------
async function loadApprovedOrganizer(organizerId) {
    const org = await prisma.organizer.findUnique({ where: { id: organizerId } });
    if (!org)
        throw forbidden('Organizer account not found');
    if (org.status === 'suspended')
        throw forbidden('Account suspended');
    if (!hostHasAcceptedTerms(org))
        throw termsRequired('host');
    return org;
}
function gateApproved(orgStatus) {
    if (orgStatus !== 'approved') {
        throw forbidden('Account pending admin approval. You cannot do this yet.');
    }
}
// ---------- Profile ----------
// ---------- Razorpay keys ----------
/** What the host panel may see. The key secret never leaves the server. */
function paymentsSummary(org) {
    return {
        connected: !!org.razorpayKeyId,
        keyId: org.razorpayKeyId,
        mode: org.razorpayKeyId?.startsWith('rzp_live_') ? 'live' : org.razorpayKeyId ? 'test' : null,
        addedAt: org.razorpayKeysAddedAt?.toISOString() ?? null,
    };
}
const razorpayKeysSchema = z.object({
    keyId: z.string().trim().regex(/^rzp_(test|live)_[A-Za-z0-9]+$/, 'Key ID should start with rzp_live_ or rzp_test_'),
    keySecret: z.string().trim().min(8, 'Enter your Key Secret').max(200),
});
/** Payments use the current keys, so they can't change while a buyer is mid-checkout. */
async function assertNoCheckoutsInProgress(organizerId) {
    const inProgress = await prisma.booking.count({
        where: { status: 'pending', event: { venue: { organizerId } } },
    });
    if (inProgress > 0) {
        throw conflict('Buyers are checking out right now. Try again in about 15 minutes.');
    }
}
organizerRouter.put('/payments/razorpay', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const parsed = razorpayKeysSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { keyId, keySecret } = parsed.data;
        if (process.env.NODE_ENV === 'production' && keyId.startsWith('rzp_test_')) {
            throw badRequest('Test keys take no real money. Use your live keys, which start with rzp_live_.');
        }
        if (keyId !== org.razorpayKeyId)
            await assertNoCheckoutsInProgress(org.id);
        try {
            await checkKeys({ keyId, keySecret });
        }
        catch (err) {
            if (err instanceof RazorpayKeysRejected) {
                throw badRequest("Razorpay didn't accept these keys. Check them and try again.");
            }
            throw err;
        }
        const updated = await prisma.organizer.update({
            where: { id: org.id },
            data: {
                razorpayKeyId: keyId,
                razorpayKeySecretEnc: encryptSecret(keySecret),
                razorpayKeysAddedAt: new Date(),
            },
        });
        res.json({ payments: paymentsSummary(updated) });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.delete('/payments/razorpay', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertNoCheckoutsInProgress(org.id);
        const livePaidEvents = await prisma.event.count({
            where: {
                published: true,
                venue: { organizerId: org.id },
                tiers: { some: { priceINR: { gt: 0 } } },
            },
        });
        if (livePaidEvents > 0) {
            throw conflict('Unpublish your paid events before removing your keys.');
        }
        const updated = await prisma.organizer.update({
            where: { id: org.id },
            data: { razorpayKeyId: null, razorpayKeySecretEnc: null, razorpayKeysAddedAt: null },
        });
        res.json({ payments: paymentsSummary(updated) });
    }
    catch (err) {
        next(err);
    }
});
// GET /organizer/payments (+ /export.csv, /:id/razorpay): this host's payments only.
organizerRouter.use('/payments', paymentsRouter(async (req) => {
    const org = await loadApprovedOrganizer(req.auth.sub);
    return { where: { event: { venue: { organizerId: org.id } } }, organizerId: org.id };
}));
// POST /organizer/accept-terms: the host accepted the current Host Terms. Not gated,
// because a host who hasn't accepted yet needs it to get in.
organizerRouter.post('/accept-terms', async (req, res, next) => {
    try {
        const org = await prisma.organizer.findUnique({ where: { id: req.auth.sub } });
        if (!org)
            throw forbidden('Organizer account not found');
        const { version, acceptedAt } = await recordTermsAcceptance('host', org.id, req);
        res.json({ ok: true, version, acceptedAt: acceptedAt.toISOString() });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.get('/me', async (req, res, next) => {
    try {
        // Not gated: a suspended host still needs to see that they're suspended.
        const org = await prisma.organizer.findUnique({ where: { id: req.auth.sub } });
        if (!org)
            throw forbidden('Organizer account not found');
        // Hosts with only sports events see "Registrations"; mixed hosts see both words.
        const categories = await prisma.event.findMany({
            where: { venue: { organizerId: org.id } },
            select: { category: true },
            distinct: ['category'],
        });
        const regCount = categories.filter((c) => isRegistrationEvent(c.category)).length;
        const wording = regCount === 0 ? 'booking' : regCount === categories.length ? 'registration' : 'mixed';
        res.json({
            organizer: {
                wording,
                payments: paymentsSummary(org),
                id: org.id,
                email: org.email,
                name: org.name,
                businessName: org.businessName,
                phone: org.phone,
                phoneVerified: org.phoneVerified,
                status: org.status,
                commissionPercent: org.commissionPercent,
                termsAccepted: hostHasAcceptedTerms(org),
                createdAt: org.createdAt.toISOString(),
                approvedAt: org.approvedAt?.toISOString() ?? null,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
const profileSchema = z.object({
    name: z.string().min(1).max(80).optional(),
    businessName: z.string().min(1).max(120).optional(),
    phone: z.string().optional(),
});
organizerRouter.put('/me', async (req, res, next) => {
    try {
        const parsed = profileSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { phone: rawPhone, ...profile } = parsed.data;
        const current = await loadApprovedOrganizer(req.auth.sub);
        // A blank phone leaves the number alone. A new number has to be verified again.
        const phone = rawPhone?.trim() ? parseIndianPhone(rawPhone) : undefined;
        const phoneChanged = phone !== undefined && phone !== current.phone;
        if (phoneChanged)
            await assertPhoneFreeForHost(phone, current.id);
        const updated = await prisma.organizer.update({
            where: { id: current.id },
            data: {
                ...profile,
                ...(phoneChanged && { phone, phoneVerified: false }),
            },
        });
        res.json({
            organizer: {
                id: updated.id,
                email: updated.email,
                name: updated.name,
                businessName: updated.businessName,
                phone: updated.phone,
                phoneVerified: updated.phoneVerified,
                status: updated.status,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Phone verification ----------
organizerRouter.post('/phone/request', async (req, res, next) => {
    try {
        const parsed = z.object({ phone: z.string().min(1) }).safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Mobile number is required');
        const phone = parseIndianPhone(parsed.data.phone);
        const org = await loadApprovedOrganizer(req.auth.sub);
        if (org.phoneVerified && org.phone === phone) {
            throw badRequest('This number is already verified');
        }
        await assertPhoneFreeForHost(phone, org.id);
        await sendPhoneOtp(phone);
        res.json({ ok: true, phone });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.post('/phone/verify', async (req, res, next) => {
    try {
        const parsed = z
            .object({
            phone: z.string().min(1),
            code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
        })
            .safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const phone = parseIndianPhone(parsed.data.phone);
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertPhoneFreeForHost(phone, org.id);
        await verifyPhoneOtp(phone, parsed.data.code);
        const updated = await prisma.organizer.update({
            where: { id: org.id },
            data: { phone, phoneVerified: true },
        });
        res.json({ ok: true, phone: updated.phone, phoneVerified: updated.phoneVerified });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Image upload (same as admin) ----------
// Kept in memory, then saved to R2 (or the server disk without R2 settings). See lib/storage.ts.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 }, // 8MB
    fileFilter: (_req, file, cb) => {
        // PDFs are for event terms and consent forms.
        if (!isAllowedFileType(file.mimetype)) {
            return cb(new Error('Upload a JPG, PNG, WebP or HEIC image, or a PDF'));
        }
        cb(null, true);
    },
});
organizerRouter.post('/upload', upload.single('file'), async (req, res, next) => {
    try {
        if (!req.file)
            throw badRequest('No file');
        const saved = await savePublicImage(req.file, `${req.protocol}://${req.get('host')}`, true);
        res.status(201).json(saved);
    }
    catch (err) {
        next(err);
    }
});
// ---------- Dashboard stats (org-scoped) ----------
organizerRouter.get('/stats', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        // All venues owned by this organizer
        const venues = await prisma.venue.findMany({
            where: { organizerId: org.id },
            select: { id: true },
        });
        const venueIds = venues.map((v) => v.id);
        // All events at those venues
        const events = await prisma.event.findMany({
            where: { venueId: { in: venueIds } },
            select: { id: true },
        });
        const eventIds = events.map((e) => e.id);
        const [bookingsCount, upcomingEvents, agg] = await Promise.all([
            prisma.booking.count({ where: { eventId: { in: eventIds }, status: { in: VISIBLE_BOOKING_STATUSES } } }),
            prisma.event.count({
                where: {
                    venueId: { in: venueIds },
                    date: { gte: new Date() },
                    published: true,
                },
            }),
            prisma.booking.aggregate({
                where: { eventId: { in: eventIds }, status: 'confirmed' },
                _sum: {
                    subtotal: true,
                    discount: true,
                    platformFeeINR: true,
                    payoutINR: true,
                    total: true,
                },
            }),
        ]);
        const balance = await getHostFeeBalance(org.id);
        const recentBookings = await prisma.booking.findMany({
            where: { eventId: { in: eventIds }, status: { in: VISIBLE_BOOKING_STATUSES } },
            take: 8,
            orderBy: { createdAt: 'desc' },
            include: {
                event: { include: { tiers: true, venue: true } },
                user: true,
            },
        });
        res.json({
            stats: {
                venues: venueIds.length,
                events: eventIds.length,
                upcomingEvents,
                bookings: bookingsCount,
                grossSalesINR: agg._sum.total ?? 0,
                platformFeeINR: agg._sum.platformFeeINR ?? 0,
                feesPaidINR: balance.paidINR,
                feesDueINR: balance.dueINR,
                payoutINR: (agg._sum.total ?? 0) - (agg._sum.platformFeeINR ?? 0),
                discountGivenINR: agg._sum.discount ?? 0,
                commissionPercent: org.commissionPercent,
                status: org.status,
            },
            recentBookings: recentBookings.map(serializeBooking),
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Venues (organizer-owned) ----------
const venueSchema = z.object({
    name: z.string().min(1),
    kind: z.enum(['restaurant', 'resort', 'hall', 'monastery', 'outdoor']),
    district: z.string().min(1),
    address: z.string().min(1),
    image: z.string().url(),
    cover: z.string().url(),
    blurb: z.string().min(1),
});
organizerRouter.get('/venues', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const venues = await prisma.venue.findMany({
            where: { organizerId: org.id },
            orderBy: { createdAt: 'desc' },
            include: { _count: { select: { events: true } } },
        });
        res.json({
            venues: venues.map((v) => ({
                ...serializeVenue(v),
                eventCount: v._count.events,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.post('/venues', async (req, res, next) => {
    try {
        // Hosts can set up venues before approval. Public routes hide them until then.
        const org = await loadApprovedOrganizer(req.auth.sub);
        const parsed = venueSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const venue = await prisma.venue.create({
            data: { ...parsed.data, organizerId: org.id },
        });
        res.status(201).json({ venue: serializeVenue(venue) });
    }
    catch (err) {
        next(err);
    }
});
async function assertVenueOwned(organizerId, venueId) {
    const v = await prisma.venue.findUnique({ where: { id: venueId } });
    if (!v)
        throw notFound('Venue not found');
    if (v.organizerId !== organizerId)
        throw forbidden('Not your venue');
    return v;
}
organizerRouter.get('/venues/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const venue = await assertVenueOwned(org.id, String(req.params.id));
        res.json({ venue: serializeVenue(venue) });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.put('/venues/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertVenueOwned(org.id, String(req.params.id));
        const parsed = venueSchema.partial().safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const venue = await prisma.venue.update({
            where: { id: String(req.params.id) },
            data: onlySent(parsed.data, req.body),
        });
        res.json({ venue: serializeVenue(venue) });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.delete('/venues/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertVenueOwned(org.id, String(req.params.id));
        const sold = await prisma.booking.count({
            where: { status: { in: ['confirmed', 'pending', 'needs_refund'] }, event: { venueId: String(req.params.id) } },
        });
        if (sold > 0) {
            throw conflict("This venue has events people have signed up for, so it can't be deleted.");
        }
        await prisma.venue.delete({ where: { id: String(req.params.id) } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Events (scoped through venue ownership) ----------
const tierInputSchema = z.object({
    id: z.string().optional(),
    name: z.string().min(1),
    priceINR: z.number().int().min(0),
    perks: z.array(z.string()).default([]),
    capacity: z.number().int().min(1).default(100),
    /** Youngest age allowed on the event day. Needs a date-of-birth question in the form. */
    minAge: z.number().int().min(1).max(100).nullable().optional(),
});
const eventSchema = z.object({
    title: z.string().min(1),
    tagline: z.string().min(1),
    category: z.string().min(1, 'Please choose a category'),
    district: z.string().min(1),
    date: z.string(),
    endDate: z.string().optional(),
    venueId: z.string(),
    hostName: z.string().min(1),
    image: z.string().url(),
    gallery: z.array(z.string().url()).max(4, 'Add up to 4 extra photos').default([]),
    colorHint: z.string().default('#C8402B'),
    priceFromINR: z.number().int().min(0),
    about: z.string().min(1),
    tags: z.array(z.string()).default([]),
    published: z.boolean().default(true),
    tiers: z.array(tierInputSchema).min(1),
    slug: z.string().max(200).optional(),
    // The host's own terms, and printable forms. See prepareSale.
    termsText: z.string().max(30000).default(''),
    termsPdfUrl: z.string().url().nullable().optional(),
    consentFormUrl: z.string().url().nullable().optional(),
    registrationClosesAt: z
        .string()
        .refine((v) => !Number.isNaN(Date.parse(v)), 'Enter a valid closing date')
        .nullable()
        .optional(),
});
async function eventFeeSummaries(events, hostPercent) {
    const rows = await prisma.booking.groupBy({
        by: ['eventId'],
        where: {
            eventId: { in: events.map((e) => e.id) },
            status: 'confirmed',
            total: { gt: 0 },
        },
        _sum: { qty: true, total: true, platformFeeINR: true },
    });
    const byEvent = new Map(rows.map((r) => [r.eventId, r._sum]));
    return new Map(events.map((e) => {
        const sum = byEvent.get(e.id);
        return [
            e.id,
            summariseEventFees({
                commissionPercent: effectiveCommissionPercent(e.commissionPercent, hostPercent),
                paidTickets: sum?.qty ?? 0,
                salesINR: sum?.total ?? 0,
                feesRecordedINR: sum?.platformFeeINR ?? 0,
            }),
        ];
    }));
}
async function ownedVenueIds(organizerId) {
    const venues = await prisma.venue.findMany({
        where: { organizerId },
        select: { id: true },
    });
    return venues.map((v) => v.id);
}
function confirmedBookingCount(eventId) {
    // Includes checkouts in progress, whose buyers may be paying right now.
    return prisma.booking.count({ where: { eventId, status: { in: ['confirmed', 'pending', 'needs_refund'] } } });
}
organizerRouter.get('/events', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const venueIds = await ownedVenueIds(org.id);
        const events = await prisma.event.findMany({
            where: { venueId: { in: venueIds } },
            include: { tiers: true, venue: true, _count: { select: { bookings: { where: { status: { in: VISIBLE_BOOKING_STATUSES } } } } } },
            orderBy: { date: 'desc' },
        });
        const fees = await eventFeeSummaries(events, org.commissionPercent);
        res.json({
            events: events.map((e) => ({
                ...serializeEvent(e),
                bookingCount: e._count.bookings,
                published: e.published,
                fees: fees.get(e.id),
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.get('/events/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const event = await prisma.event.findUnique({
            where: { id: String(req.params.id) },
            include: { tiers: true, venue: true, promoCodes: true, form: true },
        });
        if (!event)
            throw notFound('Event not found');
        if (event.venue.organizerId !== org.id)
            throw forbidden('Not your event');
        const fees = await eventFeeSummaries([event], org.commissionPercent);
        res.json({
            event: {
                ...serializeEvent(event),
                fees: fees.get(event.id),
                categoryLocked: (await confirmedBookingCount(event.id)) > 0,
            },
            promoCodes: event.promoCodes,
        });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.post('/events', async (req, res, next) => {
    try {
        // Hosts can save events before approval, but only as drafts.
        const org = await loadApprovedOrganizer(req.auth.sub);
        const parsed = eventSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        await assertVenueOwned(org.id, d.venueId);
        await assertCategoryAllowed(d.category);
        const slug = d.slug ? cleanSlugInput(d.slug) : await uniqueSlugFromTitle(prisma, d.title);
        if (d.slug)
            await assertSlugFree(prisma, slug);
        // Every new event waits for an admin's review, so it starts as a draft.
        const event = await prisma.event.create({
            data: {
                title: d.title,
                slug,
                tagline: d.tagline,
                category: d.category,
                district: d.district,
                date: new Date(d.date),
                endDate: d.endDate ? new Date(d.endDate) : null,
                venueId: d.venueId,
                hostName: d.hostName,
                image: d.image,
                gallery: toJson(d.gallery),
                colorHint: d.colorHint,
                priceFromINR: d.priceFromINR,
                about: d.about,
                termsText: d.termsText.trim(),
                termsPdfUrl: d.termsPdfUrl ?? null,
                consentFormUrl: d.consentFormUrl ?? null,
                registrationClosesAt: d.registrationClosesAt ? new Date(d.registrationClosesAt) : null,
                tags: toJson(d.tags),
                published: false,
                reviewStatus: 'pending',
                tiers: {
                    create: d.tiers.map((t) => ({
                        name: t.name,
                        priceINR: t.priceINR,
                        perks: toJson(t.perks),
                        capacity: t.capacity,
                        minAge: t.minAge ?? null,
                    })),
                },
            },
            include: { tiers: true, venue: true },
        });
        res.status(201).json({ event: serializeEvent(event) });
    }
    catch (err) {
        next(err);
    }
});
async function assertEventOwned(organizerId, eventId) {
    const ev = await prisma.event.findUnique({
        where: { id: eventId },
        include: { venue: true },
    });
    if (!ev)
        throw notFound('Event not found');
    if (ev.venue.organizerId !== organizerId)
        throw forbidden('Not your event');
    return ev;
}
const publishSchema = z.object({ published: z.boolean() });
/** A paid event can't go live until its host can actually take the money. */
function assertCanSell(org, tiers) {
    if (!org.razorpayKeyId && tiers.some((t) => t.priceINR > 0)) {
        throw badRequest('Add your Razorpay keys in Account before publishing a paid event.');
    }
}
organizerRouter.patch('/events/:id/publish', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        gateApproved(org.status);
        await assertEventOwned(org.id, String(req.params.id));
        const parsed = publishSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('published must be true or false');
        const current = await prisma.event.findUniqueOrThrow({ where: { id: String(req.params.id) } });
        if (parsed.data.published) {
            if (current.reviewStatus === 'pending')
                throw badRequest(IN_REVIEW_MESSAGE);
            if (current.reviewStatus === 'rejected')
                throw badRequest(REJECTED_MESSAGE);
            if (!current.published && eventHasEnded(current.date, current.endDate)) {
                throw badRequest(EVENT_ENDED_MESSAGE);
            }
            assertCanSell(org, await prisma.ticketTier.findMany({ where: { eventId: current.id } }));
        }
        const event = await prisma.event.update({
            where: { id: current.id },
            data: { published: parsed.data.published },
            include: { tiers: true, venue: true },
        });
        res.json({ event: serializeEvent(event) });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.put('/events/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertEventOwned(org.id, String(req.params.id));
        const current = await prisma.event.findUniqueOrThrow({ where: { id: String(req.params.id) } });
        const parsed = eventSchema.partial().safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = onlySent(parsed.data, req.body);
        if (d.venueId)
            await assertVenueOwned(org.id, d.venueId);
        const category = d.category ?? current.category;
        await assertCategoryAllowed(category, current.category);
        if (category !== current.category && (await confirmedBookingCount(current.id)) > 0) {
            throw conflict("The category can't change once people have signed up");
        }
        // Older events get a link name the first time they're saved.
        const slug = d.slug
            ? cleanSlugInput(d.slug)
            : current.slug ?? (await uniqueSlugFromTitle(prisma, d.title ?? current.title));
        if (d.slug)
            await assertSlugFree(prisma, slug, current.id);
        const reviewStatus = reviewStatusAfterHostEdit(current.reviewStatus);
        const wantsPublished = d.published ?? current.published;
        const published = reviewStatus === 'approved' && org.status === 'approved' ? wantsPublished : false;
        if (published && !current.published) {
            const date = d.date !== undefined ? new Date(d.date) : current.date;
            const endDate = d.endDate !== undefined ? new Date(d.endDate) : current.endDate;
            if (eventHasEnded(date, endDate))
                throw badRequest(EVENT_ENDED_MESSAGE);
        }
        if (published) {
            assertCanSell(org, d.tiers ?? (await prisma.ticketTier.findMany({ where: { eventId: current.id } })));
        }
        const event = await prisma.$transaction(async (tx) => {
            const updated = await tx.event.update({
                where: { id: String(req.params.id) },
                data: {
                    ...(d.title !== undefined && { title: d.title }),
                    ...(d.tagline !== undefined && { tagline: d.tagline }),
                    ...(d.category !== undefined && { category: d.category }),
                    ...(d.district !== undefined && { district: d.district }),
                    ...(d.date !== undefined && { date: new Date(d.date) }),
                    ...(d.endDate !== undefined && { endDate: d.endDate ? new Date(d.endDate) : null }),
                    ...(d.venueId !== undefined && { venueId: d.venueId }),
                    ...(d.hostName !== undefined && { hostName: d.hostName }),
                    ...(d.image !== undefined && { image: d.image }),
                    ...(d.gallery !== undefined && { gallery: toJson(d.gallery) }),
                    ...(d.colorHint !== undefined && { colorHint: d.colorHint }),
                    ...(d.priceFromINR !== undefined && { priceFromINR: d.priceFromINR }),
                    ...(d.about !== undefined && { about: d.about }),
                    ...(d.termsText !== undefined && { termsText: d.termsText.trim() }),
                    ...(d.termsPdfUrl !== undefined && { termsPdfUrl: d.termsPdfUrl }),
                    ...(d.consentFormUrl !== undefined && { consentFormUrl: d.consentFormUrl }),
                    ...(d.registrationClosesAt !== undefined && {
                        registrationClosesAt: d.registrationClosesAt ? new Date(d.registrationClosesAt) : null,
                    }),
                    ...(d.tags !== undefined && { tags: toJson(d.tags) }),
                    slug,
                    published,
                    reviewStatus,
                },
            });
            if (d.tiers)
                await syncEventTiers(tx, updated.id, d.tiers);
            return tx.event.findUnique({
                where: { id: updated.id },
                include: { tiers: true, venue: true },
            });
        });
        res.json({ event: serializeEvent(event) });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.delete('/events/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertEventOwned(org.id, String(req.params.id));
        if ((await confirmedBookingCount(String(req.params.id))) > 0) {
            throw conflict('People have signed up for this event, so it can\'t be deleted. Unpublish it instead.');
        }
        await prisma.event.delete({ where: { id: String(req.params.id) } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Bookings (org-scoped) ----------
organizerRouter.get('/bookings', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const venueIds = await ownedVenueIds(org.id);
        const bookings = await prisma.booking.findMany({
            where: { event: { venueId: { in: venueIds } }, status: { in: VISIBLE_BOOKING_STATUSES } },
            take: 200,
            include: {
                event: { include: { tiers: true, venue: true } },
                user: true,
            },
            orderBy: { createdAt: 'desc' },
        });
        // Links to form images, valid for an hour (the page is reloaded to get fresh ones).
        const fileUrls = await formFileUrls(bookings.map((b) => b.formAnswers), apiBaseFor(req));
        res.json({ bookings: bookings.map(serializeBooking), formFileUrls: fileUrls });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Registration form ----------
organizerRouter.put('/events/:id/form', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const event = await assertEventOwned(org.id, String(req.params.id));
        const parsed = eventFormInputSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid form');
        const d = parsed.data;
        const form = await prisma.$transaction(async (tx) => {
            // Locks the event so a sale can't slip in between the check and the save.
            await tx.$queryRaw `SELECT id FROM "Event" WHERE id = ${event.id} FOR UPDATE`;
            const existing = await tx.eventForm.findUnique({ where: { eventId: event.id } });
            const sold = await tx.booking.count({
                where: { eventId: event.id, status: { in: ['confirmed', 'pending', 'needs_refund'] } },
            });
            if (sold > 0)
                assertFormChangeKeepsAnswers(existing ? parseStoredForm(existing) : null, d);
            const data = {
                name: d.name,
                description: d.description,
                perTicket: d.perTicket,
                fields: JSON.stringify(d.fields),
            };
            return tx.eventForm.upsert({
                where: { eventId: event.id },
                create: { ...data, eventId: event.id },
                update: data,
            });
        });
        res.json({ form: serializeEventForm(form) });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.delete('/events/:id/form', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const event = await assertEventOwned(org.id, String(req.params.id));
        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw `SELECT id FROM "Event" WHERE id = ${event.id} FOR UPDATE`;
            const existing = await tx.eventForm.findUnique({ where: { eventId: event.id } });
            if (!existing)
                return;
            const sold = await tx.booking.count({
                where: { eventId: event.id, status: { in: ['confirmed', 'pending', 'needs_refund'] } },
            });
            if (sold > 0)
                assertFormChangeKeepsAnswers(parseStoredForm(existing), null);
            await tx.eventForm.delete({ where: { id: existing.id } });
        });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
/** Every attendee's answers as a spreadsheet, one row per person. */
/** Every registration as one row per person, with form answers as columns. */
export async function registrationTable(eventId, apiBase, linkSeconds) {
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId }, include: { form: true } });
    const bookings = await prisma.booking.findMany({
        where: { eventId, status: { in: VISIBLE_BOOKING_STATUSES } },
        include: { tier: true, user: true },
        orderBy: { createdAt: 'asc' },
    });
    const form = event.form
        ? parseStoredForm(event.form)
        : { name: 'Attendees', description: '', perTicket: false, fields: [] };
    const table = answersToTable(form, bookings.map((b) => ({
        orderNo: b.orderNo,
        createdAt: b.createdAt,
        status: b.status,
        qty: b.qty,
        tierName: b.tier.name,
        buyerName: b.user.name,
        buyerId: b.user.id,
        buyerEmail: b.contactEmail ?? b.user.email,
        buyerPhone: b.contactPhone ?? b.user.phone,
        formAnswers: b.formAnswers,
    })), isRegistrationEvent(event.category), await formFileUrls(bookings.map((b) => b.formAnswers), apiBase, linkSeconds));
    const slug = event.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'event';
    return { event: { id: event.id, title: event.title, category: event.category, date: event.date.toISOString() }, ...table, slug };
}
/** Every attendee's answers as a spreadsheet, one row per person. */
export async function formResponsesCsv(eventId, apiBase) {
    // Image links in the spreadsheet work for 7 days, the most R2 allows.
    const t = await registrationTable(eventId, apiBase, 7 * 24 * 60 * 60);
    const csv = [t.columns.map((c) => c.label), ...t.rows].map((r) => r.map(csvCellOut).join(',')).join('\r\n') + '\r\n';
    return { csv, filename: `${t.slug}-registrations.csv` };
}
function csvCellOut(v) {
    const safe = /^[=@\t\r]/.test(v) || /^[+-](?![\d\s]+$)/.test(v) ? `'${v}` : v;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
// GET /organizer/events/:id/registrations: the same table as the CSV, for viewing on the website.
organizerRouter.get('/events/:id/registrations', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const event = await assertEventOwned(org.id, String(req.params.id));
        // Photo links work for an hour; reloading the page gives fresh ones.
        const { slug: _slug, ...table } = await registrationTable(event.id, apiBaseFor(req), 60 * 60);
        res.setHeader('Cache-Control', 'no-store');
        res.json(table);
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.get('/events/:id/form-responses.csv', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const event = await assertEventOwned(org.id, String(req.params.id));
        const { csv, filename } = await formResponsesCsv(event.id, apiBaseFor(req));
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Cache-Control', 'no-store');
        // The byte-order mark makes Excel read ₹ and non-English names correctly.
        res.send('\uFEFF' + csv);
    }
    catch (err) {
        next(err);
    }
});
// ---------- Promo codes ----------
const promoSchema = z.object({
    code: z.string().min(2).max(40),
    kind: z.enum(['percent', 'flat']).default('percent'),
    amount: z.number().int().min(1),
    maxRedemptions: z.number().int().min(1).optional(),
    startsAt: z.string().optional(),
    endsAt: z.string().optional(),
    active: z.boolean().default(true),
});
organizerRouter.get('/events/:id/promos', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        await assertEventOwned(org.id, String(req.params.id));
        const promos = await prisma.promoCode.findMany({
            where: { eventId: String(req.params.id) },
            orderBy: { createdAt: 'desc' },
        });
        res.json({ promos });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.post('/events/:id/promos', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        gateApproved(org.status);
        await assertEventOwned(org.id, String(req.params.id));
        const parsed = promoSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        if (d.kind === 'percent' && d.amount > 100) {
            throw badRequest('Percent discount cannot exceed 100');
        }
        const promo = await prisma.promoCode.create({
            data: {
                eventId: String(req.params.id),
                code: d.code.toUpperCase(),
                kind: d.kind,
                amount: d.amount,
                maxRedemptions: d.maxRedemptions,
                startsAt: d.startsAt ? new Date(d.startsAt) : null,
                endsAt: d.endsAt ? new Date(d.endsAt) : null,
                active: d.active,
            },
        });
        res.status(201).json({ promo });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.put('/promos/:promoId', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const promo = await prisma.promoCode.findUnique({
            where: { id: String(req.params.promoId) },
            include: { event: { include: { venue: true } } },
        });
        if (!promo)
            throw notFound('Promo not found');
        if (promo.event.venue.organizerId !== org.id)
            throw forbidden('Not your promo');
        const parsed = promoSchema.partial().safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        const updated = await prisma.promoCode.update({
            where: { id: promo.id },
            data: {
                ...(d.code !== undefined && { code: d.code.toUpperCase() }),
                ...(d.kind !== undefined && { kind: d.kind }),
                ...(d.amount !== undefined && { amount: d.amount }),
                ...(d.maxRedemptions !== undefined && { maxRedemptions: d.maxRedemptions }),
                ...(d.startsAt !== undefined && { startsAt: d.startsAt ? new Date(d.startsAt) : null }),
                ...(d.endsAt !== undefined && { endsAt: d.endsAt ? new Date(d.endsAt) : null }),
                ...(d.active !== undefined && { active: d.active }),
            },
        });
        res.json({ promo: updated });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.delete('/promos/:promoId', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const promo = await prisma.promoCode.findUnique({
            where: { id: String(req.params.promoId) },
            include: { event: { include: { venue: true } } },
        });
        if (!promo)
            throw notFound('Promo not found');
        if (promo.event.venue.organizerId !== org.id)
            throw forbidden('Not your promo');
        await prisma.promoCode.delete({ where: { id: promo.id } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Rhoddo fee balance and payment history ----------
organizerRouter.get('/fees', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const [balance, payments] = await Promise.all([
            getHostFeeBalance(org.id),
            prisma.feePayment.findMany({
                where: { organizerId: org.id },
                orderBy: { paidAt: 'desc' },
                take: 50,
            }),
        ]);
        res.json({ ...balance, payments: payments.map(serializeFeePayment) });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Fee preview (used by host UI when creating tiers) ----------
organizerRouter.get('/fee-preview', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const price = typeof req.query.price === 'string' ? Math.max(0, Number(req.query.price) || 0) : 0;
        let eventPercent = null;
        if (typeof req.query.eventId === 'string' && req.query.eventId) {
            eventPercent = (await assertEventOwned(org.id, req.query.eventId)).commissionPercent;
        }
        const commissionPercent = effectiveCommissionPercent(eventPercent, org.commissionPercent);
        const feeINR = computeBookingFee(price, commissionPercent);
        res.json({
            ticketPriceINR: price,
            commissionPercent,
            // Until an admin sets a rate, the host is told the fee isn't final.
            rateSet: eventPercent !== null || org.commissionPercent !== null,
            feeINR,
            hostKeepsINR: Math.max(0, price - feeINR),
        });
    }
    catch (err) {
        next(err);
    }
});
