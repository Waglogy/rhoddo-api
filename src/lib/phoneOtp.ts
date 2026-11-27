// Sending and checking phone OTPs. Shared by buyer login and host verification.

import { prisma } from '../db.js';
import { badRequest, conflict, unauthorized, HttpError } from './errors.js';
import { sendOtpViaFast2Sms } from './fast2sms.js';
import {
  OTP_DEV_BYPASS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_CODES_PER_HOUR,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
  compareOtp,
  generateOtpCode,
  hashOtp,
  normaliseIndianPhone,
  toE164India,
} from './otp.js';

/** Validates a phone number and returns it as +91XXXXXXXXXX, or throws a 400. */
export function parseIndianPhone(raw: string): string {
  const core = normaliseIndianPhone(raw);
  if (!core) throw badRequest('Enter a valid 10-digit Indian mobile number');
  return toE164India(core);
}

/** One mobile number, one host account. Phone sign-in in the app depends on this. */
export async function assertPhoneFreeForHost(phone: string, ownOrganizerId?: string): Promise<void> {
  const other = await prisma.organizer.findFirst({
    where: { phone, ...(ownOrganizerId && { id: { not: ownOrganizerId } }) },
    select: { id: true },
  });
  if (other) throw conflict('This mobile number is already used by another host account');
}

export async function sendPhoneOtp(phoneE164: string): Promise<void> {
  // Limits per number: one code every 45s, and at most 5 an hour. Each SMS costs money and
  // lands on someone's phone. Skipped under the dev bypass so testers aren't rate-limited.
  if (!OTP_DEV_BYPASS) {
    const recent = await prisma.otpRequest.findMany({
      where: { phone: phoneE164, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const ageSec = recent[0] ? (Date.now() - recent[0].createdAt.getTime()) / 1000 : Infinity;
    if (ageSec < OTP_RESEND_COOLDOWN_SECONDS) {
      throw new HttpError(
        429,
        `Please wait ${Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - ageSec)}s before requesting another code`
      );
    }
    if (recent.length >= OTP_MAX_CODES_PER_HOUR) {
      throw new HttpError(429, 'Too many codes sent to this number. Try again in an hour.');
    }
  }

  const code = generateOtpCode();
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[otp:dev] 📱 ${phoneE164} → code: ${code}`);
  }
  const codeHash = await hashOtp(code);
  const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000);

  await prisma.otpRequest.create({
    data: { phone: phoneE164, codeHash, expiresAt },
  });

  try {
    // Fast2SMS DLT expects the 10-digit number (no country code).
    await sendOtpViaFast2Sms({ phone: phoneE164.slice(3), code });
  } catch (e: any) {
    console.error('[otp:send-failed]', e?.message || e);
    throw new HttpError(502, 'Could not send OTP. Try again shortly.');
  }
}

/** Checks a code and uses it up, or throws the error to show the person. */
export async function verifyPhoneOtp(phoneE164: string, code: string): Promise<void> {
  // DEV ONLY: when OTP_DEV_BYPASS is on we skip the stored-code check
  // entirely and accept any well-formed 6-digit code.
  if (OTP_DEV_BYPASS) {
    console.log(`[otp:dev-bypass] ✅ accepting any code for ${phoneE164}`);
    return;
  }

  const otp = await prisma.otpRequest.findFirst({
    where: { phone: phoneE164, consumed: false },
    orderBy: { createdAt: 'desc' },
  });

  if (!otp) throw badRequest('No active code — request a new one');
  if (otp.expiresAt.getTime() < Date.now()) {
    throw badRequest('Code expired — request a new one');
  }

  // Count this attempt BEFORE checking the code, in one database step that only succeeds
  // while attempts are under the limit. Reading the count and adding to it afterwards let
  // hundreds of guesses sent at the same moment all pass the check.
  const counted = await prisma.otpRequest.updateMany({
    where: { id: otp.id, consumed: false, attempts: { lt: OTP_MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count === 0) {
    throw new HttpError(429, 'Too many attempts — request a new code');
  }

  if (!(await compareOtp(code, otp.codeHash))) throw unauthorized('Incorrect code');

  // Use it up. Only one request can do this, so a code signs in once.
  const used = await prisma.otpRequest.updateMany({
    where: { id: otp.id, consumed: false },
    data: { consumed: true },
  });
  if (used.count === 0) throw badRequest('This code was already used — request a new one');
}
