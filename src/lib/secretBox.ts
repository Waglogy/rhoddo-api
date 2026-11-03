// Encrypts secrets we must be able to read back, like a host's Razorpay key secret.
// PAYMENT_KEYS_SECRET must stay the same: if it changes, hosts have to re-enter their keys.

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { HttpError } from './errors.js';

function encryptionKey(): Buffer {
  const key = Buffer.from(process.env.PAYMENT_KEYS_SECRET ?? '', 'base64');
  if (key.length !== 32) {
    console.error('[payments] PAYMENT_KEYS_SECRET must be 32 bytes, base64 encoded');
    throw new HttpError(503, 'Payments are not available right now');
  }
  return key;
}

/** Returns iv.tag.ciphertext, base64 encoded. */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64')).join('.');
}

export function decryptSecret(stored: string): string {
  const [iv, tag, data] = stored.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
