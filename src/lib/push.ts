// Expo Push sender + in-DB notification logger.
// https://docs.expo.dev/push-notifications/sending-notifications/
//
// One entry point — `sendPushToUser` — which:
//   1. Evaluates per-user guardrails (prefs, quiet hours, cap, min-gap, fatigue)
//   2. Always writes a NotificationLog row for transactional kinds so the
//      inbox is authoritative, even if the OS push gets dropped
//   3. For non-transactional kinds, only logs + pushes when guardrails allow
//   4. Looks up every live DeviceToken for the user
//   5. Batches to Expo's /send endpoint (100 per batch)
//   6. Prunes tokens Expo reports as invalid
//
// Transactional callers (booking confirmed, check-in done) just call this and
// move on — delivery is best-effort, never block the API response.

import { prisma } from '../db.js';
import { parsePrefs, decideGuardrails } from './notifPrefs.js';

const EXPO_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_TOKEN_RE = /^ExponentPushToken\[[^\]]+\]$|^ExpoPushToken\[[^\]]+\]$/;

export type PushPayload = {
  title: string;
  body: string;
  // Deep-link route + any extras the mobile app reads on tap.
  data?: Record<string, unknown>;
};

export type NotificationKind =
  | 'booking_confirmed'
  | 'check_in'
  | 'nudge'
  | 'reminder'
  | 'digest'
  | 'weather'
  | 'festival';

type SendArgs = PushPayload & {
  userId: string;
  kind: NotificationKind;
  eventId?: string;
  score?: number;
};

// Fire-and-forget by design — we log errors but never throw back to the caller.
export async function sendPushToUser(args: SendArgs): Promise<void> {
  const { userId, kind, title, body, data, eventId, score } = args;

  // 0. Guardrail check. Transactional kinds always pass; everything else
  //    gets scrutinised (prefs, quiet hours, daily cap, min-gap, fatigue).
  //    A dropped nudge is NOT written to the inbox — logging it would
  //    silently undermine the cap and confuse the user.
  let allow = true;
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notifPrefs: true },
    });
    const prefs = parsePrefs(user?.notifPrefs);
    const decision = await decideGuardrails(userId, kind, prefs);
    allow = decision.send;
    if (!allow) {
      console.log(
        `[push] drop ${kind} for ${userId}: ${decision.reason}`,
      );
      return;
    }
  } catch (err) {
    // If the guardrail check itself errors we fall through and deliver —
    // better to over-send once than silently drop a booking confirmation.
    console.error('[push] guardrail check failed', err);
  }

  // 1. Always log — even if the user has no device tokens, the inbox still
  //    shows the notification next time they open the app.
  try {
    await prisma.notificationLog.create({
      data: {
        userId,
        kind,
        title,
        body,
        data: JSON.stringify(data ?? {}),
        eventId,
        score,
      },
    });
  } catch (err) {
    console.error('[push] failed to write NotificationLog', err);
  }

  // 2. Pull tokens and send.
  let tokens: { id: string; token: string }[] = [];
  try {
    tokens = await prisma.deviceToken.findMany({
      where: { userId },
      select: { id: true, token: true },
    });
  } catch (err) {
    console.error('[push] failed to load device tokens', err);
    return;
  }

  if (tokens.length === 0) return;

  const messages = tokens
    .filter((t) => EXPO_TOKEN_RE.test(t.token))
    .map((t) => ({
      to: t.token,
      sound: 'default' as const,
      title,
      body,
      data: { ...(data ?? {}), kind, eventId },
      priority: 'high' as const,
    }));

  if (messages.length === 0) return;

  // Expo accepts up to 100 messages per request. For the Sikkim scale this
  // will almost always fit in a single call, but batch anyway for correctness.
  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100);
    try {
      const res = await fetch(EXPO_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(batch),
      });
      const json: any = await res.json().catch(() => null);

      // Expo returns { data: [ { status, id?, message?, details? }, ... ] }.
      // A DeviceNotRegistered error means the token is dead — drop it.
      if (Array.isArray(json?.data)) {
        for (let j = 0; j < json.data.length; j++) {
          const r = json.data[j];
          if (r?.status === 'error' && r?.details?.error === 'DeviceNotRegistered') {
            const deadToken = batch[j]?.to;
            if (deadToken) {
              await prisma.deviceToken
                .deleteMany({ where: { token: deadToken } })
                .catch(() => {});
            }
          }
        }
      }
    } catch (err) {
      console.error('[push] expo send failed', err);
    }
  }
}

// Quick validator for the /me/push/register route.
export function isValidExpoPushToken(value: unknown): value is string {
  return typeof value === 'string' && EXPO_TOKEN_RE.test(value);
}
