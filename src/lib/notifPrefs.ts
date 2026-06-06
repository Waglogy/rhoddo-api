// Per-user notification preferences — parse, defaults, and guardrails.
//
// Stored as a JSON string on `User.notifPrefs` (see schema.prisma). We
// parse on read and merge with DEFAULTS so adding a new field doesn't
// require a DB backfill. Clients write via PATCH /me/notif-prefs; the
// server re-validates on the way in.
//
// The guardrail functions live here too so any caller of sendPushToUser
// can share the same decision logic.

import { prisma } from '../db.js';
import type { NotificationKind } from './push.js';

// ---------- Shape ----------

export type NotifPrefs = {
  // Master switch. When off, we still log transactional rows to the inbox
  // but never push to the device.
  pushEnabled: boolean;

  // Category toggles. Transactional kinds (booking_confirmed, check_in)
  // bypass all of these on purpose — you always hear about your own tickets.
  notifyReminders: boolean;
  notifyNudges: boolean;
  notifyWeather: boolean;
  notifyFestival: boolean;
  notifyDigest: boolean;

  // Quiet hours — local to Asia/Kolkata since the whole user base is in
  // Sikkim. Stored as 24h "HH:MM" strings. If start === end → no quiet
  // hours. Range can wrap midnight (e.g. 22:00 → 07:00).
  quietStart: string; // "HH:MM"
  quietEnd: string;   // "HH:MM"

  // Topics the user cares about — event category keys. Empty = all.
  topics: string[];

  // Guardrails. Defaults chosen so a fresh user gets no more than 3
  // non-transactional pushes a day with at least an hour between them.
  maxPerDay: number;
  minGapMinutes: number;
};

export const DEFAULT_PREFS: NotifPrefs = {
  pushEnabled: true,
  notifyReminders: true,
  notifyNudges: true,
  notifyWeather: true,
  notifyFestival: true,
  notifyDigest: true,
  quietStart: '22:00',
  quietEnd: '07:00',
  topics: [],
  maxPerDay: 3,
  minGapMinutes: 1,
};

// Kinds that bypass every guardrail because they're the user's own actions.
const TRANSACTIONAL: Set<NotificationKind> = new Set([
  'booking_confirmed',
  'check_in',
]);

// ---------- Parse / validate ----------

export function parsePrefs(raw: string | null | undefined): NotifPrefs {
  if (!raw) return { ...DEFAULT_PREFS };
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return { ...DEFAULT_PREFS };
    return { ...DEFAULT_PREFS, ...sanitize(obj) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

// Drops unknown fields and coerces each known field into the right type.
// Called on both read (from DB) and write (from client) so malformed data
// never escapes this module.
export function sanitize(input: any): Partial<NotifPrefs> {
  const out: Partial<NotifPrefs> = {};
  if (typeof input.pushEnabled === 'boolean') out.pushEnabled = input.pushEnabled;
  if (typeof input.notifyReminders === 'boolean') out.notifyReminders = input.notifyReminders;
  if (typeof input.notifyNudges === 'boolean') out.notifyNudges = input.notifyNudges;
  if (typeof input.notifyWeather === 'boolean') out.notifyWeather = input.notifyWeather;
  if (typeof input.notifyFestival === 'boolean') out.notifyFestival = input.notifyFestival;
  if (typeof input.notifyDigest === 'boolean') out.notifyDigest = input.notifyDigest;
  if (isHHMM(input.quietStart)) out.quietStart = input.quietStart;
  if (isHHMM(input.quietEnd)) out.quietEnd = input.quietEnd;
  if (Array.isArray(input.topics)) {
    out.topics = input.topics
      .filter((x: unknown) => typeof x === 'string')
      .slice(0, 20);
  }
  if (Number.isFinite(input.maxPerDay)) {
    out.maxPerDay = clamp(Math.round(input.maxPerDay), 0, 20);
  }
  if (Number.isFinite(input.minGapMinutes)) {
    out.minGapMinutes = clamp(Math.round(input.minGapMinutes), 0, 24 * 60);
  }
  return out;
}

function isHHMM(v: unknown): v is string {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

// ---------- Quiet hours ----------

// True if the given Date falls inside the quiet-hours window. Handles the
// wrap-around case (e.g. 22:00 → 07:00 crosses midnight). We evaluate in
// Asia/Kolkata because that's the user base; the server can run anywhere.
export function inQuietHours(prefs: NotifPrefs, now: Date = new Date()): boolean {
  if (prefs.quietStart === prefs.quietEnd) return false;
  const minutesNow = istMinutesOfDay(now);
  const start = toMinutes(prefs.quietStart);
  const end = toMinutes(prefs.quietEnd);
  if (start < end) {
    // Same-day window: [start, end)
    return minutesNow >= start && minutesNow < end;
  }
  // Wraps midnight: [start, 24h) ∪ [0, end)
  return minutesNow >= start || minutesNow < end;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Minutes elapsed since local midnight in Asia/Kolkata, without pulling
// in a full tz library. Uses Intl to read wall-clock hour/minute.
function istMinutesOfDay(date: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return h * 60 + m;
}

// ---------- Category gate ----------

export function categoryAllowed(prefs: NotifPrefs, kind: NotificationKind): boolean {
  switch (kind) {
    case 'booking_confirmed':
    case 'check_in':
      return true; // transactional — always allowed
    case 'reminder':
      return prefs.notifyReminders;
    case 'nudge':
      return prefs.notifyNudges;
    case 'weather':
      return prefs.notifyWeather;
    case 'festival':
      return prefs.notifyFestival;
    case 'digest':
      return prefs.notifyDigest;
    default:
      return true;
  }
}

// ---------- Guardrail decision ----------

export type GuardDecision =
  | { send: true; reason: 'transactional' | 'allowed' }
  | {
      send: false;
      reason:
        | 'push_disabled'
        | 'category_off'
        | 'quiet_hours'
        | 'cap_reached'
        | 'too_soon'
        | 'fatigued';
    };

// Decide whether to send a given notification right now. Returns a
// structured reason so callers (and logs, and admins) can see *why* a
// nudge was dropped without having to re-derive the decision.
export async function decideGuardrails(
  userId: string,
  kind: NotificationKind,
  prefs: NotifPrefs,
  now: Date = new Date(),
): Promise<GuardDecision> {
  if (TRANSACTIONAL.has(kind)) {
    return { send: true, reason: 'transactional' };
  }

  if (!prefs.pushEnabled) return { send: false, reason: 'push_disabled' };
  if (!categoryAllowed(prefs, kind)) return { send: false, reason: 'category_off' };
  if (inQuietHours(prefs, now)) return { send: false, reason: 'quiet_hours' };

  // Fatigue taper: if the user's last 10 non-transactional sends had
  // nothing opened, halve their daily cap. Keeps us honest with people
  // who are ignoring us — we stop piling on.
  const effectiveCap = (await isFatigued(userId))
    ? Math.max(1, Math.floor(prefs.maxPerDay / 2))
    : prefs.maxPerDay;

  if (effectiveCap === 0) return { send: false, reason: 'cap_reached' };

  // Day boundary is IST (same reason as quiet hours).
  const since = startOfTodayIST(now);
  const todayCount = await prisma.notificationLog.count({
    where: {
      userId,
      sentAt: { gte: since },
      // Exclude transactional kinds from the cap count — you shouldn't
      // lose your booking confirmation because we sent two nudges earlier.
      kind: { notIn: ['booking_confirmed', 'check_in'] },
    },
  });
  if (todayCount >= effectiveCap) return { send: false, reason: 'cap_reached' };

  // Min-gap: how long since the most recent non-transactional send?
  if (prefs.minGapMinutes > 0) {
    const last = await prisma.notificationLog.findFirst({
      where: {
        userId,
        kind: { notIn: ['booking_confirmed', 'check_in'] },
      },
      orderBy: { sentAt: 'desc' },
      select: { sentAt: true },
    });
    if (last) {
      const diffMin = (now.getTime() - last.sentAt.getTime()) / 60_000;
      if (diffMin < prefs.minGapMinutes) {
        return { send: false, reason: 'too_soon' };
      }
    }
  }

  return { send: true, reason: 'allowed' };
}

// Fatigue signal: true when the last 10 non-transactional notifications
// had zero opens. Cheap to compute and self-correcting — one tap and the
// user's back to full cap on their next eligible send.
async function isFatigued(userId: string): Promise<boolean> {
  const recent = await prisma.notificationLog.findMany({
    where: {
      userId,
      kind: { notIn: ['booking_confirmed', 'check_in'] },
    },
    orderBy: { sentAt: 'desc' },
    take: 10,
    select: { openedAt: true },
  });
  if (recent.length < 5) return false; // not enough signal yet
  return recent.every((r) => r.openedAt == null);
}

// ---------- Date helpers ----------

// Midnight-in-IST for "today" in the given Date's frame of reference.
// We compute the IST wall-clock date, then convert it back to a UTC Date
// at IST midnight — works regardless of where the server runs.
function startOfTodayIST(now: Date): Date {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  // IST is UTC+05:30. Midnight IST = previous day 18:30 UTC.
  return new Date(`${y}-${m}-${d}T00:00:00+05:30`);
}
