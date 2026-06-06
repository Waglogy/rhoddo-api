import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { prisma } from '../db.js';
import { requireOrganizer } from '../middleware/auth.js';
import { badRequest, notFound, forbidden } from '../lib/errors.js';
import { serializeEvent, serializeVenue, serializeBooking, toJson, } from '../lib/serialize.js';
import { FEE_RULES, computePerTicketFee } from '../lib/fees.js';
export const organizerRouter = Router();
organizerRouter.use(requireOrganizer);
// ---------- Helper: load + gate the organizer ----------
async function loadApprovedOrganizer(organizerId) {
    const org = await prisma.organizer.findUnique({ where: { id: organizerId } });
    if (!org)
        throw forbidden('Organizer account not found');
    if (org.status === 'suspended')
        throw forbidden('Account suspended');
    return org;
}
function gateApproved(orgStatus) {
    if (orgStatus !== 'approved') {
        throw forbidden('Account pending admin approval. You cannot publish yet.');
    }
}
// ---------- Profile ----------
organizerRouter.get('/me', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        res.json({
            organizer: {
                id: org.id,
                email: org.email,
                name: org.name,
                businessName: org.businessName,
                phone: org.phone,
                status: org.status,
                freeTicketsRemaining: org.freeTicketsRemaining,
                payoutAccountName: org.payoutAccountName,
                payoutAccountNo: org.payoutAccountNo
                    ? maskAccount(org.payoutAccountNo)
                    : null,
                payoutIfsc: org.payoutIfsc,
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
    payoutAccountName: z.string().optional(),
    payoutAccountNo: z.string().optional(),
    payoutIfsc: z.string().optional(),
});
organizerRouter.put('/me', async (req, res, next) => {
    try {
        const parsed = profileSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const updated = await prisma.organizer.update({
            where: { id: req.auth.sub },
            data: parsed.data,
        });
        res.json({
            organizer: {
                id: updated.id,
                email: updated.email,
                name: updated.name,
                businessName: updated.businessName,
                phone: updated.phone,
                status: updated.status,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
function maskAccount(acct) {
    if (acct.length <= 4)
        return '****';
    return '****' + acct.slice(-4);
}
// ---------- Image upload (same as admin) ----------
const uploadDir = path.resolve('uploads');
if (!fs.existsSync(uploadDir))
    fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    },
});
const upload = multer({
    storage,
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Only image uploads allowed'));
        }
        cb(null, true);
    },
});
organizerRouter.post('/upload', upload.single('file'), (req, res, next) => {
    try {
        if (!req.file)
            throw badRequest('No file');
        const host = `${req.protocol}://${req.get('host')}`;
        res.status(201).json({
            url: `${host}/uploads/${req.file.filename}`,
            filename: req.file.filename,
        });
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
            prisma.booking.count({ where: { eventId: { in: eventIds } } }),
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
        const recentBookings = await prisma.booking.findMany({
            where: { eventId: { in: eventIds } },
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
                payoutINR: agg._sum.payoutINR ?? 0,
                discountGivenINR: agg._sum.discount ?? 0,
                freeTicketsRemaining: org.freeTicketsRemaining,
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
    rating: z.number().min(0).max(5).default(4.5),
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
        const org = await loadApprovedOrganizer(req.auth.sub);
        gateApproved(org.status);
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
            data: parsed.data,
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
});
const eventSchema = z.object({
    title: z.string().min(1),
    tagline: z.string().min(1),
    category: z.enum(['music', 'food', 'cultural', 'resort', 'adventure', 'festival']),
    district: z.string().min(1),
    date: z.string(),
    endDate: z.string().optional(),
    venueId: z.string(),
    hostName: z.string().min(1),
    image: z.string().url(),
    gallery: z.array(z.string().url()).default([]),
    colorHint: z.string().default('#C8402B'),
    priceFromINR: z.number().int().min(0),
    about: z.string().min(1),
    tags: z.array(z.string()).default([]),
    published: z.boolean().default(true),
    tiers: z.array(tierInputSchema).min(1),
});
async function ownedVenueIds(organizerId) {
    const venues = await prisma.venue.findMany({
        where: { organizerId },
        select: { id: true },
    });
    return venues.map((v) => v.id);
}
organizerRouter.get('/events', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        const venueIds = await ownedVenueIds(org.id);
        const events = await prisma.event.findMany({
            where: { venueId: { in: venueIds } },
            include: { tiers: true, venue: true, _count: { select: { bookings: true } } },
            orderBy: { date: 'desc' },
        });
        res.json({
            events: events.map((e) => ({
                ...serializeEvent(e),
                bookingCount: e._count.bookings,
                published: e.published,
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
            include: { tiers: true, venue: true, promoCodes: true },
        });
        if (!event)
            throw notFound('Event not found');
        if (event.venue.organizerId !== org.id)
            throw forbidden('Not your event');
        res.json({
            event: serializeEvent(event),
            promoCodes: event.promoCodes,
        });
    }
    catch (err) {
        next(err);
    }
});
organizerRouter.post('/events', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        gateApproved(org.status);
        const parsed = eventSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        await assertVenueOwned(org.id, d.venueId);
        const event = await prisma.event.create({
            data: {
                title: d.title,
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
                tags: toJson(d.tags),
                published: d.published,
                tiers: {
                    create: d.tiers.map((t) => ({
                        name: t.name,
                        priceINR: t.priceINR,
                        perks: toJson(t.perks),
                        capacity: t.capacity,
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
organizerRouter.put('/events/:id', async (req, res, next) => {
    try {
        const org = await loadApprovedOrganizer(req.auth.sub);
        gateApproved(org.status);
        await assertEventOwned(org.id, String(req.params.id));
        const parsed = eventSchema.partial().safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
        if (d.venueId)
            await assertVenueOwned(org.id, d.venueId);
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
                    ...(d.tags !== undefined && { tags: toJson(d.tags) }),
                    ...(d.published !== undefined && { published: d.published }),
                },
            });
            if (d.tiers) {
                await tx.ticketTier.deleteMany({ where: { eventId: updated.id } });
                await tx.ticketTier.createMany({
                    data: d.tiers.map((t) => ({
                        name: t.name,
                        priceINR: t.priceINR,
                        perks: toJson(t.perks),
                        capacity: t.capacity,
                        eventId: updated.id,
                    })),
                });
            }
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
            where: { event: { venueId: { in: venueIds } } },
            take: 200,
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
// ---------- Fee preview (used by host UI when creating tiers) ----------
organizerRouter.get('/fee-preview', (req, res, next) => {
    try {
        const category = typeof req.query.category === 'string' ? req.query.category : 'food';
        const price = typeof req.query.price === 'string' ? Number(req.query.price) : 0;
        const perTicket = computePerTicketFee(category, price);
        const rule = FEE_RULES[category] ?? FEE_RULES.food;
        res.json({
            category,
            ticketPriceINR: price,
            perTicketFeeINR: perTicket,
            rule,
            hostKeepsINR: Math.max(0, price - perTicket),
        });
    }
    catch (err) {
        next(err);
    }
});
