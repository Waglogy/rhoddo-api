// Sign-in codes sent by email. Registration pages on the website use these instead of
// SMS: the email is verified, and the buyer's mobile number is kept on the booking
// without being verified.
import { prisma } from '../db.js';
import { badRequest, unauthorized, HttpError } from './errors.js';
import { sendMail } from './mailer.js';
import { OTP_DEV_BYPASS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS, OTP_TTL_SECONDS, compareOtp, generateOtpCode, hashOtp, } from './otp.js';
/** At most this many codes per address per hour, so the form can't be used to flood an inbox. */
const MAX_CODES_PER_HOUR = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Validates an email address and returns it lowercased, or throws a 400. */
export function parseEmail(raw) {
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email) || email.length > 200)
        throw badRequest('Enter a valid email address');
    return email;
}
/** `purpose: 'delete'` words the email for deleting an account instead of signing in. */
export async function sendEmailOtp(email, purpose = 'sign_in') {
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
        if (recent.length >= MAX_CODES_PER_HOUR) {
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
export async function verifyEmailOtp(email, code) {
    if (OTP_DEV_BYPASS) {
        console.log(`[otp:dev-bypass] ✅ accepting any code for ${email}`);
        return;
    }
    const otp = await prisma.emailOtpRequest.findFirst({
        where: { email, consumed: false },
        orderBy: { createdAt: 'desc' },
    });
    if (!otp)
        throw badRequest('No active code. Request a new one.');
    if (otp.expiresAt.getTime() < Date.now())
        throw badRequest('Code expired. Request a new one.');
    if (otp.attempts >= OTP_MAX_ATTEMPTS)
        throw new HttpError(429, 'Too many attempts. Request a new code.');
    if (!(await compareOtp(code, otp.codeHash))) {
        await prisma.emailOtpRequest.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
        throw unauthorized('Incorrect code');
    }
    await prisma.emailOtpRequest.update({ where: { id: otp.id }, data: { consumed: true } });
}
/**
 * The account for a verified email. Same rule as Google sign-in: an existing account
 * is used only if it had verified this email too. An email someone merely typed into
 * a profile moves to the person who just proved they own it.
 */
export async function userForVerifiedEmail(email) {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing?.emailVerified)
        return { user: existing, isNewUser: false };
    if (existing)
        await prisma.user.update({ where: { id: existing.id }, data: { email: null } });
    const user = await prisma.user.create({ data: { email, emailVerified: true, name: 'Traveller' } });
    return { user, isNewUser: true };
}
