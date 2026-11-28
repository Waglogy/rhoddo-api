import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireUser } from '../middleware/auth.js';
import { serializeEvent } from '../lib/serialize.js';
import { badRequest, notFound } from '../lib/errors.js';
import { PUBLIC_EVENT, attendeesByEvent } from '../lib/publicEvents.js';

export const savedEventsRouter = Router();

// GET /saved-events — list user's saved events
savedEventsRouter.get('/', requireUser, async (req, res, next) => {
  try {
    const userId = req.auth!.sub;
    const saved = await prisma.savedEvent.findMany({
      // Only events the public may see (same rule as the catalogue): pausing an event or
      // suspending its host removes it from every buyer-facing list.
      where: { userId, event: PUBLIC_EVENT },
      include: {
        event: {
          include: { tiers: true, venue: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const attendees = await attendeesByEvent(saved.map((s) => s.eventId));
    res.json({
      events: saved.map((s) => ({
        ...serializeEvent({ ...s.event, attendees: attendees.get(s.eventId) ?? 0 }),
        savedAt: s.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /saved-events — save an event
const saveSchema = z.object({ eventId: z.string().min(1) });

savedEventsRouter.post('/', requireUser, async (req, res, next) => {
  try {
    const userId = req.auth!.sub;
    const parsed = saveSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('eventId required');

    const event = await prisma.event.findFirst({ where: { id: parsed.data.eventId, ...PUBLIC_EVENT } });
    if (!event) throw notFound('Event not found');

    await prisma.savedEvent.upsert({
      where: { userId_eventId: { userId, eventId: parsed.data.eventId } },
      create: { userId, eventId: parsed.data.eventId },
      update: {},
    });

    res.json({ saved: true });
  } catch (err) {
    next(err);
  }
});

// DELETE /saved-events/:eventId — unsave an event
savedEventsRouter.delete('/:eventId', requireUser, async (req, res, next) => {
  try {
    const userId = req.auth!.sub;
    const eventId = String(req.params.eventId);

    await prisma.savedEvent.deleteMany({
      where: { userId, eventId },
    });

    res.json({ saved: false });
  } catch (err) {
    next(err);
  }
});

// GET /saved-events/check/:eventId — check if saved
savedEventsRouter.get('/check/:eventId', requireUser, async (req, res, next) => {
  try {
    const userId = req.auth!.sub;
    const eventId = String(req.params.eventId);

    const exists = await prisma.savedEvent.findUnique({
      where: { userId_eventId: { userId, eventId } },
    });

    res.json({ saved: !!exists });
  } catch (err) {
    next(err);
  }
});
