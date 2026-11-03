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

const EXPO_BASE_URL = 'https://exp.host/--/api/v2/push';
const EXPO_HEADERS = {
  Accept: 'application/json',
  'Accept-encoding': 'gzip, deflate',
  'Content-Type': 'application/json',
};
/** Expo needs a little time before delivery results are ready. */
const RECEIPT_DELAY_MS = Number(process.env.PUSH_RECEIPT_DELAY_MS) || 60_000;

function pushUrl(path: string): string {
  // Only tests may point elsewhere.
  const base =
    process.env.NODE_ENV !== 'production' && process.env.EXPO_PUSH_URL
      ? process.env.EXPO_PUSH_URL
      : EXPO_BASE_URL;
  return `${base}${path}`;
}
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
    await sendBatch(messages.slice(i, i + 100));
  }
}

type PushMessage = { to: string } & Record<string, unknown>;

async function removeDeadToken(token: string): Promise<void> {
  await prisma.deviceToken.deleteMany({ where: { token } }).catch(() => {});
}

async function sendBatch(batch: PushMessage[]): Promise<void> {
  let json: any = null;
  try {
    const res = await fetch(pushUrl('/send'), {
      method: 'POST',
      headers: EXPO_HEADERS,
      body: JSON.stringify(batch),
    });
    json = await res.json().catch(() => null);
  } catch (err) {
    console.error('[push] expo send failed', err);
    return;
  }

  // Expo refuses a whole request if its tokens come from different Expo projects,
  // which happens when someone has devices on old and new builds. Send those singly.
  if (Array.isArray(json?.errors)) {
    if (batch.length > 1 && json.errors.some((e: any) => e?.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS')) {
      for (const message of batch) await sendBatch([message]);
      return;
    }
    console.error('[push] expo rejected the request', JSON.stringify(json.errors).slice(0, 500));
    return;
  }
  if (!Array.isArray(json?.data)) return;

  // Expo returns { data: [ { status, id?, message?, details? }, ... ] }, in message order.
  const receiptTokens = new Map<string, string>();
  for (let j = 0; j < json.data.length; j++) {
    const ticket = json.data[j];
    const token = batch[j]?.to;
    if (ticket?.status === 'ok' && ticket.id && token) {
      receiptTokens.set(ticket.id, token);
    } else if (ticket?.status === 'error') {
      if (ticket.details?.error === 'DeviceNotRegistered' && token) await removeDeadToken(token);
      else console.error('[push] not accepted', ticket.details?.error, ticket.message);
    }
  }

  if (receiptTokens.size > 0) {
    setTimeout(() => {
      checkReceipts(receiptTokens).catch((err) => console.error('[push] receipt check failed', err));
    }, RECEIPT_DELAY_MS).unref();
  }
}

/**
 * Being accepted by Expo doesn't mean delivered. Firebase failures, such as wrong
 * credentials, only appear here, so without this they would be invisible.
 */
async function checkReceipts(receiptTokens: Map<string, string>): Promise<void> {
  const res = await fetch(pushUrl('/getReceipts'), {
    method: 'POST',
    headers: EXPO_HEADERS,
    body: JSON.stringify({ ids: [...receiptTokens.keys()] }),
  });
  const json: any = await res.json().catch(() => null);
  for (const [id, receipt] of Object.entries<any>(json?.data ?? {})) {
    if (receipt?.status !== 'error') continue;
    const token = receiptTokens.get(id);
    if (receipt.details?.error === 'DeviceNotRegistered') {
      if (token) await removeDeadToken(token);
    } else {
      console.error('[push] delivery failed', receipt.details?.error, receipt.message);
    }
  }
}

// Quick validator for the /me/push/register route.
export function isValidExpoPushToken(value: unknown): value is string {
  return typeof value === 'string' && EXPO_TOKEN_RE.test(value);
}
