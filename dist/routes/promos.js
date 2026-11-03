import { Router } from 'express';
import { prisma } from '../db.js';
import { publicImageUrl } from '../lib/serialize.js';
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
            include: { event: { select: { id: true, published: true } } },
            orderBy: { position: 'asc' },
        });
        res.json({
            promos: slides.map((s) => ({
                id: s.id,
                image: publicImageUrl(s.image),
                title: s.title,
                subtitle: s.subtitle,
                // Only link to events people can actually open.
                eventId: s.event?.published ? s.event.id : null,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
