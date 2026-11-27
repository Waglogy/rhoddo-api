// Sign-in codes sent by email. Registration pages on the website use these instead of
// SMS: the email is verified, and the buyer's mobile number is kept on the booking
// without being verified.

import { prisma } from '../db.js';
import { badRequest, unauthorized, HttpError } from './errors.js';
import { sendMail } from './mailer.js';
import {
  OTP_DEV_BYPASS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_CODES_PER_HOUR,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
  compareOtp,
  generateOtpCode,
  hashOtp,
} from './otp.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates an email address and returns it lowercased, or throws a 400. */
export function parseEmail(raw: unknown): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email) || email.length > 200) throw badRequest('Enter a valid email address');
  return email;
}

/** `purpose: 'delete'` words the email for deleting an account instead of signing in. */
export async function sendEmailOtp(email: string, purpose: 'sign_in' | 'delete' = 'sign_in'): Promise<void> {
  if (!OTP_DEV_BYPASS) {
    const recent = await prisma.emailOtpRequest.findMany({
      where: { email, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const ageSec = recent[0] ? (Date.now() - recent[0].createdAt.getTime()) / 1000 : Infinity;
    if (ageSec < OTP_RESEND_COOLDOWN_SECONDS) {
      throw new HttpError(429, `Please wait ${Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - ageSec)}s before requesting another code`);
    }
    // So the form can't be used to flood an inbox.
    if (recent.length >= OTP_MAX_CODES_PER_HOUR) {
      throw new HttpError(429, 'Too many codes sent to this email. Try again in an hour.');
    }
  }

  const code = generateOtpCode();
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[otp:dev] ✉️  ${email} → code: ${code}`);
  }
  await prisma.emailOtpRequest.create({
    data: { email, codeHash: await hashOtp(code), expiresAt: new Date(Date.now() + OTP_TTL_SECONDS * 1000) },
  });

  const minutes = Math.round(OTP_TTL_SECONDS / 60);
  const sent = await sendMail({
    to: email,
    subject: purpose === 'delete' ? `${code} is your code to delete your Rhoddo account` : `${code} is your Rhoddo code`,
    text: `Your Rhoddo code is ${code}\n\n${purpose === 'delete' ? 'Enter it on rhoddo.com/me to confirm deleting your account. This cannot be undone.' : 'Enter it on the registration page to continue.'} It expires in ${minutes} minutes.\n\nIf you didn't ask for this, you can ignore this email${purpose === 'delete' ? ' and nothing will be deleted' : ''}.\n\nRhoddo`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#16201C">
  <p style="margin:0 0 16px;font-size:15px">Your Rhoddo code is</p>
  <p style="margin:0 0 16px;font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p>
  <p style="margin:0 0 16px;font-size:14px;color:#5C6862">${purpose === 'delete' ? 'Enter it on rhoddo.com/me to confirm deleting your account. This cannot be undone.' : 'Enter it on the registration page to continue.'} It expires in ${minutes} minutes.</p>
  <p style="margin:0;font-size:12px;color:#5C6862">If you didn't ask for this, you can ignore this email.</p>
</div>`,
  });
  // Without SMTP in local testing the code is printed above instead. In production a
  // missing setup must fail loudly, or buyers would wait for a code that never comes.
  if (!sent && (process.env.SMTP_HOST || process.env.NODE_ENV === 'production')) {
    throw new HttpError(502, 'Could not send the code. Try again shortly.');
  }
}

/** Checks a code and uses it up, or throws the error to show the person. */
export async function verifyEmailOtp(email: string, code: string): Promise<void> {
  if (OTP_DEV_BYPASS) {
    console.log(`[otp:dev-bypass] ✅ accepting any code for ${email}`);
    return;
  }
  const otp = await prisma.emailOtpRequest.findFirst({
    where: { email, consumed: false },
    orderBy: { createdAt: 'desc' },
  });
  if (!otp) throw badRequest('No active code. Request a new one.');
  if (otp.expiresAt.getTime() < Date.now()) throw badRequest('Code expired. Request a new one.');

  // Count the attempt first, atomically (see verifyPhoneOtp for why).
  const counted = await prisma.emailOtpRequest.updateMany({
    where: { id: otp.id, consumed: false, attempts: { lt: OTP_MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count === 0) throw new HttpError(429, 'Too many attempts. Request a new code.');

  if (!(await compareOtp(code, otp.codeHash))) throw unauthorized('Incorrect code');

  const used = await prisma.emailOtpRequest.updateMany({ where: { id: otp.id, consumed: false }, data: { consumed: true } });
  if (used.count === 0) throw badRequest('This code was already used. Request a new one.');
}

// ---------- An account holding an email it never proved ----------
//
// Someone just proved they own an email, and an older account has that email unverified.
// It is either their own (password sign-up never verified the email) or an impostor's
// (someone typed in their email). We can't tell which, so:
//  - If the password is the account's only way in (no proven phone, no Google), hand it
//    over: the owner gets their bookings back, and with the password deleted and every
//    old session signed out, an impostor has no way left in.
//  - Otherwise someone else proved something on it, so it stays theirs: the email moves
//    off it and the owner gets a separate account.

type UnverifiedHolder = { phoneVerified: boolean; googleSub: string | null };

/** True when the account can be handed over safely (its only way in is a password). */
export const canHandOver = (u: UnverifiedHolder) => !u.phoneVerified && !u.googleSub;

/**
 * Fields that hand an account to the person who proved its email: verified, no password,
 * no unproved phone, and every existing session signed out. Tokens carry whole seconds,
 * so the cut-off is rounded down to keep the new owner's token (issued next) working.
 */
export const handOverData = () => ({
  emailVerified: true,
  passwordHash: null,
  phone: null,
  tokensValidFrom: new Date(Math.floor(Date.now() / 1000) * 1000),
});

/**
 * The account for a verified email. Same rule as Google sign-in: an account that had
 * verified this email is used as it is; one that hadn't is handed over or loses the
 * email, as explained above.
 */
export async function userForVerifiedEmail(email: string) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing?.emailVerified) return { user: existing, isNewUser: false };
  if (existing && canHandOver(existing)) {
    const user = await prisma.user.update({ where: { id: existing.id }, data: handOverData() });
    return { user, isNewUser: false };
  }
  if (existing) await prisma.user.update({ where: { id: existing.id }, data: { email: null } });
  const user = await prisma.user.create({ data: { email, emailVerified: true, name: 'Traveller' } });
  return { user, isNewUser: true };
}
