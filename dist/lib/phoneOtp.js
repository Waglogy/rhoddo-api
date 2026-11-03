// Sending and checking phone OTPs. Shared by buyer login and host verification.
import { prisma } from '../db.js';
import { badRequest, conflict, unauthorized, HttpError } from './errors.js';
import { sendOtpViaFast2Sms } from './fast2sms.js';
import { OTP_DEV_BYPASS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS, OTP_TTL_SECONDS, compareOtp, generateOtpCode, hashOtp, normaliseIndianPhone, toE164India, } from './otp.js';
/** Validates a phone number and returns it as +91XXXXXXXXXX, or throws a 400. */
export function parseIndianPhone(raw) {
    const core = normaliseIndianPhone(raw);
    if (!core)
        throw badRequest('Enter a valid 10-digit Indian mobile number');
    return toE164India(core);
}
/** One mobile number, one host account. Phone sign-in in the app depends on this. */
export async function assertPhoneFreeForHost(phone, ownOrganizerId) {
    const other = await prisma.organizer.findFirst({
        where: { phone, ...(ownOrganizerId && { id: { not: ownOrganizerId } }) },
        select: { id: true },
    });
    if (other)
        throw conflict('This mobile number is already used by another host account');
}
export async function sendPhoneOtp(phoneE164) {
    // Cooldown: don't re-send if the most recent request is <45s old.
    // Skipped under the dev bypass so testers aren't rate-limited.
    const last = OTP_DEV_BYPASS
        ? null
        : await prisma.otpRequest.findFirst({
            where: { phone: phoneE164 },
            orderBy: { createdAt: 'desc' },
        });
    if (last) {
        const ageSec = (Date.now() - last.createdAt.getTime()) / 1000;
        if (ageSec < OTP_RESEND_COOLDOWN_SECONDS) {
            throw new HttpError(429, `Please wait ${Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - ageSec)}s before requesting another code`);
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
    }
    catch (e) {
        console.error('[otp:send-failed]', e?.message || e);
        throw new HttpError(502, 'Could not send OTP. Try again shortly.');
    }
}
/** Checks a code and uses it up, or throws the error to show the person. */
export async function verifyPhoneOtp(phoneE164, code) {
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
    if (!otp)
        throw badRequest('No active code — request a new one');
    if (otp.expiresAt.getTime() < Date.now()) {
        throw badRequest('Code expired — request a new one');
    }
    if (otp.attempts >= OTP_MAX_ATTEMPTS) {
        throw new HttpError(429, 'Too many attempts — request a new code');
    }
    const ok = await compareOtp(code, otp.codeHash);
    if (!ok) {
        await prisma.otpRequest.update({
            where: { id: otp.id },
            data: { attempts: { increment: 1 } },
        });
        throw unauthorized('Incorrect code');
    }
    await prisma.otpRequest.update({
        where: { id: otp.id },
        data: { consumed: true },
    });
}
