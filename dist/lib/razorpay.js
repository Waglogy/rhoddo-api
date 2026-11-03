// A small client for Razorpay's REST API. Every call uses the host's own keys, so
// buyers' money goes straight to the host's Razorpay account.
import { createHmac, timingSafeEqual } from 'crypto';
import { HttpError } from './errors.js';
/** Thrown when Razorpay rejects the keys themselves. */
export class RazorpayKeysRejected extends Error {
}
function baseUrl() {
    // Only tests may point somewhere else, so keys can never be sent to the wrong
    // place by a stray setting in production.
    if (process.env.NODE_ENV !== 'production' && process.env.RAZORPAY_API_URL) {
        return process.env.RAZORPAY_API_URL;
    }
    return 'https://api.razorpay.com';
}
async function request(keys, method, path, body) {
    let res;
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
    }
    catch {
        throw new HttpError(502, "Couldn't reach Razorpay. Try again.");
    }
    const text = await res.text();
    if (res.status === 401)
        throw new RazorpayKeysRejected('Razorpay rejected the API keys');
    if (!res.ok) {
        console.error(`[razorpay] ${method} ${path.split('/').slice(0, 3).join('/')} returned ${res.status}`);
        throw new HttpError(502, 'Razorpay could not complete this request. Try again.');
    }
    return JSON.parse(text);
}
/** Throws RazorpayKeysRejected if the keys don't work. */
export async function checkKeys(keys) {
    await request(keys, 'GET', '/v1/orders?count=1');
}
export async function createOrder(keys, order) {
    return request(keys, 'POST', '/v1/orders', {
        amount: order.amountPaise,
        currency: 'INR',
        receipt: order.receipt,
        notes: { bookingId: order.bookingId },
    });
}
export function fetchPayment(keys, paymentId) {
    return request(keys, 'GET', `/v1/payments/${encodeURIComponent(paymentId)}`);
}
export async function fetchOrderPayments(keys, orderId) {
    const res = await request(keys, 'GET', `/v1/orders/${encodeURIComponent(orderId)}/payments`);
    return res.items;
}
export function capturePayment(keys, paymentId, amountPaise) {
    return request(keys, 'POST', `/v1/payments/${encodeURIComponent(paymentId)}/capture`, {
        amount: amountPaise,
        currency: 'INR',
    });
}
export function refundPayment(keys, paymentId) {
    return request(keys, 'POST', `/v1/payments/${encodeURIComponent(paymentId)}/refund`, {});
}
/** orderId must be the one we stored, not the one the app sent back. */
export function isValidCheckoutSignature(args) {
    const expected = createHmac('sha256', args.keySecret)
        .update(`${args.orderId}|${args.paymentId}`)
        .digest();
    const received = Buffer.from(args.signature, 'hex');
    return received.length === expected.length && timingSafeEqual(received, expected);
}
