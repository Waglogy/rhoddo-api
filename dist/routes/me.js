import { Router } from 'express';
import { recordTermsAcceptance, userHasAcceptedTerms } from '../lib/legal.js';
import { prisma } from '../db.js';
import { requireUser } from '../middleware/auth.js';
import multer from 'multer';
import { isAllowedFileType, savePrivateFormImage } from '../lib/storage.js';
import { deleteUserAccount } from '../lib/accountDeletion.js';
import { badRequest, conflict } from '../lib/errors.js';
import { parseEmail, sendEmailOtp, verifyEmailOtp } from '../lib/emailOtp.js';
import { OTP_TTL_SECONDS } from '../lib/otp.js';
import { isValidExpoPushToken, sendPushToUser } from '../lib/push.js';
import { parsePrefs, sanitize } from '../lib/notifPrefs.js';
export const meRouter = Router();
// Public router for account deletion — no auth required.
// Play Store mandates a web-accessible deletion flow.
export const mePublicRouter = Router();
// Step 1: someone asks to delete the account with this email. We send a 6-digit code to
// that email, so only its owner can delete it. Always answers the same, so this can't be
// used to find out who has an account.
mePublicRouter.post('/request-deletion', async (req, res, next) => {
    try {
        const email = parseEmail(req.body?.email);
        const user = await prisma.user.findUnique({ where: { email }, select: { id: true, deletedAt: true } });
        if (user && !user.deletedAt)
            await sendEmailOtp(email, 'delete');
        res.json({ ok: true, email });
    }
    catch (err) {
        next(err);
    }
});
// Step 2: the code from that email confirms it. See lib/accountDeletion.ts for what is kept.
mePublicRouter.post('/confirm-deletion', async (req, res, next) => {
    try {
        const email = parseEmail(req.body?.email);
        const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
        if (!/^\d{6}$/.test(code))
            throw badRequest('Enter the 6-digit code from the email');
        await verifyEmailOtp(email, code);
        const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
        if (user)
            await deleteUserAccount(user.id);
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// All /me routes require a valid end-user token (not organizer / admin).
meRouter.use(requireUser);
// ---------- Verifying an email on this account ----------
// The app asks people who signed in with a phone number (or haven't verified an email)
// to verify one before registering, so their passes and confirmation reach a real inbox.
// Unlike website sign-in, this keeps the person on their current account.
/** Refuses an email that another account has already verified (that person owns it). */
async function assertEmailFreeFor(userId, email) {
    const other = await prisma.user.findUnique({ where: { email }, select: { id: true, emailVerified: true } });
    if (other && other.id !== userId && other.emailVerified) {
        throw conflict('This email is already used by another Rhoddo account. Use a different email.');
    }
}
meRouter.post('/email/request', async (req, res, next) => {
    try {
        const email = parseEmail(req.body?.email);
        await assertEmailFreeFor(req.auth.sub, email);
        await sendEmailOtp(email);
        res.json({ ok: true, email, expiresInSeconds: OTP_TTL_SECONDS });
    }
    catch (err) {
        next(err);
    }
});
meRouter.post('/email/verify', async (req, res, next) => {
    try {
        const userId = req.auth.sub;
        const email = parseEmail(req.body?.email);
        const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
        if (!/^\d{6}$/.test(code))
            throw badRequest('Enter the 6-digit code');
        await assertEmailFreeFor(userId, email);
        await verifyEmailOtp(email, code);
        const user = await prisma.$transaction(async (tx) => {
            // An email someone else only typed in (never verified) moves to the person who proved it.
            await tx.user.updateMany({ where: { email, id: { not: userId } }, data: { email: null } });
            return tx.user.update({
                where: { id: userId },
                data: { email, emailVerified: true },
                select: { id: true, email: true, emailVerified: true, name: true, phone: true },
            });
        });
        res.json({ user });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Registration-form images ----------
// POST /me/form-uploads (multipart, field "file"): saves a photo (or a PDF, for a File question) in a
// registration form, privately. Returns { key }, which goes into the form answers.
// Only the event's host and admins can open it later, through links that expire.
const formUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!isAllowedFileType(file.mimetype))
            return cb(new Error('Upload a JPG, PNG, WebP or HEIC image, or a PDF'));
        cb(null, true);
    },
});
/** Uploads per person per hour, so nobody can fill the bucket. Resets when the API restarts. */
const FORM_UPLOADS_PER_HOUR = 40;
const recentFormUploads = new Map();
meRouter.post('/form-uploads', (req, res, next) => {
    const userId = req.auth.sub;
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = (recentFormUploads.get(userId) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= FORM_UPLOADS_PER_HOUR) {
        res.status(429).json({ error: 'Too many uploads. Try again in a while.' });
        return;
    }
    formUpload.single('file')(req, res, async (err) => {
        try {
            if (err)
                throw err;
            if (!req.file)
                throw badRequest('No file received');
            const key = await savePrivateFormImage(userId, req.file, true);
            recentFormUploads.set(userId, [...recent, Date.now()]);
            res.status(201).json({ key });
        }
        catch (e) {
            next(e);
        }
    });
});
// ---------- Profile ----------
//
// GET /me  → current user (name, email, phone, avatar) — used on app boot
//            or when the profile screen wants a fresh copy instead of the
//            cached StoredUser.
// PATCH /me → edit profile. For now we accept `name` and `avatarUrl`. Email
//            and phone stay read-only: email is set at registration, phone
//            needs an OTP round-trip so we keep it a dedicated flow.
meRouter.get('/', async (req, res, next) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.auth.sub },
            select: {
                id: true,
                email: true,
                name: true,
                gender: true,
                avatar: true,
                phone: true,
                avatarUrl: true,
                emailVerified: true,
                phoneVerified: true,
                termsVersion: true,
                createdAt: true,
            },
        });
        if (!user)
            throw badRequest('User not found');
        res.json({ user: withTermsFlag(user) });
    }
    catch (err) {
        next(err);
    }
});
meRouter.patch('/', async (req, res, next) => {
    try {
        const body = req.body ?? {};
        const VALID_AVATARS = ['boy1', 'boy2', 'boy3', 'girl1', 'girl2', 'girl3'];
        const data = {};
        if (body.name !== undefined) {
            if (typeof body.name !== 'string')
                throw badRequest('name must be a string');
            const trimmed = body.name.trim();
            if (trimmed.length < 1)
                throw badRequest('name cannot be empty');
            if (trimmed.length > 80)
                throw badRequest('name is too long');
            data.name = trimmed;
        }
        if (body.gender !== undefined) {
            if (typeof body.gender !== 'string')
                throw badRequest('gender must be a string');
            const g = body.gender.toLowerCase();
            if (g !== 'male' && g !== 'female')
                throw badRequest('gender must be "male" or "female"');
            data.gender = g;
        }
        if (body.avatar !== undefined) {
            if (body.avatar === null || body.avatar === '') {
                data.avatar = null;
            }
            else if (typeof body.avatar !== 'string' || !VALID_AVATARS.includes(body.avatar)) {
                throw badRequest(`avatar must be one of: ${VALID_AVATARS.join(', ')}`);
            }
            else {
                data.avatar = body.avatar;
            }
        }
        if (body.email !== undefined) {
            if (typeof body.email !== 'string')
                throw badRequest('email must be a string');
            const trimmed = body.email.trim().toLowerCase();
            if (trimmed.length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
                throw badRequest('Invalid email format');
            }
            if (trimmed.length > 0) {
                const existing = await prisma.user.findUnique({ where: { email: trimmed } });
                if (existing && existing.id !== req.auth.sub) {
                    throw badRequest('This email is already in use');
                }
                data.email = trimmed;
                // A typed-in new address isn't verified until a code proves it (POST /me/email/verify).
                if (existing?.id !== req.auth.sub)
                    data.emailVerified = false;
            }
        }
        if (body.avatarUrl !== undefined) {
            if (body.avatarUrl === null || body.avatarUrl === '') {
                data.avatarUrl = null;
            }
            else if (typeof body.avatarUrl !== 'string') {
                throw badRequest('avatarUrl must be a string or null');
            }
            else {
                // Loose sanity check; we don't host uploads yet, but we still want to
                // reject anything that isn't an https URL so nothing gross ends up in
                // the DB later.
                if (!/^https?:\/\//i.test(body.avatarUrl)) {
                    throw badRequest('avatarUrl must be an http(s) URL');
                }
                data.avatarUrl = body.avatarUrl;
            }
        }
        if (Object.keys(data).length === 0) {
            throw badRequest('Nothing to update');
        }
        // Check if this is a first-time profile setup (name changing from default).
        const prev = data.name
            ? await prisma.user.findUnique({ where: { id: req.auth.sub }, select: { name: true } })
            : null;
        const user = await prisma.user.update({
            where: { id: req.auth.sub },
            data,
            select: {
                id: true,
                email: true,
                name: true,
                gender: true,
                avatar: true,
                phone: true,
                avatarUrl: true,
                emailVerified: true,
                phoneVerified: true,
                termsVersion: true,
            },
        });
        // Send welcome notification once the user has set their real name.
        if (prev && prev.name === 'Traveller' && user.name !== 'Traveller') {
            sendPushToUser({
                userId: user.id,
                kind: 'nudge',
                title: `Welcome to Rhoddo, ${user.name}!`,
                body: 'Discover festivals, events, and experiences across Sikkim - all in one place. Explore the festival calendar to get started!',
                data: { route: '/(tabs)/home' },
            }).catch(() => { });
        }
        res.json({ user: withTermsFlag(user) });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Notification preferences ----------
//
// GET returns the parsed prefs merged over DEFAULT_PREFS so a fresh user
// sees a sensible starter set instead of an empty object. PATCH accepts
// any subset of fields and persists the merged result.
/** The user as the app sees it: whether they've accepted the current Terms, not which version. */
function withTermsFlag(user) {
    const { termsVersion, ...rest } = user;
    return { ...rest, termsAccepted: userHasAcceptedTerms({ termsVersion }) };
}
// POST /me/accept-terms: the buyer accepted the current Terms of Use and Privacy Policy.
meRouter.post('/accept-terms', async (req, res, next) => {
    try {
        const { version, acceptedAt } = await recordTermsAcceptance('user', req.auth.sub, req);
        res.json({ ok: true, version, acceptedAt: acceptedAt.toISOString() });
    }
    catch (err) {
        next(err);
    }
});
meRouter.get('/notif-prefs', async (req, res, next) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.auth.sub },
            select: { notifPrefs: true },
        });
        res.json({ prefs: parsePrefs(user?.notifPrefs) });
    }
    catch (err) {
        next(err);
    }
});
meRouter.patch('/notif-prefs', async (req, res, next) => {
    try {
        const patch = sanitize(req.body ?? {});
        const user = await prisma.user.findUnique({
            where: { id: req.auth.sub },
            select: { notifPrefs: true },
        });
        const current = parsePrefs(user?.notifPrefs);
        const merged = { ...current, ...patch };
        // Quiet hours must come as a pair — we rely on both being present in
        // inQuietHours() and don't want a half-configured window sneaking in.
        if ((patch.quietStart && !merged.quietEnd) ||
            (patch.quietEnd && !merged.quietStart)) {
            throw badRequest('quietStart and quietEnd must both be set');
        }
        await prisma.user.update({
            where: { id: req.auth.sub },
            data: { notifPrefs: JSON.stringify(merged) },
        });
        res.json({ prefs: merged });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Push token registration ----------
//
// The mobile app calls this on first launch after login (and again whenever
// the OS hands it a new token — Android can rotate). We upsert by token so a
// user reinstalling on the same device keeps ownership.
meRouter.post('/push/register', async (req, res, next) => {
    try {
        const { token, platform } = req.body ?? {};
        if (!isValidExpoPushToken(token)) {
            throw badRequest('Invalid Expo push token');
        }
        if (platform !== 'ios' && platform !== 'android') {
            throw badRequest('platform must be "ios" or "android"');
        }
        const userId = req.auth.sub;
        await prisma.deviceToken.upsert({
            where: { token },
            create: { token, platform, userId },
            update: { userId, platform, lastSeen: new Date() },
        });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
meRouter.post('/push/unregister', async (req, res, next) => {
    try {
        const { token } = req.body ?? {};
        if (typeof token !== 'string' || token.length === 0) {
            throw badRequest('token required');
        }
        // Only delete if it belongs to the requesting user — prevents a malicious
        // user from silencing someone else's device by POSTing their token.
        await prisma.deviceToken.deleteMany({
            where: { token, userId: req.auth.sub },
        });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- In-app notification inbox ----------
//
// Returns the latest 50 notifications for this user — used by the mobile
// inbox screen. Also exposes an unread count for the bell badge.
meRouter.get('/notifications', async (req, res, next) => {
    try {
        const userId = req.auth.sub;
        const [rows, unread] = await Promise.all([
            prisma.notificationLog.findMany({
                where: { userId },
                orderBy: { sentAt: 'desc' },
                take: 50,
            }),
            prisma.notificationLog.count({
                where: { userId, readAt: null },
            }),
        ]);
        res.json({
            unread,
            notifications: rows.map((n) => ({
                id: n.id,
                kind: n.kind,
                title: n.title,
                body: n.body,
                data: safeParse(n.data),
                eventId: n.eventId,
                sentAt: n.sentAt,
                readAt: n.readAt,
                openedAt: n.openedAt,
            })),
        });
    }
    catch (err) {
        next(err);
    }
});
// Mark all as read — called when the inbox screen opens.
meRouter.post('/notifications/read-all', async (req, res, next) => {
    try {
        await prisma.notificationLog.updateMany({
            where: { userId: req.auth.sub, readAt: null },
            data: { readAt: new Date() },
        });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// Mark one as opened — called when the user taps a notification (either in
// the inbox or via the OS tray deep link).
meRouter.post('/notifications/:id/opened', async (req, res, next) => {
    try {
        await prisma.notificationLog.updateMany({
            where: { id: String(req.params.id), userId: req.auth.sub },
            data: { openedAt: new Date(), readAt: new Date() },
        });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// Delete a notification — blocked for booking_confirmed/check_in kinds
// whose linked event hasn't passed yet.
meRouter.delete('/notifications/:id', async (req, res, next) => {
    try {
        const userId = req.auth.sub;
        const notif = await prisma.notificationLog.findFirst({
            where: { id: String(req.params.id), userId },
        });
        if (!notif) {
            res.status(404).json({ error: 'Notification not found' });
            return;
        }
        // Protect booking notifications until the event has passed
        if ((notif.kind === 'booking_confirmed' || notif.kind === 'check_in') &&
            notif.eventId) {
            const event = await prisma.event.findUnique({
                where: { id: notif.eventId },
                select: { date: true, endDate: true },
            });
            if (event) {
                const expiry = event.endDate ?? event.date;
                if (expiry > new Date()) {
                    res.status(403).json({
                        error: 'Cannot delete booking notifications for upcoming events',
                    });
                    return;
                }
            }
        }
        await prisma.notificationLog.delete({ where: { id: notif.id } });
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
// ---------- Account deletion (public — no auth) ----------
//
// Play Store requires a web-accessible way to request account deletion.
// This endpoint is intentionally mounted BEFORE the requireUser middleware
// below, so it lives on a separate mini-router attached in index.ts.
// See meDeleteRouter below.
// ---------- Account deletion (authenticated) ----------
//
// The mobile app calls DELETE /me with a valid user token. Cascade-deletes
// all related data (bookings, tickets, saved events, device tokens, notifs).
meRouter.delete('/', async (req, res, next) => {
    try {
        await deleteUserAccount(req.auth.sub);
        res.json({ ok: true });
    }
    catch (err) {
        next(err);
    }
});
function safeParse(raw) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return {};
    }
}
