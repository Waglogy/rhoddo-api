import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { prisma } from '../db.js';
import { requireAdmin } from '../middleware/auth.js';
import { badRequest, notFound } from '../lib/errors.js';
import { serializeEvent, serializeVenue, serializeBooking, toJson, } from '../lib/serialize.js';
import { sendPushToUser } from '../lib/push.js';
import { sendEveNotifications, sendMorningNotifications } from '../lib/festivalCron.js';
export const adminRouter = Router();
adminRouter.use(requireAdmin);
// ---------- Upload ----------
const uploadDir = path.resolve('uploads');
if (!fs.existsSync(uploadDir))
    fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname);
        const name = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
        cb(null, name);
    },
});
const upload = multer({
    storage,
    limits: { fileSize: 8 * 1024 * 1024 }, // 8MB
    fileFilter: (_req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Only image uploads allowed'));
        }
        cb(null, true);
    },
});
adminRouter.post('/upload', upload.single('file'), (req, res, next) => {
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
// ---------- Dashboard stats ----------
adminRouter.get('/stats', async (_req, res, next) => {
    try {
        const [users, events, venues, bookings, organizers, pendingOrganizers, agg] = await Promise.all([
            prisma.user.count(),
            prisma.event.count(),
            prisma.venue.count(),
            prisma.booking.count(),
            prisma.organizer.count(),
            prisma.organizer.count({ where: { status: 'pending' } }),
            prisma.booking.aggregate({
                _sum: { total: true, platformFeeINR: true, payoutINR: true },
            }),
        ]);
        const upcomingEvents = await prisma.event.count({
            where: { date: { gte: new Date() }, published: true },
        });
        const recentBookings = await prisma.booking.findMany({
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
                upcomingEvents,
                revenueINR: agg._sum.total ?? 0,
                platformFeeINR: agg._sum.platformFeeINR ?? 0,
                payoutINR: agg._sum.payoutINR ?? 0,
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
            data: parsed.data,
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
});
const eventSchema = z.object({
    title: z.string().min(1),
    tagline: z.string().min(1),
    category: z.enum(['music', 'food', 'cultural', 'resort', 'adventure', 'festival']),
    district: z.string().min(1),
    date: z.string(), // ISO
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
adminRouter.get('/events', async (_req, res, next) => {
    try {
        const events = await prisma.event.findMany({
            include: { tiers: true, venue: true, _count: { select: { bookings: true } } },
            orderBy: { date: 'desc' },
        });
        res.json({
            events: events.map((e) => ({
                ...serializeEvent(e),
                bookingCount: e._count.bookings,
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
            include: { tiers: true, venue: true },
        });
        if (!event)
            throw notFound('Event not found');
        res.json({ event: serializeEvent(event) });
    }
    catch (err) {
        next(err);
    }
});
adminRouter.post('/events', async (req, res, next) => {
    try {
        const parsed = eventSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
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
adminRouter.put('/events/:id', async (req, res, next) => {
    try {
        const parsed = eventSchema.partial().safeParse(req.body);
        if (!parsed.success)
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        const d = parsed.data;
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
                    ...(d.tags !== undefined && { tags: toJson(d.tags) }),
                    ...(d.published !== undefined && { published: d.published }),
                },
            });
            // If tiers were provided, replace them wholesale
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
adminRouter.delete('/events/:id', async (req, res, next) => {
    try {
        await prisma.event.delete({ where: { id: String(req.params.id) } });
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
            include: { _count: { select: { venues: true } } },
        });
        res.json({
            organizers: organizers.map((o) => ({
                id: o.id,
                email: o.email,
                name: o.name,
                businessName: o.businessName,
                phone: o.phone,
                status: o.status,
                freeTicketsRemaining: o.freeTicketsRemaining,
                venueCount: o._count.venues,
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
});
adminRouter.put('/organizers/:id/status', async (req, res, next) => {
    try {
        const parsed = statusSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Invalid status');
        const { status } = parsed.data;
        const organizer = await prisma.organizer.update({
            where: { id: String(req.params.id) },
            data: {
                status,
                ...(status === 'approved' && { approvedAt: new Date() }),
            },
        });
        res.json({
            organizer: {
                id: organizer.id,
                status: organizer.status,
                approvedAt: organizer.approvedAt?.toISOString() ?? null,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
const grantSchema = z.object({
    freeTicketsRemaining: z.number().int().min(0),
});
adminRouter.put('/organizers/:id/credit', async (req, res, next) => {
    try {
        const parsed = grantSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Invalid credit amount');
        const organizer = await prisma.organizer.update({
            where: { id: String(req.params.id) },
            data: { freeTicketsRemaining: parsed.data.freeTicketsRemaining },
        });
        res.json({
            organizer: {
                id: organizer.id,
                freeTicketsRemaining: organizer.freeTicketsRemaining,
            },
        });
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
            include: { _count: { select: { bookings: true } } },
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
