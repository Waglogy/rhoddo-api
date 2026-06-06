import { Router } from 'express';
import { prisma } from '../db.js';
import { serializeEvent } from '../lib/serialize.js';
import { notFound } from '../lib/errors.js';

export const eventsRouter = Router();

// GET /events — list with optional filters
eventsRouter.get('/', async (req, res, next) => {
  try {
    const { category, district, q } = req.query as Record<string, string | undefined>;

    const where: any = { published: true };
    if (category) where.category = category;
    if (district) where.district = district;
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
      events: events.map((e) => {
        const booked = e.bookings.reduce((sum, b) => sum + b.qty, 0);
        return serializeEvent({ ...e, attendees: booked });
      }),
    });
  } catch (err) {
    next(err);
  }
});

// GET /events/featured — first upcoming event
eventsRouter.get('/featured', async (_req, res, next) => {
  try {
    const event = await prisma.event.findFirst({
      where: { published: true, date: { gte: new Date() } },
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
    if (!event) {
      res.json({ event: null });
      return;
    }
    const booked = event.bookings.reduce((sum, b) => sum + b.qty, 0);
    res.json({ event: serializeEvent({ ...event, attendees: booked }) });
  } catch (err) {
    next(err);
  }
});

// GET /events/:id — single event
eventsRouter.get('/:id', async (req, res, next) => {
  try {
    const event = await prisma.event.findUnique({
      where: { id: String(req.params.id) },
      include: {
        tiers: true,
        venue: true,
        bookings: {
          where: { status: 'confirmed' },
          select: { qty: true },
        },
      },
    });
    if (!event) throw notFound('Event not found');
    const booked = event.bookings.reduce((sum, b) => sum + b.qty, 0);
    res.json({ event: serializeEvent({ ...event, attendees: booked }) });
  } catch (err) {
    next(err);
  }
});
