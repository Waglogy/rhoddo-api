import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { prisma } from './db.js';
import { toJson } from './lib/serialize.js';
import { FREE_TICKET_ALLOWANCE } from './lib/fees.js';
// Reuse the Sikkim mock content from Phase 1
const daysFromNow = (d) => {
    const date = new Date();
    date.setDate(date.getDate() + d);
    return date;
};
const venuesData = [
    {
        id: 'v1',
        name: 'The Elgin Mount Pandim',
        kind: 'resort',
        district: 'Pelling',
        address: 'Kanchenjunga View, Pelling',
        image: 'https://images.unsplash.com/photo-1566073771259-6a8506099945?w=800',
        cover: 'https://images.unsplash.com/photo-1519681393784-d120267933ba?w=1200',
        rating: 4.8,
        blurb: 'Colonial-era resort facing Kanchenjunga, hosts monthly chef tables and live sets on the lawn.',
    },
    {
        id: 'v2',
        name: 'Nimtho Sikkimese Kitchen',
        kind: 'restaurant',
        district: 'Gangtok',
        address: 'Tibet Road, Gangtok',
        image: 'https://images.unsplash.com/photo-1552566626-52f8b828add9?w=800',
        cover: 'https://images.unsplash.com/photo-1414235077428-338989a2e8c0?w=1200',
        rating: 4.7,
        blurb: 'Sikkim\u2019s flagship native-cuisine restaurant. Phagshapa, gundruk, and seasonal tasting menus.',
    },
    {
        id: 'v3',
        name: 'Mayfair Spa Resort',
        kind: 'resort',
        district: 'Gangtok',
        address: 'Lower Samdur Block, Ranipool',
        image: 'https://images.unsplash.com/photo-1582719478250-c89cae4dc85b?w=800',
        cover: 'https://images.unsplash.com/photo-1601918774946-25832a4be0d6?w=1200',
        rating: 4.6,
        blurb: 'Heritage hillside resort with open-air amphitheatre and weekend cultural programming.',
    },
    {
        id: 'v4',
        name: 'Rumtek Monastery Courtyard',
        kind: 'monastery',
        district: 'Gangtok',
        address: 'Rumtek, 24 km from Gangtok',
        image: 'https://images.unsplash.com/photo-1609858051944-22f8f4e53c2c?w=800',
        cover: 'https://images.unsplash.com/photo-1527685609591-44b0aef2400b?w=1200',
        rating: 4.9,
        blurb: 'Seat of the Karmapa. Cham dances and masked festivals on ceremonial dates.',
    },
    {
        id: 'v5',
        name: 'The Chumbi Mountain Retreat',
        kind: 'resort',
        district: 'Ravangla',
        address: 'Ravangla ridge',
        image: 'https://images.unsplash.com/photo-1571003123894-1f0594d2b5d9?w=800',
        cover: 'https://images.unsplash.com/photo-1505142468610-359e7d316be0?w=1200',
        rating: 4.5,
        blurb: 'Pine-forest retreat above Ravangla. Bonfire acoustic nights and Sikkimese thalis.',
    },
    {
        id: 'v6',
        name: 'Taste of Tibet',
        kind: 'restaurant',
        district: 'Gangtok',
        address: 'M.G. Marg, Gangtok',
        image: 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=800',
        cover: 'https://images.unsplash.com/photo-1517244683847-7456b63c5969?w=1200',
        rating: 4.4,
        blurb: 'M.G. Marg institution. Momos, thukpa, and periodic dumpling masterclasses.',
    },
];
const eventsData = [
    {
        title: 'Himalayan Sound Sessions',
        tagline: 'Acoustic nights under Kanchenjunga',
        category: 'music',
        district: 'Pelling',
        date: daysFromNow(3),
        venueId: 'v1',
        hostName: 'Elgin Mount Pandim',
        image: 'https://images.unsplash.com/photo-1501386761578-eac5c94b800a?w=1200',
        gallery: [
            'https://images.unsplash.com/photo-1429962714451-bb934ecdc4ec?w=1200',
            'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=1200',
            'https://images.unsplash.com/photo-1459749411175-04bf5292ceea?w=1200',
        ],
        colorHint: '#C8402B',
        priceFromINR: 1200,
        about: 'Three Himalayan-folk and indie artists across one night on the Mount Pandim lawn. Bonfires, a Sikkimese small-plate menu, and an unobstructed view of the third-highest peak on Earth.',
        tags: ['Acoustic', 'Outdoor', '18+'],
        attendees: 312,
        rating: 4.8,
        tiers: [
            { name: 'Lawn Seating', priceINR: 1200, perks: ['Welcome chang', 'Open lawn'], capacity: 50 },
            { name: 'Firepit Circle', priceINR: 2400, perks: ['Reserved firepit', 'Dinner platter', 'Welcome chang'], capacity: 20 },
            { name: 'Kanchen Suite', priceINR: 6500, perks: ['Private suite view', 'Butler', 'Full dinner', 'Artist meet'], capacity: 4 },
        ],
    },
    {
        title: 'Phagshapa Chef Table',
        tagline: 'Ten-course Sikkimese tasting',
        category: 'food',
        district: 'Gangtok',
        date: daysFromNow(5),
        venueId: 'v2',
        hostName: 'Nimtho',
        image: 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=1200',
        gallery: [
            'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=1200',
            'https://images.unsplash.com/photo-1504674900247-0877df9cc836?w=1200',
        ],
        colorHint: '#E8B84A',
        priceFromINR: 2200,
        about: 'Chef Doma walks you through ten courses rooted in traditional Sikkimese pantry — phagshapa, gundruk soup, sael roti, and seasonal wild greens from the Gangtok hills.',
        tags: ['Omnivore', 'Tasting', 'Seated'],
        attendees: 48,
        rating: 4.9,
        tiers: [
            { name: 'Communal Table', priceINR: 2200, perks: ['Ten-course', 'Welcome drink'], capacity: 16 },
            { name: 'Chef\u2019s Counter', priceINR: 4800, perks: ['Front row', 'Wine pairing', 'Signed menu'], capacity: 6 },
        ],
    },
    {
        title: 'Losar Cham Dance',
        tagline: 'Masked ritual, Rumtek Monastery',
        category: 'cultural',
        district: 'Gangtok',
        date: daysFromNow(12),
        venueId: 'v4',
        hostName: 'Rumtek Monastery',
        image: 'https://images.unsplash.com/photo-1609858051944-22f8f4e53c2c?w=1200',
        gallery: [
            'https://images.unsplash.com/photo-1527685609591-44b0aef2400b?w=1200',
            'https://images.unsplash.com/photo-1506259091721-347e791bab0f?w=1200',
        ],
        colorHint: '#B88A1F',
        priceFromINR: 0,
        about: 'The Cham, or masked ritual dance, marks the Tibetan New Year. Monks of Rumtek perform the traditional sequences in full regalia in the monastery\u2019s main courtyard.',
        tags: ['Traditional', 'Family', 'Outdoor'],
        attendees: 1200,
        tiers: [
            { name: 'General Entry', priceINR: 0, perks: ['Courtyard access'], capacity: 500 },
            { name: 'Reserved View', priceINR: 400, perks: ['Raised platform', 'Printed program'], capacity: 60 },
        ],
    },
    {
        title: 'Pine & Fire Weekend',
        tagline: 'Bonfire + acoustic + thali',
        category: 'resort',
        district: 'Ravangla',
        date: daysFromNow(8),
        endDate: daysFromNow(10),
        venueId: 'v5',
        hostName: 'Chumbi Mountain Retreat',
        image: 'https://images.unsplash.com/photo-1470770841072-f978cf4d019e?w=1200',
        gallery: [
            'https://images.unsplash.com/photo-1504280390367-361c6d9f38f4?w=1200',
            'https://images.unsplash.com/photo-1441829266145-6d4bfb7a3a62?w=1200',
        ],
        colorHint: '#2E6E5B',
        priceFromINR: 4500,
        about: 'A two-night escape above Ravangla. Pine forest walks in the morning, acoustic sets by the fire at night, and a full Sikkimese thali between.',
        tags: ['Weekend', 'Stay', 'Outdoor'],
        attendees: 60,
        rating: 4.7,
        tiers: [
            { name: 'Night Pass', priceINR: 4500, perks: ['Bonfire', 'Thali', 'Live set'], capacity: 30 },
            { name: 'Stay + Pass (2N)', priceINR: 11500, perks: ['2 nights stay', 'All meals', 'Bonfire', 'Live set'], capacity: 12 },
        ],
    },
    {
        title: 'Goecha La Ridge Trek',
        tagline: 'Five-day guided expedition',
        category: 'adventure',
        district: 'Yuksom',
        date: daysFromNow(22),
        endDate: daysFromNow(26),
        venueId: 'v1',
        hostName: 'Sikkim Alpine Co.',
        image: 'https://images.unsplash.com/photo-1486911278844-a81c5267e227?w=1200',
        gallery: [
            'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?w=1200',
            'https://images.unsplash.com/photo-1519681393784-d120267933ba?w=1200',
        ],
        colorHint: '#5B7FB9',
        priceFromINR: 18000,
        about: 'The classic five-day trek to Goecha La pass for a sunrise view of the Kanchenjunga massif. Guided, permitted, and small-group.',
        tags: ['Trek', 'Multi-day', 'Permit'],
        attendees: 8,
        rating: 4.9,
        tiers: [
            { name: 'Group Trek', priceINR: 18000, perks: ['Guide', 'Permits', 'Meals', 'Camping'], capacity: 10 },
            { name: 'Private Guided', priceINR: 42000, perks: ['Private guide', 'Porter', 'Permits', 'Meals', 'Camping'], capacity: 4 },
        ],
    },
    {
        title: 'Momo Masterclass',
        tagline: 'Learn the fold, eat the result',
        category: 'food',
        district: 'Gangtok',
        date: daysFromNow(2),
        venueId: 'v6',
        hostName: 'Taste of Tibet',
        image: 'https://images.unsplash.com/photo-1534422298391-e4f8c172dddb?w=1200',
        gallery: ['https://images.unsplash.com/photo-1496116218417-1a781b1c416c?w=1200'],
        colorHint: '#C8402B',
        priceFromINR: 900,
        about: 'A two-hour class on the classic Sikkimese-Tibetan momo — dough, fold, steam, and a bowl of jhol to finish.',
        tags: ['Beginner', 'Hands-on'],
        attendees: 10,
        tiers: [
            { name: 'Hands-on Class', priceINR: 900, perks: ['All ingredients', 'Tea', 'Eat-in'], capacity: 12 },
        ],
    },
    {
        title: 'Maghe Mela',
        tagline: 'River fair at Jorethang',
        category: 'festival',
        district: 'Namchi',
        date: daysFromNow(18),
        endDate: daysFromNow(20),
        venueId: 'v3',
        hostName: 'Sikkim Tourism',
        image: 'https://images.unsplash.com/photo-1504387828636-abeb50778c0c?w=1200',
        gallery: ['https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?w=1200'],
        colorHint: '#E8B84A',
        priceFromINR: 150,
        about: 'An annual river fair on the Rangeet. Food stalls, folk music, handlooms, and the traditional ritual bath at dawn on Maghe Sankranti.',
        tags: ['Family', 'Outdoor', 'Traditional'],
        attendees: 8000,
        tiers: [
            { name: 'Day Pass', priceINR: 150, perks: ['Fair access'], capacity: 1000 },
            { name: 'Three-day Pass', priceINR: 350, perks: ['Full fair', 'Food coupons'], capacity: 300 },
        ],
    },
];
async function main() {
    console.log('Seeding Rhoddo database...');
    // Clear existing data
    await prisma.ticket.deleteMany();
    await prisma.booking.deleteMany();
    await prisma.promoCode.deleteMany();
    await prisma.ticketTier.deleteMany();
    await prisma.event.deleteMany();
    await prisma.venue.deleteMany();
    await prisma.feePayment.deleteMany();
    await prisma.organizer.deleteMany();
    await prisma.user.deleteMany();
    await prisma.admin.deleteMany();
    // Admin
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@rhoddo.local';
    const adminPassword = process.env.ADMIN_PASSWORD || 'tashi2026';
    await prisma.admin.create({
        data: {
            email: adminEmail,
            name: 'Rhoddo Admin',
            passwordHash: await bcrypt.hash(adminPassword, 10),
            role: 'superadmin',
        },
    });
    console.log(`  admin → ${adminEmail} / ${adminPassword}`);
    // Demo user
    const demoEmail = 'tenzin@sikkim.in';
    const demoPassword = 'tashi2026';
    await prisma.user.create({
        data: {
            email: demoEmail,
            name: 'Tenzin Bhutia',
            phone: '+91 98000 00000',
            passwordHash: await bcrypt.hash(demoPassword, 10),
        },
    });
    console.log(`  demo user → ${demoEmail} / ${demoPassword}`);
    // Demo organizer (a host who lists on Rhoddo)
    const orgEmail = 'host@elginpandim.local';
    const orgPassword = 'tashi2026';
    const demoOrganizer = await prisma.organizer.create({
        data: {
            email: orgEmail,
            name: 'Pema Sherpa',
            businessName: 'Elgin Mount Pandim',
            phone: '+919800011111',
            phoneVerified: true,
            passwordHash: await bcrypt.hash(orgPassword, 10),
            status: 'approved',
            approvedAt: new Date(),
            freeTicketsRemaining: FREE_TICKET_ALLOWANCE,
        },
    });
    console.log(`  demo organizer → ${orgEmail} / ${orgPassword}`);
    // Venues — use the stable ids from mock. Assign v1 to the demo organizer.
    const venueMap = {};
    for (const v of venuesData) {
        const created = await prisma.venue.create({
            data: {
                name: v.name,
                kind: v.kind,
                district: v.district,
                address: v.address,
                image: v.image,
                cover: v.cover,
                rating: v.rating,
                blurb: v.blurb,
                organizerId: v.id === 'v1' ? demoOrganizer.id : null,
            },
        });
        venueMap[v.id] = created.id;
    }
    console.log(`  ${venuesData.length} venues (1 owned by demo organizer)`);
    // Events + tiers
    let firstOrgEventId = null;
    for (const e of eventsData) {
        const created = await prisma.event.create({
            data: {
                title: e.title,
                tagline: e.tagline,
                category: e.category,
                district: e.district,
                date: e.date,
                endDate: e.endDate ?? null,
                venueId: venueMap[e.venueId],
                hostName: e.hostName,
                image: e.image,
                gallery: toJson(e.gallery),
                colorHint: e.colorHint,
                priceFromINR: e.priceFromINR,
                about: e.about,
                tags: toJson(e.tags),
                attendees: e.attendees,
                rating: e.rating ?? null,
                tiers: {
                    create: e.tiers.map((t) => ({
                        name: t.name,
                        priceINR: t.priceINR,
                        perks: toJson(t.perks),
                        capacity: t.capacity,
                    })),
                },
            },
        });
        if (e.venueId === 'v1' && !firstOrgEventId)
            firstOrgEventId = created.id;
    }
    console.log(`  ${eventsData.length} events`);
    // Sample promo code on the first organizer-owned event
    if (firstOrgEventId) {
        await prisma.promoCode.create({
            data: {
                eventId: firstOrgEventId,
                code: 'EARLYBIRD',
                kind: 'percent',
                amount: 20,
                maxRedemptions: 50,
                active: true,
            },
        });
        console.log(`  promo → EARLYBIRD (20% off, first organizer event)`);
    }
    console.log('Seed complete.');
}
main()
    .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
})
    .finally(async () => {
    await prisma.$disconnect();
});
