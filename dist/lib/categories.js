// Event categories are data, so admins can add and change them.
import { prisma } from '../db.js';
import { badRequest } from './errors.js';
/** Fee and review rules depend on this one, so it can be edited but never removed. */
export const PROTECTED_CATEGORY = 'cultural';
/** Images are left empty so the app keeps its built-in artwork until an admin uploads new ones. */
// Sports comes first: Rhoddo launches with marathons, runs and races.
const DEFAULT_CATEGORIES = [
    { key: 'sports', label: 'Sports', subtitle: 'runs & races', icon: 'bicycle', tint: '#8CA8D1' },
    { key: 'music', label: 'Live Music', subtitle: 'gigs & nights', icon: 'musical-notes', tint: '#D1364B' },
    { key: 'food', label: 'Food & Dining', subtitle: 'chef tables', icon: 'restaurant', tint: '#E8B84A' },
    { key: 'cultural', label: 'Cultural', subtitle: 'heritage & rituals', icon: 'color-palette', tint: '#5B7FB9' },
    { key: 'workshop', label: 'Workshops', subtitle: 'hands-on', icon: 'construct', tint: '#4A9C7F' },
    { key: 'festival', label: 'Festivals', subtitle: 'seasonal', icon: 'sparkles', tint: '#E8576A' },
    { key: 'adventure', label: 'Adventure', subtitle: 'trek & ride', icon: 'trail-sign', tint: '#2E6E5B' },
    { key: 'resort', label: 'Stays & Retreats', subtitle: 'weekend stays', icon: 'bed', tint: '#B88A1F' },
];
/** First run only. Never touches categories once any exist, so admin changes stick. */
export async function ensureDefaultCategories() {
    if ((await prisma.category.count()) > 0)
        return;
    await prisma.category.createMany({
        data: DEFAULT_CATEGORIES.map((c, position) => ({ ...c, position })),
        skipDuplicates: true,
    });
}
/** An event may use any visible category, and may keep the one it already has. */
export async function assertCategoryAllowed(key, currentKey) {
    if (key === currentKey)
        return;
    const category = await prisma.category.findUnique({ where: { key }, select: { active: true } });
    if (!category?.active)
        throw badRequest('Please choose a valid category');
}
/** "Night Markets!" becomes "night-markets", with a number added if that's taken. */
export async function newCategoryKey(label) {
    const base = label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'category';
    for (let n = 1;; n += 1) {
        const key = n === 1 ? base : `${base}-${n}`;
        if (!(await prisma.category.findUnique({ where: { key }, select: { id: true } })))
            return key;
    }
}
