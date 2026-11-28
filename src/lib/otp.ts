import bcrypt from 'bcryptjs';
import crypto from 'crypto';

export const OTP_TTL_SECONDS = Number(process.env.OTP_TTL_SECONDS || 300); // 5 min
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_SECONDS = 45;
/** At most this many codes per phone number or email per hour. */
export const OTP_MAX_CODES_PER_HOUR = 5;

// DEV ONLY — accept ANY 6-digit code on /auth/otp/verify and skip the resend
// cooldown, so the app can be tested before the Fast2SMS DLT sender is live
// (pending TRAI/DLT approval). A real JWT is still issued, so authenticated
// routes work normally.
//
// Hard-gated: enabled only when OTP_DEV_BYPASS=true AND we are NOT in
// production — it can never silently weaken a prod deploy. Remove this (or
// leave OTP_DEV_BYPASS unset) once real SMS OTP delivery is wired up.
export const OTP_DEV_BYPASS =
  process.env.OTP_DEV_BYPASS === 'true' && process.env.NODE_ENV !== 'production';

// Generate a cryptographically random 6-digit OTP.
export function generateOtpCode(): string {
  // 0-999999 via rejection sampling on a 4-byte buffer
  let n: number;
  do {
    n = crypto.randomBytes(4).readUInt32BE(0);
  } while (n >= 4_294_000_000); // reduce modulo bias
  return (n % 1_000_000).toString().padStart(6, '0');
}

export async function hashOtp(code: string): Promise<string> {
  return bcrypt.hash(code, 8);
}

export async function compareOtp(code: string, hash: string): Promise<boolean> {
  return bcrypt.compare(code, hash);
}

// Accept +91xxxxxxxxxx, 91xxxxxxxxxx, 0xxxxxxxxxx, or xxxxxxxxxx.
// Returns the 10-digit core number if valid, else null.
export function normaliseIndianPhone(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  let core = digits;
  if (core.startsWith('91') && core.length === 12) core = core.slice(2);
  else if (core.startsWith('0') && core.length === 11) core = core.slice(1);
  if (core.length !== 10) return null;
  // Indian mobile numbers start with 6-9.
  if (!/^[6-9]\d{9}$/.test(core)) return null;
  return core;
}

// Canonical DB form — always stored with +91 prefix.
export function toE164India(core10: string): string {
  return `+91${core10}`;
}
