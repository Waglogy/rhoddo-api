import { onlySent } from '../lib/onlySent.js';
import { PROTECTED_CATEGORY, assertCategoryAllowed, newCategoryKey } from '../lib/categories.js';
import { assertPhoneFreeForHost } from '../lib/phoneOtp.js';
import { VISIBLE_BOOKING_STATUSES } from '../lib/bookingFlow.js';
import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { prisma } from '../db.js';
import { requireAdmin } from '../middleware/auth.js';
import { badRequest, notFound, conflict } from '../lib/errors.js';
import { eventHasEnded, syncEventTiers } from '../lib/eventRules.js';
import { MAX_COMMISSION_PERCENT, normaliseCommissionPercent } from '../lib/fees.js';
import { getHostFeeBalance, serializeFeePayment } from '../lib/hostFees.js';
import { formResponsesCsv, registrationTable } from './organizer.js';
import { serializeEvent, serializeVenue, serializeBooking, toJson, publicImageUrl } from '../lib/serialize.js';
import { sendPushToUser } from '../lib/push.js';
import { sendEveNotifications, sendMorningNotifications } from '../lib/festivalCron.js';
import { assertSlugFree, cleanSlugInput, uniqueSlugFromTitle } from '../lib/eventSlug.js';
import { isAllowedFileType, savePublicImage } from '../lib/storage.js';
import { apiBaseFor } from '../lib/formFiles.js';
import { adminPaymentsRouter } from './adminPayments.js';
export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use('/payments', adminPaymentsRouter);
// ---------- Upload ----------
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
adminRouter.post('/upload', upload.single('file'), async (req, res, next) => {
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
// ---------- Dashboard stats ----------
adminRouter.get('/stats', async (_req, res, next) => {
    try {
        const [users, events, venues, bookings, organizers, pendingOrganizers, pendingEvents, agg] = await Promise.all([
            prisma.user.count(),
            prisma.event.count(),
            prisma.venue.count(),
            prisma.booking.count({ where: { status: { in: VISIBLE_BOOKING_STATUSES } } }),
            prisma.organizer.count(),
            prisma.organizer.count({ where: { status: 'pending' } }),
            prisma.event.count({ where: { reviewStatus: 'pending' } }),
            prisma.booking.aggregate({
                where: { status: 'confirmed' },
                _sum: { total: true, platformFeeINR: true },
            }),
        ]);
        const upcomingEvents = await prisma.event.count({
            where: { date: { gte: new Date() }, published: true },
        });
        // Rhoddo-run venues have no fees, so these totals only cover hosts.
        const paid = await prisma.feePayment.aggregate({ _sum: { amountINR: true } });
        const feesPaidINR = paid._sum.amountINR ?? 0;
        const recentBookings = await prisma.booking.findMany({
            where: { status: { in: VISIBLE_BOOKING_STATUSES } },
            take: 5,
            orderBy: { createdAt: 'desc' },
            include: {
                event: { include: { tiers: true, venue: true } },
                user: true,
            },
        });
        res.json({
            stats: {
                users,
                events,
                venues,
                bookings,
                organizers,
                pendingOrganizers,
                pendingEvents,
                upcomingEvents,
                revenueINR: agg._sum.total ?? 0,
                platformFeeINR: agg._sum.platformFeeINR ?? 0,
                feesPaidINR,
                feesDueINR: Math.max(0, (agg._sum.platformFeeINR ?? 0) - feesPaidINR),
                payoutINR: (agg._sum.total ?? 0) - (agg._sum.platformFeeINR ?? 0),
            },
            recentBookings: recentBookings.map(serializeBooking),
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Venues CRUD ----------
const venueSchema = z.object({
    name: z.string().min(1),
    kind: z.enum(['restaurant', 'resort', 'hall', 'monastery', 'outdoor']),
    district: z.string().min(1),
    address: z.string().min(1),
    image: z.string().url(),
    cover: z.string().url(),
    rating: z.number().min(0).max(5).default(4.5),
    blurb: z.string().min(1),
});
adminRouter.get('/venues', async (_req, res, next) => {
    try {
        const venues = await prisma.venue.findMany({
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
adminRouter.post('/venues', async (req, res, next) => {
    try {
        const parsed = venueSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const venue = await prisma.venue.create({ data: parsed.data });
        res.status(201).json({ venue: serializeVenue(venue) });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.put('/venues/:id', async (req, res, next) => {
    try {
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
adminRouter.delete('/venues/:id', async (req, res, next) => {
    try {
        await prisma.venue.delete({ where: { id: String(req.params.id) } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Events CRUD ----------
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
    date: z.string(), // ISO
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
adminRouter.get('/events', async (_req, res, next) => {
    try {
        const events = await prisma.event.findMany({
            include: {
                tiers: true,
                form: true,
                venue: { include: { organizer: true } },
                _count: { select: { bookings: { where: { status: { in: VISIBLE_BOOKING_STATUSES } } } } },
            },
            orderBy: { date: 'desc' },
        });
        res.json({
            events: events.map((e) => ({
                ...serializeEvent(e),
                bookingCount: e._count.bookings,
                commissionPercent: e.commissionPercent,
                // Host attribution: events belong to an organizer via their venue.
                // Legacy/platform-owned venues have no organizer → null (grouped as
                // "Platform" on the admin side).
                organizer: e.venue?.organizer
                    ? {
                        id: e.venue.organizer.id,
                        businessName: e.venue.organizer.businessName,
                        name: e.venue.organizer.name,
                        status: e.venue.organizer.status,
                        commissionPercent: e.venue.organizer.commissionPercent,
                    }
                    : null,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.get('/events/:id', async (req, res, next) => {
    try {
        const event = await prisma.event.findUnique({
            where: { id: String(req.params.id) },
            include: { tiers: true, venue: true, form: true },
        });
        if (!event)
            throw notFound('Event not found');
        res.json({ event: { ...serializeEvent(event), commissionPercent: event.commissionPercent } });
    }
    catch (err) {
        next(err);
    }
});
// GET /admin/events/:id/registrations: every registration as a table, like the host sees it.
adminRouter.get('/events/:id/registrations', async (req, res, next) => {
    try {
        const exists = await prisma.event.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
        if (!exists)
            throw notFound('Event not found');
        const { slug: _slug, ...table } = await registrationTable(exists.id, apiBaseFor(req), 60 * 60);
        res.setHeader('Cache-Control', 'no-store');
        res.json(table);
    }
    catch (err) {
        next(err);
    }
});
adminRouter.get('/events/:id/form-responses.csv', async (req, res, next) => {
    try {
        const exists = await prisma.event.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
        if (!exists)
            throw notFound('Event not found');
        const { csv, filename } = await formResponsesCsv(exists.id, apiBaseFor(req));
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.send('\uFEFF' + csv);
    }
    catch (err) {
        next(err);
    }
});
const HOST_NOT_APPROVED = "This host isn't approved yet, so their event can't be published";
/** False when a venue belongs to a host who isn't approved. Rhoddo's own venues are fine. */
async function venueHostApproved(venueId) {
    const venue = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { organizer: { select: { status: true } } },
    });
    return !venue?.organizer || venue.organizer.status === 'approved';
}
adminRouter.post('/events', async (req, res, next) => {
    try {
        const parsed = eventSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        await assertCategoryAllowed(d.category);
        if (d.published && !(await venueHostApproved(d.venueId)))
            throw badRequest(HOST_NOT_APPROVED);
        const slug = d.slug ? cleanSlugInput(d.slug) : await uniqueSlugFromTitle(prisma, d.title);
        if (d.slug)
            await assertSlugFree(prisma, slug);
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
                published: d.published,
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
adminRouter.put('/events/:id', async (req, res, next) => {
    try {
        const parsed = eventSchema.partial().safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = onlySent(parsed.data, req.body);
        const existing = await prisma.event.findUnique({ where: { id: String(req.params.id) } });
        if (!existing)
            throw notFound('Event not found');
        if (d.category !== undefined)
            await assertCategoryAllowed(d.category, existing.category);
        if ((d.published ?? existing.published) &&
            !(await venueHostApproved(d.venueId ?? existing.venueId))) {
            throw badRequest(HOST_NOT_APPROVED);
        }
        // Older events get a link name the first time they're saved.
        const slug = d.slug
            ? cleanSlugInput(d.slug)
            : existing.slug ?? (await uniqueSlugFromTitle(prisma, d.title ?? existing.title));
        if (d.slug)
            await assertSlugFree(prisma, slug, existing.id);
        // Basic fields update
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
                    ...(d.published !== undefined && { published: d.published }),
                    slug,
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
adminRouter.delete('/events/:id', async (req, res, next) => {
    try {
        await prisma.event.delete({ where: { id: String(req.params.id) } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// PATCH /admin/events/:id/publish — pause or publish a single event.
// Paused (published: false) events are hidden from every user-facing endpoint
// (list, featured, and single detail). Lightweight sibling of PUT /events/:id
// so the admin list can toggle without resending the whole event payload.
const publishSchema = z.object({ published: z.boolean() });
adminRouter.patch('/events/:id/publish', async (req, res, next) => {
    try {
        const parsed = publishSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('published must be a boolean');
        const current = await prisma.event.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Event not found');
        if (parsed.data.published && current.reviewStatus !== 'approved') {
            throw badRequest('Approve this event before publishing it');
        }
        if (parsed.data.published && !(await venueHostApproved(current.venueId))) {
            throw badRequest(HOST_NOT_APPROVED);
        }
        const event = await prisma.event.update({
            where: { id: String(req.params.id) },
            data: { published: parsed.data.published },
            include: { tiers: true, venue: true },
        });
        res.json({ event: serializeEvent(event) });
    }
    catch (err) {
        next(err);
    }
});
// Puts an event at the top of the app's list, above any already chosen, or
// returns it to the normal date order.
const showFirstSchema = z.object({ showFirst: z.boolean() });
adminRouter.patch('/events/:id/show-first', async (req, res, next) => {
    try {
        const parsed = showFirstSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('showFirst must be a boolean');
        const top = await prisma.event.aggregate({ _max: { showFirstRank: true } });
        const event = await prisma.event.update({
            where: { id: String(req.params.id) },
            data: { showFirstRank: parsed.data.showFirst ? (top._max.showFirstRank ?? 0) + 1 : null },
            include: { tiers: true, venue: true },
        });
        res.json({ event: serializeEvent(event) });
    }
    catch (err) {
        next(err);
    }
});
const commissionSchema = z
    .number({ error: 'Enter the commission as a number' })
    .transform((v, ctx) => {
    const n = normaliseCommissionPercent(v);
    if (n === null) {
        ctx.addIssue({ code: 'custom', message: `Commission must be between 0% and ${MAX_COMMISSION_PERCENT}%` });
        return z.NEVER;
    }
    return n;
});
// Every host event is reviewed once. Approving sets Rhoddo's commission for the event
// and publishes it, unless its host isn't approved yet or can't take payments, in
// which case it stays a draft for the host to publish. Rejecting keeps it off the app
// until the host edits it, which sends it back for review.
const eventReviewSchema = z.discriminatedUnion('decision', [
    z.object({ decision: z.literal('approved'), commissionPercent: commissionSchema }),
    z.object({ decision: z.literal('rejected') }),
]);
adminRouter.put('/events/:id/review', async (req, res, next) => {
    try {
        const parsed = eventReviewSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid review');
        const current = await prisma.event.findUnique({
            where: { id: String(req.params.id) },
            include: { tiers: true, venue: { include: { organizer: true } } },
        });
        if (!current)
            throw notFound('Event not found');
        const d = parsed.data;
        const host = current.venue.organizer;
        const canGoLive = d.decision === 'approved' &&
            (!host ||
                (host.status === 'approved' &&
                    (host.razorpayKeyId !== null || current.tiers.every((t) => t.priceINR <= 0)) &&
                    !eventHasEnded(current.date, current.endDate)));
        const event = await prisma.event.update({
            where: { id: current.id },
            data: {
                reviewStatus: d.decision,
                published: canGoLive,
                ...(d.decision === 'approved' && { commissionPercent: d.commissionPercent }),
            },
            include: { tiers: true, venue: true },
        });
        res.json({ event: { ...serializeEvent(event), commissionPercent: event.commissionPercent } });
    }
    catch (err) {
        next(err);
    }
});
// Changes an approved event's commission. Bookings already made keep their fee.
adminRouter.put('/events/:id/commission', async (req, res, next) => {
    try {
        const parsed = z.object({ commissionPercent: commissionSchema }).safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid commission');
        const current = await prisma.event.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Event not found');
        const event = await prisma.event.update({
            where: { id: current.id },
            data: { commissionPercent: parsed.data.commissionPercent },
            include: { tiers: true, venue: true },
        });
        res.json({ event: { ...serializeEvent(event), commissionPercent: event.commissionPercent } });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Categories ----------
const categoryFields = {
    label: z.string().trim().min(1, 'Name is required').max(30, 'Keep the name to 30 characters'),
    subtitle: z.string().trim().min(1, 'Subtitle is required').max(30, 'Keep the subtitle to 30 characters'),
    icon: z.string().trim().regex(/^[a-z-]{1,40}$/, 'Invalid icon'),
    tint: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Invalid colour'),
};
const newCategorySchema = z.object({
    ...categoryFields,
    image: z.string().url('Please upload an image'),
});
const updateCategorySchema = z
    .object({ ...categoryFields, image: z.string().url(), active: z.boolean() })
    .partial();
adminRouter.get('/categories', async (_req, res, next) => {
    try {
        const [categories, counts] = await Promise.all([
            prisma.category.findMany({ orderBy: { position: 'asc' } }),
            prisma.event.groupBy({ by: ['category'], _count: true }),
        ]);
        const eventCount = new Map(counts.map((c) => [c.category, c._count]));
        res.json({
            categories: categories.map((c) => ({
                id: c.id,
                key: c.key,
                label: c.label,
                subtitle: c.subtitle,
                image: publicImageUrl(c.image) ?? null,
                icon: c.icon,
                tint: c.tint,
                active: c.active,
                eventCount: eventCount.get(c.key) ?? 0,
                protected: c.key === PROTECTED_CATEGORY,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.post('/categories', async (req, res, next) => {
    try {
        const parsed = newCategorySchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const last = await prisma.category.aggregate({ _max: { position: true } });
        const category = await prisma.category.create({
            data: {
                ...parsed.data,
                key: await newCategoryKey(parsed.data.label),
                position: (last._max.position ?? -1) + 1,
            },
        });
        res.status(201).json({ category });
    }
    catch (err) {
        next(err);
    }
});
const categoryOrderSchema = z.object({ ids: z.array(z.string()).min(1).max(100) });
// Declared before /categories/:id so "order" isn't read as an id.
adminRouter.put('/categories/order', async (req, res, next) => {
    try {
        const parsed = categoryOrderSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Invalid order');
        await prisma.$transaction(parsed.data.ids.map((id, position) => prisma.category.updateMany({ where: { id }, data: { position } })));
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.put('/categories/:id', async (req, res, next) => {
    try {
        const parsed = updateCategorySchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const current = await prisma.category.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Category not found');
        const d = onlySent(parsed.data, req.body);
        if (current.key === PROTECTED_CATEGORY && d.active === false) {
            throw badRequest('Cultural events have special rules, so this category always stays on');
        }
        const category = await prisma.category.update({ where: { id: current.id }, data: d });
        res.json({ category });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.delete('/categories/:id', async (req, res, next) => {
    try {
        const current = await prisma.category.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Category not found');
        if (current.key === PROTECTED_CATEGORY) {
            throw badRequest('Cultural events have special rules, so this category can\'t be deleted');
        }
        const events = await prisma.event.count({ where: { category: current.key } });
        if (events > 0) {
            throw conflict(`${events} event${events === 1 ? ' uses' : 's use'} this category, so it can't be deleted. Hide it instead.`);
        }
        await prisma.category.delete({ where: { id: current.id } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Promotions (slides at the top of the app) ----------
const promoSchema = z
    .object({
    image: z.string().url('Please upload an image'),
    title: z.string().trim().min(1, 'Headline is required').max(60, 'Keep the headline to 60 characters'),
    subtitle: z.string().trim().max(120, 'Keep the subtext to 120 characters').nullable().optional(),
    eventId: z.string().nullable().optional(),
    active: z.boolean().optional(),
    startsAt: z.string().datetime().nullable().optional(),
    endsAt: z.string().datetime().nullable().optional(),
})
    .refine((d) => !d.startsAt || !d.endsAt || new Date(d.endsAt) > new Date(d.startsAt), {
    message: 'The stop time must be after the start time',
});
async function assertPromoEventExists(eventId) {
    if (eventId && !(await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } }))) {
        throw badRequest('That event no longer exists');
    }
}
const promoDates = (d) => ({
    ...(d.startsAt !== undefined && { startsAt: d.startsAt ? new Date(d.startsAt) : null }),
    ...(d.endsAt !== undefined && { endsAt: d.endsAt ? new Date(d.endsAt) : null }),
});
function serializePromo(p) {
    return {
        id: p.id,
        image: publicImageUrl(p.image),
        title: p.title,
        subtitle: p.subtitle,
        eventId: p.eventId,
        eventTitle: p.event?.title ?? null,
        active: p.active,
        startsAt: p.startsAt?.toISOString() ?? null,
        endsAt: p.endsAt?.toISOString() ?? null,
    };
}
const promoInclude = { event: { select: { title: true } } };
adminRouter.get('/promos', async (_req, res, next) => {
    try {
        const promos = await prisma.promoSlide.findMany({ include: promoInclude, orderBy: { position: 'asc' } });
        res.json({ promos: promos.map(serializePromo) });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.post('/promos', async (req, res, next) => {
    try {
        const parsed = promoSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        await assertPromoEventExists(d.eventId);
        const last = await prisma.promoSlide.aggregate({ _max: { position: true } });
        const promo = await prisma.promoSlide.create({
            data: {
                image: d.image,
                title: d.title,
                subtitle: d.subtitle || null,
                eventId: d.eventId || null,
                active: d.active ?? true,
                position: (last._max.position ?? -1) + 1,
                ...promoDates(d),
            },
            include: promoInclude,
        });
        res.status(201).json({ promo: serializePromo(promo) });
    }
    catch (err) {
        next(err);
    }
});
// Declared before /promos/:id so "order" isn't read as an id.
const promoOrderSchema = z.object({ ids: z.array(z.string()).min(1).max(100) });
adminRouter.put('/promos/order', async (req, res, next) => {
    try {
        const parsed = promoOrderSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Invalid order');
        await prisma.$transaction(parsed.data.ids.map((id, position) => prisma.promoSlide.updateMany({ where: { id }, data: { position } })));
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.put('/promos/:id', async (req, res, next) => {
    try {
        const parsed = promoSchema.safeParse({
            ...(await prisma.promoSlide
                .findUnique({ where: { id: String(req.params.id) } })
                .then((p) => {
                if (!p)
                    throw notFound('Slide not found');
                return {
                    image: p.image,
                    title: p.title,
                    startsAt: p.startsAt?.toISOString() ?? null,
                    endsAt: p.endsAt?.toISOString() ?? null,
                };
            })),
            ...req.body,
        });
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        await assertPromoEventExists(d.eventId);
        const promo = await prisma.promoSlide.update({
            where: { id: String(req.params.id) },
            data: {
                image: d.image,
                title: d.title,
                ...(req.body.subtitle !== undefined && { subtitle: d.subtitle || null }),
                ...(req.body.eventId !== undefined && { eventId: d.eventId || null }),
                ...(d.active !== undefined && { active: d.active }),
                ...promoDates(d),
            },
            include: promoInclude,
        });
        res.json({ promo: serializePromo(promo) });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.delete('/promos/:id', async (req, res, next) => {
    try {
        await prisma.promoSlide.deleteMany({ where: { id: String(req.params.id) } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Bookings list ----------
adminRouter.get('/bookings', async (_req, res, next) => {
    try {
        const bookings = await prisma.booking.findMany({
            where: { status: { in: VISIBLE_BOOKING_STATUSES } },
            take: 100,
            include: {
                event: { include: { tiers: true, venue: true } },
                user: true,
            },
            orderBy: { createdAt: 'desc' },
        });
        res.json({ bookings: bookings.map(serializeBooking) });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Organizers (host businesses) ----------
adminRouter.get('/organizers', async (_req, res, next) => {
    try {
        const organizers = await prisma.organizer.findMany({
            orderBy: { createdAt: 'desc' },
            include: {
                _count: { select: { venues: true } },
                feePayments: { orderBy: { paidAt: 'desc' }, take: 5 },
            },
        });
        // What each host has sold and owes, for billing them manually.
        const balances = await Promise.all(organizers.map((o) => getHostFeeBalance(o.id)));
        res.json({
            organizers: organizers.map((o, i) => ({
                id: o.id,
                email: o.email,
                name: o.name,
                businessName: o.businessName,
                phone: o.phone,
                phoneVerified: o.phoneVerified,
                status: o.status,
                commissionPercent: o.commissionPercent,
                venueCount: o._count.venues,
                ...balances[i],
                recentFeePayments: o.feePayments.map(serializeFeePayment),
                createdAt: o.createdAt.toISOString(),
                approvedAt: o.approvedAt?.toISOString() ?? null,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
const statusSchema = z.object({
    status: z.enum(['pending', 'approved', 'suspended']),
    commissionPercent: commissionSchema.optional(),
});
const feePaymentSchema = z.object({
    amountINR: z.number().int().min(1, 'Enter an amount of at least ₹1'),
    note: z.string().trim().max(200).optional(),
});
adminRouter.post('/organizers/:id/fee-payments', async (req, res, next) => {
    try {
        const parsed = feePaymentSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid amount');
        const organizerId = String(req.params.id);
        const payment = await prisma.$transaction(async (tx) => {
            // One at a time per host, so a double click can't record a payment twice.
            const rows = await tx.$queryRaw `
        SELECT id FROM "Organizer" WHERE id = ${organizerId} FOR UPDATE`;
            if (rows.length === 0)
                throw notFound('Host not found');
            const { dueINR } = await getHostFeeBalance(organizerId, tx);
            if (parsed.data.amountINR > dueINR) {
                throw badRequest(`This host only owes ₹${dueINR}`);
            }
            return tx.feePayment.create({
                data: {
                    organizerId,
                    amountINR: parsed.data.amountINR,
                    note: parsed.data.note || null,
                    recordedBy: req.auth.sub,
                },
            });
        });
        res.status(201).json({ payment: serializeFeePayment(payment) });
    }
    catch (err) {
        next(err);
    }
});
// For correcting a payment recorded by mistake.
adminRouter.delete('/fee-payments/:id', async (req, res, next) => {
    try {
        const existing = await prisma.feePayment.findUnique({ where: { id: String(req.params.id) } });
        if (!existing)
            throw notFound('Payment not found');
        await prisma.feePayment.delete({ where: { id: existing.id } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Deleting a host ----------
// Removes the host with their venues and events, and with those every booking,
// ticket, form answer and promo code, plus their fee records. It can't be undone,
// so the admin panel shows this summary first and the request must repeat the
// host's business name.
async function hostDeletionSummary(organizerId, db = prisma) {
    const now = new Date();
    const eventWhere = { venue: { organizerId } };
    const [venues, events, upcomingEvents, bookings, upcomingTickets, checkoutsInProgress, balance] = await Promise.all([
        db.venue.count({ where: { organizerId } }),
        db.event.count({ where: eventWhere }),
        db.event.count({ where: { ...eventWhere, OR: [{ endDate: { gte: now } }, { endDate: null, date: { gte: now } }] } }),
        db.booking.count({ where: { event: eventWhere, status: { in: VISIBLE_BOOKING_STATUSES } } }),
        db.booking.aggregate({
            where: {
                status: 'confirmed',
                event: { ...eventWhere, OR: [{ endDate: { gte: now } }, { endDate: null, date: { gte: now } }] },
            },
            _sum: { qty: true },
        }),
        db.booking.count({ where: { event: eventWhere, status: 'pending' } }),
        getHostFeeBalance(organizerId, db),
    ]);
    return {
        venues,
        events,
        upcomingEvents,
        bookings,
        upcomingTickets: upcomingTickets._sum.qty ?? 0,
        checkoutsInProgress,
        feesDueINR: balance.dueINR,
    };
}
adminRouter.get('/organizers/:id/deletion-summary', async (req, res, next) => {
    try {
        const organizer = await prisma.organizer.findUnique({ where: { id: String(req.params.id) } });
        if (!organizer)
            throw notFound('Host not found');
        res.json({ businessName: organizer.businessName, ...(await hostDeletionSummary(organizer.id)) });
    }
    catch (err) {
        next(err);
    }
});
const deleteHostSchema = z.object({ confirmName: z.string() });
adminRouter.delete('/organizers/:id', async (req, res, next) => {
    try {
        const parsed = deleteHostSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest("Type the host's business name to confirm");
        const organizerId = String(req.params.id);
        const deleted = await prisma.$transaction(async (tx) => {
            // Locked, so no booking or edit for this host can slip in while it's removed.
            const rows = await tx.$queryRaw `
          SELECT "businessName" FROM "Organizer" WHERE id = ${organizerId} FOR UPDATE`;
            if (rows.length === 0)
                throw notFound('Host not found');
            if (parsed.data.confirmName.trim() !== rows[0].businessName.trim()) {
                throw badRequest("The name doesn't match this host's business name");
            }
            const summary = await hostDeletionSummary(organizerId, tx);
            if (summary.checkoutsInProgress > 0) {
                throw conflict('Buyers are paying for this host\'s tickets right now. Try again in about 15 minutes.');
            }
            // Deleting an event also deletes its tiers, bookings, tickets, form and promo codes.
            await tx.event.deleteMany({ where: { venue: { organizerId } } });
            await tx.venue.deleteMany({ where: { organizerId } });
            await tx.feePayment.deleteMany({ where: { organizerId } });
            await tx.organizer.delete({ where: { id: organizerId } });
            return { businessName: rows[0].businessName, ...summary };
        }, { timeout: 30000 });
        console.log(`[admin] host deleted by ${req.auth.sub}: ${deleted.businessName} (${organizerId}), ` +
            `${deleted.events} events, ${deleted.bookings} bookings`);
        res.json({ ok: true, deleted });
    }
    catch (err) {
        next(err);
    }
});
// For when an admin has confirmed the number themselves, such as by calling the host.
adminRouter.put('/organizers/:id/phone-verified', async (req, res, next) => {
    try {
        const current = await prisma.organizer.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Host not found');
        if (!current.phone)
            throw badRequest('This host has no phone number');
        await assertPhoneFreeForHost(current.phone, current.id);
        const organizer = await prisma.organizer.update({
            where: { id: current.id },
            data: { phoneVerified: true },
        });
        res.json({ organizer: { id: organizer.id, phoneVerified: organizer.phoneVerified } });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.put('/organizers/:id/status', async (req, res, next) => {
    try {
        const parsed = statusSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid status');
        const { status, commissionPercent } = parsed.data;
        const current = await prisma.organizer.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Host not found');
        if (status === 'approved' && !current.phoneVerified) {
            throw badRequest("Verify the host's phone number before approving");
        }
        if (status === 'approved' && commissionPercent === undefined && current.commissionPercent === null) {
            throw badRequest("Set Rhoddo's commission for this host before approving");
        }
        const organizer = await prisma.organizer.update({
            where: { id: current.id },
            data: {
                status,
                ...(status === 'approved' && { approvedAt: new Date() }),
                ...(commissionPercent !== undefined && { commissionPercent }),
            },
        });
        res.json({
            organizer: {
                id: organizer.id,
                status: organizer.status,
                commissionPercent: organizer.commissionPercent,
                approvedAt: organizer.approvedAt?.toISOString() ?? null,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
// Changes a host's rate. It's the starting rate for events reviewed from now on.
// Events already approved keep their own rate.
adminRouter.put('/organizers/:id/commission', async (req, res, next) => {
    try {
        const parsed = z.object({ commissionPercent: commissionSchema }).safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid commission');
        const current = await prisma.organizer.findUnique({ where: { id: String(req.params.id) } });
        if (!current)
            throw notFound('Host not found');
        const organizer = await prisma.organizer.update({
            where: { id: current.id },
            data: { commissionPercent: parsed.data.commissionPercent },
        });
        res.json({ organizer: { id: organizer.id, commissionPercent: organizer.commissionPercent } });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Users list ----------
adminRouter.get('/users', async (_req, res, next) => {
    try {
        const users = await prisma.user.findMany({
            take: 100,
            orderBy: { createdAt: 'desc' },
            include: { _count: { select: { bookings: { where: { status: { in: VISIBLE_BOOKING_STATUSES } } } } } },
        });
        res.json({
            users: users.map((u) => ({
                id: u.id,
                email: u.email,
                name: u.name,
                phone: u.phone,
                createdAt: u.createdAt.toISOString(),
                bookingCount: u._count.bookings,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Admin-composed push notifications ----------
//
// Admin can compose a notification and blast it to a chosen audience.
// Every recipient gets:
//   - a real push via Expo (if they have a registered device token)
//   - an inbox row (NotificationLog) either way
//
// Four audiences are supported:
//   all_users         → every user
//   event_attendees   → users with a confirmed booking for a specific event
//   district_users    → users who've ever booked an event in a district
//   category_interest → users who've ever booked an event in a category
//
// The expensive bit is the audience resolver — we keep it to simple queries
// over Booking so we don't need any extra tracking tables yet.
const audienceEnum = z.enum([
    'all_users',
    'event_attendees',
    'district_users',
    'category_interest',
]);
const sendSchema = z.object({
    title: z.string().trim().min(1).max(80),
    body: z.string().trim().min(1).max(240),
    audience: audienceEnum,
    eventId: z.string().optional(),
    district: z.string().optional(),
    category: z.string().optional(),
    route: z.string().optional(),
});
// Returns an array of distinct user ids matching the audience params.
async function resolveAudience(params) {
    const { audience, eventId, district, category } = params;
    if (audience === 'all_users') {
        const rows = await prisma.user.findMany({ select: { id: true } });
        return rows.map((r) => r.id);
    }
    if (audience === 'event_attendees') {
        if (!eventId)
            throw badRequest('eventId required for event_attendees');
        const rows = await prisma.booking.findMany({
            where: { eventId, status: 'confirmed' },
            select: { userId: true },
            distinct: ['userId'],
        });
        return rows.map((r) => r.userId);
    }
    if (audience === 'district_users') {
        if (!district)
            throw badRequest('district required for district_users');
        const rows = await prisma.booking.findMany({
            where: { status: 'confirmed', event: { district } },
            select: { userId: true },
            distinct: ['userId'],
        });
        return rows.map((r) => r.userId);
    }
    if (audience === 'category_interest') {
        if (!category)
            throw badRequest('category required for category_interest');
        const rows = await prisma.booking.findMany({
            where: { status: 'confirmed', event: { category } },
            select: { userId: true },
            distinct: ['userId'],
        });
        return rows.map((r) => r.userId);
    }
    return [];
}
// POST /admin/notifications/send
adminRouter.post('/notifications/send', async (req, res, next) => {
    try {
        const parsed = sendSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const { title, body, audience, eventId, district, category, route } = parsed.data;
        const userIds = await resolveAudience({ audience, eventId, district, category });
        if (userIds.length === 0) {
            res.json({ queued: 0, failed: 0, audienceCount: 0 });
            return;
        }
        // Default deep-link: if the admin picked an event, tap should open it.
        const finalRoute = route ?? (eventId ? `/event/${eventId}` : undefined);
        const data = finalRoute ? { route: finalRoute } : {};
        // Fire-and-forget sends — we don't want one bad token to block the whole
        // blast. Track a rough success counter for the UI.
        let queued = 0;
        let failed = 0;
        await Promise.all(userIds.map(async (userId) => {
            try {
                await sendPushToUser({
                    userId,
                    kind: 'nudge',
                    eventId: eventId,
                    title,
                    body,
                    data,
                });
                queued++;
            }
            catch {
                failed++;
            }
        }));
        res.json({ queued, failed, audienceCount: userIds.length });
    }
    catch (err) {
        next(err);
    }
});
// GET /admin/notifications/audience-count
// Preview the reach before pressing Send — drives the "will reach N people" hint.
adminRouter.get('/notifications/audience-count', async (req, res, next) => {
    try {
        const parsed = audienceEnum.safeParse(req.query.audience);
        if (!parsed.success)
            throw badRequest('audience required');
        const userIds = await resolveAudience({
            audience: parsed.data,
            eventId: typeof req.query.eventId === 'string' ? req.query.eventId : undefined,
            district: typeof req.query.district === 'string' ? req.query.district : undefined,
            category: typeof req.query.category === 'string' ? req.query.category : undefined,
        });
        res.json({ count: userIds.length });
    }
    catch (err) {
        next(err);
    }
});
// GET /admin/notifications/history
// Recent admin blasts, grouped by (title, body, sentAt minute). We piggyback
// on NotificationLog — anything with kind=nudge that the admin sent will
// have hundreds of rows, so we collapse them.
adminRouter.get('/notifications/history', async (_req, res, next) => {
    try {
        // Pull last 2000 nudges, group in memory by (minute, title).
        const rows = await prisma.notificationLog.findMany({
            where: { kind: 'nudge' },
            orderBy: { sentAt: 'desc' },
            take: 2000,
            select: {
                title: true,
                body: true,
                eventId: true,
                sentAt: true,
            },
        });
        const groups = new Map();
        for (const r of rows) {
            // Bucket to the minute — close enough for "same blast".
            const bucket = new Date(Math.floor(r.sentAt.getTime() / 60000) * 60000).toISOString();
            const key = `${bucket}::${r.title}`;
            const existing = groups.get(key);
            if (existing) {
                existing.recipients += 1;
            }
            else {
                groups.set(key, {
                    title: r.title,
                    body: r.body,
                    eventId: r.eventId ?? null,
                    sentAt: bucket,
                    recipients: 1,
                });
            }
        }
        const history = Array.from(groups.values())
            .sort((a, b) => (a.sentAt < b.sentAt ? 1 : -1))
            .slice(0, 50);
        res.json({ history });
    }
    catch (err) {
        next(err);
    }
});
// POST /admin/notifications/festival-trigger
// Manual trigger for festival notifications (eve or morning).
const festivalTriggerSchema = z.object({
    type: z.enum(['eve', 'morning']),
});
adminRouter.post('/notifications/festival-trigger', async (req, res, next) => {
    try {
        const parsed = festivalTriggerSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('type must be "eve" or "morning"');
        if (parsed.data.type === 'eve') {
            await sendEveNotifications();
        }
        else {
            await sendMorningNotifications();
        }
        res.json({ ok: true, type: parsed.data.type });
    }
    catch (err) {
        next(err);
    }
});
