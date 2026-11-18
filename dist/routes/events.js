import { Router } from 'express';
import { prisma } from '../db.js';
import { serializeEvent } from '../lib/serialize.js';
import { notFound } from '../lib/errors.js';
import { eventHasEnded } from '../lib/eventRules.js';
export const eventsRouter = Router();
/**
 * Events an admin chose to show first, then the rest by date, then past events.
 * Expects events already sorted by date. Past events never hold the top spot.
 */
function sortForDisplay(events) {
    const group = (e) => (eventHasEnded(e.date, e.endDate) ? 2 : e.showFirstRank !== null ? 0 : 1);
    return events
        .map((e, index) => ({ e, index }))
        .sort((a, b) => group(a.e) - group(b.e) ||
        (b.e.showFirstRank ?? 0) - (a.e.showFirstRank ?? 0) ||
        a.index - b.index)
        .map(({ e }) => e);
}
// GET /events — list with optional filters
eventsRouter.get('/', async (req, res, next) => {
    try {
        const category = typeof req.query.category === 'string' ? req.query.category : undefined;
        const district = typeof req.query.district === 'string' ? req.query.district : undefined;
        const q = typeof req.query.q === 'string' ? req.query.q : undefined;
        const where = { published: true };
        if (category)
            where.category = category;
        if (district)
            where.district = district;
        if (q) {
            where.OR = [
                { title: { contains: q } },
                { tagline: { contains: q } },
                { hostName: { contains: q } },
            ];
        }
        const events = await prisma.event.findMany({
            where,
            include: {
                tiers: true,
                venue: true,
                bookings: {
                    where: { status: 'confirmed' },
                    select: { qty: true },
                },
            },
            orderBy: { date: 'asc' },
        });
        res.json({
            events: sortForDisplay(events).map((e) => {
                const booked = e.bookings.reduce((sum, b) => sum + b.qty, 0);
                return serializeEvent({ ...e, attendees: booked });
            }),
        });
    }
    catch (err) {
        next(err);
    }
});
// GET /events/featured — first upcoming event
eventsRouter.get('/featured', async (_req, res, next) => {
    try {
        const event = await prisma.event.findFirst({
            where: { published: true, date: { gte: new Date() } },
            orderBy: [{ showFirstRank: { sort: 'desc', nulls: 'last' } }, { date: 'asc' }],
            include: {
                tiers: true,
                venue: true,
                bookings: {
                    where: { status: 'confirmed' },
                    select: { qty: true },
                },
            },
        });
        if (!event) {
            res.json({ event: null });
            return;
        }
        const booked = event.bookings.reduce((sum, b) => sum + b.qty, 0);
        res.json({ event: serializeEvent({ ...event, attendees: booked }) });
    }
    catch (err) {
        next(err);
    }
});
// GET /events/by-slug/:slug — single event by its short link name (rhoddo.com/r/<slug>)
eventsRouter.get('/by-slug/:slug', async (req, res, next) => {
    try {
        res.json({ event: await loadVisibleEvent({ slug: String(req.params.slug).toLowerCase() }) });
    }
    catch (err) {
        next(err);
    }
});
// GET /events/:id — single event
eventsRouter.get('/:id', async (req, res, next) => {
    try {
        res.json({ event: await loadVisibleEvent({ id: String(req.params.id) }) });
    }
    catch (err) {
        next(err);
    }
});
async function loadVisibleEvent(where) {
    const event = await prisma.event.findUnique({
        where,
        include: {
            tiers: true,
            venue: true,
            form: true,
            bookings: {
                where: { status: 'confirmed' },
                select: { qty: true },
            },
        },
    });
    // Treat a paused (unpublished) event exactly like a missing one — a user
    // with a saved/deep-linked id must not be able to view or book it.
    if (!event || !event.published)
        throw notFound('Event not found');
    const booked = event.bookings.reduce((sum, b) => sum + b.qty, 0);
    return serializeEvent({ ...event, attendees: booked });
}
