import { Router } from 'express';
import { prisma } from '../db.js';
import { publicImageUrl } from '../lib/serialize.js';
export const categoriesRouter = Router();
// GET /categories: what buyers browse by and hosts choose from, in display order.
categoriesRouter.get('/', async (_req, res, next) => {
    try {
        const categories = await prisma.category.findMany({
            where: { active: true },
            orderBy: { position: 'asc' },
        });
        res.json({
            categories: categories.map((c) => ({
                key: c.key,
                label: c.label,
                subtitle: c.subtitle,
                image: publicImageUrl(c.image) ?? null,
                icon: c.icon,
                tint: c.tint,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
