// Gives every event without a link name one made from its title, for rhoddo.com/r/<slug>.
// Events also get one the next time they're saved, so this is only needed once after deploying.
//
//   npm run backfill-slugs              shows what would change
//   npm run backfill-slugs -- --confirm saves it

import { prisma } from '../src/db.js';
import { uniqueSlugFromTitle } from '../src/lib/eventSlug.js';

const confirm = process.argv.includes('--confirm');

const events = await prisma.event.findMany({
  where: { slug: null },
  select: { id: true, title: true },
  orderBy: { createdAt: 'asc' },
});
console.log(`${events.length} event(s) without a link name.`);
for (const e of events) {
  const slug = await uniqueSlugFromTitle(prisma, e.title);
  console.log(`  ${e.title}  →  /r/${slug}`);
  // Saved one at a time, so the next event's check sees this one's name as taken.
  if (confirm) await prisma.event.update({ where: { id: e.id }, data: { slug } });
}
console.log(confirm ? 'Saved.' : 'Nothing saved. Run again with -- --confirm to save.');
await prisma.$disconnect();
