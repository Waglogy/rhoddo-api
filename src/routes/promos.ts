import { Router } from 'express';
import { prisma } from '../db.js';
import { publicImageUrl } from '../lib/serialize.js';
import { PUBLIC_EVENT } from '../lib/publicEvents.js';

export const promosRouter = Router();

// GET /promos: the slides at the top of the app's home screen, in display order.
promosRouter.get('/', async (_req, res, next) => {
  try {
    const now = new Date();
    const slides = await prisma.promoSlide.findMany({
      where: {
        active: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: { position: 'asc' },
    });
    // Only link to events people can actually open (same rule as the catalogue).
    const linked = slides.map((s) => s.eventId).filter((id): id is string => !!id);
    const openable = new Set(
      linked.length
        ? (await prisma.event.findMany({ where: { id: { in: linked }, ...PUBLIC_EVENT }, select: { id: true } })).map((e) => e.id)
        : [],
    );
    res.json({
      promos: slides.map((s) => ({
        id: s.id,
        image: publicImageUrl(s.image),
        title: s.title,
        subtitle: s.subtitle,
        eventId: s.eventId && openable.has(s.eventId) ? s.eventId : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});
