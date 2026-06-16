import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { OAuth2Client } from 'google-auth-library';
import { prisma } from '../db.js';
import { signToken } from '../lib/jwt.js';
import { badRequest, conflict, unauthorized, HttpError } from '../lib/errors.js';
import { sendOtpViaFast2Sms } from '../lib/fast2sms.js';
import { sendPushToUser } from '../lib/push.js';
import { OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS, OTP_TTL_SECONDS, compareOtp, generateOtpCode, hashOtp, normaliseIndianPhone, toE164India, } from '../lib/otp.js';
export const authRouter = Router();
// Welcome notification for new signups — fire-and-forget
function sendWelcomeNotification(userId, name) {
    sendPushToUser({
        userId,
        kind: 'nudge',
        title: `Welcome to Rhoddo, ${name}!`,
        body: 'Discover festivals, events, and experiences across Sikkim - all in one place. Explore the festival calendar to get started!',
        data: { route: '/(tabs)/home' },
    }).catch(() => { });
}
const registerSchema = z.object({
    email: z.string().email(),
    name: z.string().min(1).max(80),
    password: z.string().min(8).max(100),
    phone: z.string().optional(),
});
const loginSchema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
});
authRouter.post('/register', async (req, res, next) => {
    try {
        const parsed = registerSchema.safeParse(req.body);
        if (!parsed.success) {
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        }
        const { email, name, password, phone } = parsed.data;
        const existing = await prisma.user.findUnique({ where: { email } });
        if (existing)
            throw conflict('An account with this email already exists');
        const passwordHash = await bcrypt.hash(password, 10);
        const user = await prisma.user.create({
            data: { email, name, passwordHash, phone },
        });
        sendWelcomeNotification(user.id, user.name);
        const token = signToken({ sub: user.id, type: 'user', email: user.email ?? undefined });
        res.status(201).json({
            token,
            user: { id: user.id, email: user.email, name: user.name, phone: user.phone },
        });
    }
    catch (err) {
        next(err);
    }
});
authRouter.post('/login', async (req, res, next) => {
    try {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Email and password required');
        const { email, password } = parsed.data;
        const user = await prisma.user.findUnique({ where: { email } });
        if (!user || !user.passwordHash)
            throw unauthorized('Invalid credentials');
        const ok = await bcrypt.compare(password, user.passwordHash);
        if (!ok)
            throw unauthorized('Invalid credentials');
        const token = signToken({ sub: user.id, type: 'user', email: user.email ?? undefined });
        res.json({
            token,
            user: { id: user.id, email: user.email, name: user.name, phone: user.phone },
        });
    }
    catch (err) {
        next(err);
    }
});
authRouter.post('/admin/register', async (req, res, next) => {
    try {
        const schema = z.object({
            email: z.string().email(),
            password: z.string().min(6),
            name: z.string().optional(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Email and password (min 6 chars) required');
        const { email, password, name } = parsed.data;
        const existing = await prisma.admin.findUnique({ where: { email } });
        if (existing)
            throw conflict('Admin with this email already exists');
        const passwordHash = await bcrypt.hash(password, 10);
        const admin = await prisma.admin.create({
            data: { email, passwordHash, name: name ?? 'Admin', role: 'superadmin' },
        });
        const token = signToken({ sub: admin.id, type: 'admin', email: admin.email });
        res.status(201).json({
            token,
            admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
        });
    }
    catch (err) {
        next(err);
    }
});
authRouter.post('/admin/login', async (req, res, next) => {
    try {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Email and password required');
        const { email, password } = parsed.data;
        const admin = await prisma.admin.findUnique({ where: { email } });
        if (!admin)
            throw unauthorized('Invalid credentials');
        const ok = await bcrypt.compare(password, admin.passwordHash);
        if (!ok)
            throw unauthorized('Invalid credentials');
        const token = signToken({ sub: admin.id, type: 'admin', email: admin.email });
        res.json({
            token,
            admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Google Sign-In ----------
//
// Mobile sends the Google ID token (from expo-auth-session). We verify it
// against the approved audiences (web/ios/android client IDs), then upsert
// the user by googleSub. If a row already exists with the same email as a
// password user, we link by attaching googleSub to that row.
const googleAllowedAudiences = [
    process.env.GOOGLE_WEB_CLIENT_ID,
    process.env.GOOGLE_IOS_CLIENT_ID,
    process.env.GOOGLE_ANDROID_CLIENT_ID,
    process.env.GOOGLE_EXPO_CLIENT_ID,
].filter((v) => Boolean(v));
const googleClient = new OAuth2Client();
const googleSchema = z.object({
    idToken: z.string().min(10),
});
authRouter.post('/google', async (req, res, next) => {
    try {
        if (googleAllowedAudiences.length === 0) {
            throw new HttpError(500, 'Google auth not configured on server');
        }
        const parsed = googleSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('idToken required');
        let payload;
        try {
            const ticket = await googleClient.verifyIdToken({
                idToken: parsed.data.idToken,
                audience: googleAllowedAudiences,
            });
            payload = ticket.getPayload();
        }
        catch (e) {
            throw unauthorized('Invalid Google token');
        }
        if (!payload || !payload.sub)
            throw unauthorized('Invalid Google token');
        const googleSub = payload.sub;
        const email = payload.email?.toLowerCase() ?? null;
        const name = payload.name ?? payload.given_name ?? 'Traveller';
        const avatarUrl = payload.picture ?? null;
        const emailVerified = payload.email_verified === true;
        // 1) Try to find by googleSub (returning Google user).
        let user = await prisma.user.findUnique({ where: { googleSub } });
        // 2) Otherwise try to link an existing account by email.
        if (!user && email) {
            const existing = await prisma.user.findUnique({ where: { email } });
            if (existing) {
                user = await prisma.user.update({
                    where: { id: existing.id },
                    data: {
                        googleSub,
                        avatarUrl: existing.avatarUrl ?? avatarUrl,
                        emailVerified: existing.emailVerified || emailVerified,
                    },
                });
            }
        }
        // 3) Create a brand-new row.
        if (!user) {
            user = await prisma.user.create({
                data: {
                    googleSub,
                    email,
                    name,
                    avatarUrl,
                    emailVerified,
                },
            });
            sendWelcomeNotification(user.id, user.name);
        }
        const token = signToken({
            sub: user.id,
            type: 'user',
            email: user.email ?? undefined,
        });
        res.json({
            token,
            user: { id: user.id, email: user.email, name: user.name, phone: user.phone },
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Phone OTP (Fast2SMS DLT) ----------
const otpRequestSchema = z.object({
    phone: z.string().min(8).max(20),
});
const otpVerifySchema = z.object({
    phone: z.string().min(8).max(20),
    code: z.string().regex(/^\d{6}$/, '6-digit code required'),
});
authRouter.post('/otp/request', async (req, res, next) => {
    try {
        const parsed = otpRequestSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Phone required');
        const core = normaliseIndianPhone(parsed.data.phone);
        if (!core)
            throw badRequest('Enter a valid 10-digit Indian mobile number');
        const phoneE164 = toE164India(core);
        // Cooldown: don't re-send if the most recent request is <45s old.
        const last = await prisma.otpRequest.findFirst({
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
            await sendOtpViaFast2Sms({ phone: core, code });
        }
        catch (e) {
            console.error('[otp:send-failed]', e?.message || e);
            throw new HttpError(502, 'Could not send OTP. Try again shortly.');
        }
        res.json({
            ok: true,
            phone: phoneE164,
            expiresInSeconds: OTP_TTL_SECONDS,
        });
    }
    catch (err) {
        next(err);
    }
});
authRouter.post('/otp/verify', async (req, res, next) => {
    try {
        const parsed = otpVerifySchema.safeParse(req.body);
        if (!parsed.success) {
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        }
        const core = normaliseIndianPhone(parsed.data.phone);
        if (!core)
            throw badRequest('Enter a valid 10-digit Indian mobile number');
        const phoneE164 = toE164India(core);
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
        const ok = await compareOtp(parsed.data.code, otp.codeHash);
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
        // Upsert user by canonical phone.
        let isNewUser = false;
        let user = await prisma.user.findUnique({ where: { phone: phoneE164 } });
        if (!user) {
            user = await prisma.user.create({
                data: {
                    phone: phoneE164,
                    name: 'Traveller',
                    phoneVerified: true,
                },
            });
            isNewUser = true;
            sendWelcomeNotification(user.id, user.name);
        }
        else if (!user.phoneVerified) {
            user = await prisma.user.update({
                where: { id: user.id },
                data: { phoneVerified: true },
            });
        }
        const token = signToken({
            sub: user.id,
            type: 'user',
            email: user.email ?? undefined,
        });
        res.json({
            token,
            user: { id: user.id, email: user.email, name: user.name, phone: user.phone },
            isNewUser,
        });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Organizer (host) auth ----------
const organizerRegisterSchema = z.object({
    email: z.string().email(),
    name: z.string().min(1).max(80), // contact person
    businessName: z.string().min(1).max(120),
    password: z.string().min(8).max(100),
    phone: z.string().optional(),
});
authRouter.post('/organizer/register', async (req, res, next) => {
    try {
        const parsed = organizerRegisterSchema.safeParse(req.body);
        if (!parsed.success) {
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
        }
        const { email, name, businessName, password, phone } = parsed.data;
        const existing = await prisma.organizer.findUnique({ where: { email } });
        if (existing)
            throw conflict('An account with this email already exists');
        const passwordHash = await bcrypt.hash(password, 10);
        const organizer = await prisma.organizer.create({
            data: { email, name, businessName, phone, passwordHash },
        });
        const token = signToken({
            sub: organizer.id,
            type: 'organizer',
            email: organizer.email,
        });
        res.status(201).json({
            token,
            organizer: {
                id: organizer.id,
                email: organizer.email,
                name: organizer.name,
                businessName: organizer.businessName,
                phone: organizer.phone,
                status: organizer.status,
                freeTicketsRemaining: organizer.freeTicketsRemaining,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
authRouter.post('/organizer/login', async (req, res, next) => {
    try {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success)
            throw badRequest('Email and password required');
        const { email, password } = parsed.data;
        const organizer = await prisma.organizer.findUnique({ where: { email } });
        if (!organizer)
            throw unauthorized('Invalid credentials');
        const ok = await bcrypt.compare(password, organizer.passwordHash);
        if (!ok)
            throw unauthorized('Invalid credentials');
        if (organizer.status === 'suspended') {
            throw unauthorized('This account has been suspended. Contact Rhoddo support.');
        }
        const token = signToken({
            sub: organizer.id,
            type: 'organizer',
            email: organizer.email,
        });
        res.json({
            token,
            organizer: {
                id: organizer.id,
                email: organizer.email,
                name: organizer.name,
                businessName: organizer.businessName,
                phone: organizer.phone,
                status: organizer.status,
                freeTicketsRemaining: organizer.freeTicketsRemaining,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
