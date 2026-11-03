// A small client for Razorpay's REST API. Every call uses the host's own keys, so
// buyers' money goes straight to the host's Razorpay account.

import { createHmac, timingSafeEqual } from 'crypto';
import { HttpError } from './errors.js';

export type RazorpayKeys = { keyId: string; keySecret: string };

export type RazorpayPayment = {
  id: string;
  status: string; // created | authorized | captured | refunded | failed
  order_id: string | null;
  amount: number;
  currency: string;
};

/** Thrown when Razorpay rejects the keys themselves. */
export class RazorpayKeysRejected extends Error {}

function baseUrl(): string {
  // Only tests may point somewhere else, so keys can never be sent to the wrong
  // place by a stray setting in production.
  if (process.env.NODE_ENV !== 'production' && process.env.RAZORPAY_API_URL) {
    return process.env.RAZORPAY_API_URL;
  }
  return 'https://api.razorpay.com';
}

async function request<T>(keys: RazorpayKeys, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, "Couldn't reach Razorpay. Try again.");
  }

  const text = await res.text();
  if (res.status === 401) throw new RazorpayKeysRejected('Razorpay rejected the API keys');
  if (!res.ok) {
    console.error(`[razorpay] ${method} ${path.split('/').slice(0, 3).join('/')} returned ${res.status}`);
    throw new HttpError(502, 'Razorpay could not complete this request. Try again.');
  }
  return JSON.parse(text) as T;
}

/** Throws RazorpayKeysRejected if the keys don't work. */
export async function checkKeys(keys: RazorpayKeys): Promise<void> {
  await request(keys, 'GET', '/v1/orders?count=1');
}

export async function createOrder(
  keys: RazorpayKeys,
  order: { amountPaise: number; receipt: string; bookingId: string },
): Promise<{ id: string }> {
  return request(keys, 'POST', '/v1/orders', {
    amount: order.amountPaise,
    currency: 'INR',
    receipt: order.receipt,
    notes: { bookingId: order.bookingId },
  });
}

export function fetchPayment(keys: RazorpayKeys, paymentId: string) {
  return request<RazorpayPayment>(keys, 'GET', `/v1/payments/${encodeURIComponent(paymentId)}`);
}

export async function fetchOrderPayments(keys: RazorpayKeys, orderId: string) {
  const res = await request<{ items: RazorpayPayment[] }>(
    keys,
    'GET',
    `/v1/orders/${encodeURIComponent(orderId)}/payments`,
  );
  return res.items;
}

export function capturePayment(keys: RazorpayKeys, paymentId: string, amountPaise: number) {
  return request<RazorpayPayment>(keys, 'POST', `/v1/payments/${encodeURIComponent(paymentId)}/capture`, {
    amount: amountPaise,
    currency: 'INR',
  });
}

export function refundPayment(keys: RazorpayKeys, paymentId: string) {
  return request(keys, 'POST', `/v1/payments/${encodeURIComponent(paymentId)}/refund`, {});
}

/** orderId must be the one we stored, not the one the app sent back. */
export function isValidCheckoutSignature(args: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string;
}): boolean {
  const expected = createHmac('sha256', args.keySecret)
    .update(`${args.orderId}|${args.paymentId}`)
    .digest();
  const received = Buffer.from(args.signature, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}
