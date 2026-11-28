import { prisma } from '../db.js';
import { sendPushToUser } from './push.js';

// ── Sikkim Festivals & Celebrations 2026 ──

type FestivalType = 'public' | 'restricted' | 'cultural';

type Festival = {
  date: string; // ISO date e.g. '2026-01-15'
  name: string;
  type: FestivalType;
};

const FESTIVALS: Festival[] = [
  // January
  { date: '2026-01-15', name: 'Maghe Sankranti', type: 'public' },
  { date: '2026-01-19', name: 'Sonam Lochhar', type: 'public' },
  // February
  { date: '2026-02-18', name: 'Losar', type: 'public' },
  // March
  { date: '2026-03-03', name: 'Bhumchu', type: 'cultural' },
  { date: '2026-03-27', name: 'Chaite Dasain', type: 'public' },
  // May
  { date: '2026-05-01', name: 'Shyadar Pidar', type: 'cultural' },
  { date: '2026-05-07', name: 'Ubhauli Sakewa', type: 'public' },
  { date: '2026-05-16', name: 'Sikkim State Day', type: 'public' },
  { date: '2026-05-31', name: 'Saga Dawa', type: 'public' },
  // July
  { date: '2026-07-13', name: 'Bhanu Jayanti', type: 'public' },
  { date: '2026-07-18', name: 'Drukpa Tshe-zi', type: 'cultural' },
  { date: '2026-07-24', name: 'Guru Rimpoche\u2019s Thrunkar', type: 'public' },
  // August
  { date: '2026-08-08', name: 'Tendong Lho Rum Faat', type: 'public' },
  { date: '2026-08-20', name: 'Nepali Bhasa Manyata Diwas', type: 'cultural' },
  { date: '2026-08-28', name: 'Pang-Lhabsol', type: 'public' },
  // September
  { date: '2026-09-14', name: 'Teej (Haritalika)', type: 'public' },
  { date: '2026-09-25', name: 'Indrajatra', type: 'cultural' },
  // October
  { date: '2026-10-19', name: 'Durga Puja (Dasain)', type: 'public' },
  // November
  { date: '2026-11-01', name: 'Lhabab Duechen', type: 'public' },
  { date: '2026-11-09', name: 'Laxmi Puja (Deepawali)', type: 'public' },
  { date: '2026-11-30', name: 'Sakewa (Udhauli)', type: 'public' },
  // December
  { date: '2026-12-09', name: 'Kagyad Dance', type: 'cultural' },
  { date: '2026-12-15', name: 'Losoong / Namsoong', type: 'public' },
  { date: '2026-12-15', name: 'Nyenpa Guzom', type: 'cultural' },
  { date: '2026-12-15', name: 'Chasok Tongnam', type: 'public' },
  { date: '2026-12-23', name: 'Teyongsi Sirijunga Sawan Tongnam', type: 'cultural' },
  { date: '2026-12-28', name: 'Barahimizong', type: 'public' },
  { date: '2026-12-30', name: 'Tamu Lochar', type: 'public' },
];

// ── Helpers ──

/** Get current date string in IST (Asia/Kolkata), e.g. '2026-07-13' */
function getISTDateString(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // en-CA gives YYYY-MM-DD
}

/** Get current hours and minutes in IST */
function getISTTime(date: Date): { hours: number; minutes: number } {
  const parts = date.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).split(':');
  return { hours: parseInt(parts[0], 10), minutes: parseInt(parts[1], 10) };
}

/** Get tomorrow's date string in IST */
function getTomorrowISTDateString(date: Date): string {
  // Create a date object that represents "now" in IST, then add one day
  const istStr = date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
  const istDate = new Date(istStr);
  istDate.setDate(istDate.getDate() + 1);
  const y = istDate.getFullYear();
  const m = String(istDate.getMonth() + 1).padStart(2, '0');
  const d = String(istDate.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getFestivalsForDate(dateStr: string): Festival[] {
  return FESTIVALS.filter(f => f.date === dateStr);
}

/** Format a list of festival names for notification text */
function formatFestivalNames(festivals: Festival[]): string {
  if (festivals.length === 1) return festivals[0].name;
  if (festivals.length === 2) return `${festivals[0].name} & ${festivals[1].name}`;
  const last = festivals[festivals.length - 1].name;
  const rest = festivals.slice(0, -1).map(f => f.name).join(', ');
  return `${rest} & ${last}`;
}

// ── Notification senders ──

/** Track which date+time combos have already fired to avoid duplicates */
const firedSet = new Set<string>();

async function sendToAllUsers(title: string, body: string) {
  // Deleted accounts (kept only to hold their past bookings) never get notifications.
  const users = await prisma.user.findMany({ where: { deletedAt: null }, select: { id: true } });
  for (const user of users) {
    await sendPushToUser({
      userId: user.id,
      kind: 'festival',
      title,
      body,
      data: { route: '/(tabs)/home' },
    });
  }
}

/**
 * Runs at 7:30 PM IST — checks if tomorrow has any festival.
 * Sends an eve-of-festival notification to all users.
 */
export async function sendEveNotifications() {
  const now = new Date();
  const tomorrowStr = getTomorrowISTDateString(now);
  const key = `eve:${tomorrowStr}`;

  if (firedSet.has(key)) return;

  const festivals = getFestivalsForDate(tomorrowStr);
  if (festivals.length === 0) return;

  firedSet.add(key);

  const names = formatFestivalNames(festivals);
  const title = festivals.length === 1
    ? `Tomorrow: ${festivals[0].name}`
    : `Tomorrow: ${festivals.length} Festivals in Sikkim`;
  const body = festivals.length === 1
    ? `${festivals[0].name} is tomorrow! Open the app to learn about this celebration.`
    : `${names} — all celebrated tomorrow! Tap to explore these festivals.`;

  console.log(`[FestivalCron] Sending eve notifications for ${tomorrowStr}: ${names}`);
  await sendToAllUsers(title, body);
}

/**
 * Runs at 7:00 AM IST — checks if today has any festival.
 * Sends a morning celebratory notification to all users.
 */
export async function sendMorningNotifications() {
  const now = new Date();
  const todayStr = getISTDateString(now);
  const key = `morning:${todayStr}`;

  if (firedSet.has(key)) return;

  const festivals = getFestivalsForDate(todayStr);
  if (festivals.length === 0) return;

  firedSet.add(key);

  const names = formatFestivalNames(festivals);
  const title = festivals.length === 1
    ? `Happy ${festivals[0].name}!`
    : `Happy Festival Day!`;
  const body = festivals.length === 1
    ? `Wishing you a wonderful ${festivals[0].name}. Celebrate the spirit of Sikkim!`
    : `Today we celebrate ${names}. Wishing you joy on this special day in Sikkim!`;

  console.log(`[FestivalCron] Sending morning notifications for ${todayStr}: ${names}`);
  await sendToAllUsers(title, body);
}

// ── Cron loop ──

let intervalId: ReturnType<typeof setInterval> | null = null;

/**
 * Starts the festival notification cron.
 * Checks every 60 seconds whether it's time to send eve (19:30 IST)
 * or morning (07:00 IST) notifications.
 */
export function startFestivalCron() {
  if (intervalId) {
    console.log('[FestivalCron] Already running, skipping duplicate start.');
    return;
  }

  console.log('[FestivalCron] Started — checking every 60s for festival notification times.');

  const check = async () => {
    try {
      const now = new Date();
      const { hours, minutes } = getISTTime(now);

      // A 15-minute window rather than one exact minute, so a late tick or a restart at the
      // wrong moment doesn't skip the day. Each send marks itself done, so it fires once.
      // 7:00 AM IST — morning notifications
      if (hours === 7 && minutes < 15) {
        await sendMorningNotifications();
      }

      // 7:30 PM IST — eve notifications
      if (hours === 19 && minutes >= 30 && minutes < 45) {
        await sendEveNotifications();
      }
    } catch (err) {
      console.error('[FestivalCron] Error during check:', err);
    }
  };

  // Run an initial check immediately in case server restarts at a target time
  check();

  intervalId = setInterval(check, 60_000);
}
