import { Router } from 'express';
import { HOST_TERMS_VERSION, hostHasAcceptedTerms, recordTermsAcceptance, userHasAcceptedTerms } from '../lib/legal.js';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { OAuth2Client } from 'google-auth-library';
import { prisma } from '../db.js';
import { signToken } from '../lib/jwt.js';
import { badRequest, conflict, unauthorized, HttpError } from '../lib/errors.js';
import { sendPushToUser } from '../lib/push.js';
import { OTP_TTL_SECONDS } from '../lib/otp.js';
import { parseIndianPhone, sendPhoneOtp, verifyPhoneOtp, assertPhoneFreeForHost } from '../lib/phoneOtp.js';
import { assertNotLockedOut, clearLoginFailures, recordLoginFailure } from '../lib/loginThrottle.js';
import { canHandOver, handOverData, parseEmail, sendEmailOtp, userForVerifiedEmail, verifyEmailOtp } from '../lib/emailOtp.js';
import { rateLimit } from '../lib/rateLimit.js';

// Per-IP limits (lib/rateLimit.ts), on top of the per-email / per-number limits.
// Sending a code costs money (SMS) or floods an inbox, so those are the tightest.
const HOUR = 60 * 60 * 1000;
const limitCodeSends = rateLimit('auth-send-code', 20, HOUR);
const limitCodeChecks = rateLimit('auth-check-code', 60, HOUR);
const limitLogins = rateLimit('auth-login', 50, 15 * 60 * 1000);
const limitSignups = rateLimit('auth-signup', 20, HOUR);

// Password logins (buyers, hosts, admins): 5 wrong passwords for the same email lock that
// email for 15 minutes (lib/loginThrottle.ts). Unknown emails are checked against a dummy hash
// and counted the same way, so neither the timing nor the lock-out reveals who has an account.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('not-a-real-password', 10);
async function passwordMatches(password: string, hash: string | null | undefined): Promise<boolean> {
  const ok = await bcrypt.compare(password, hash || DUMMY_PASSWORD_HASH);
  return ok && !!hash;
}

// Emails are stored lowercased. Older accounts made through password sign-up may still have
// capitals, so fall back to a case-insensitive match to keep them able to sign in.
const emailMatch = (email: string) => ({ equals: email, mode: 'insensitive' as const });
const findUserByEmail = async (email: string) =>
  (await prisma.user.findUnique({ where: { email } })) ?? prisma.user.findFirst({ where: { email: emailMatch(email) } });
const findAdminByEmail = async (email: string) =>
  (await prisma.admin.findUnique({ where: { email } })) ?? prisma.admin.findFirst({ where: { email: emailMatch(email) } });
const findOrganizerByEmail = async (email: string) =>
  (await prisma.organizer.findUnique({ where: { email } })) ??
  prisma.organizer.findFirst({ where: { email: emailMatch(email) } });

/** Trimmed, lowercased email, so Bob@x.com and bob@x.com are one account. */
const emailField = () => z.string().trim().toLowerCase().email();

export const authRouter = Router();

// Welcome notification for new signups — fire-and-forget
function sendWelcomeNotification(userId: string, name: string) {
  sendPushToUser({
    userId,
    kind: 'nudge',
    title: `Welcome to Rhoddo, ${name}!`,
    body: 'Discover festivals, events, and experiences across Sikkim - all in one place. Explore the festival calendar to get started!',
    data: { route: '/(tabs)/home' },
  }).catch(() => {});
}

// No phone here: a number is only ever attached to an account by proving it with an SMS code
// (/otp/verify). Accepting a typed-in number would let someone claim another person's.
const registerSchema = z.object({
  email: emailField(),
  name: z.string().min(1).max(80),
  password: z.string().min(8).max(100),
});

const loginSchema = z.object({
  email: emailField(),
  password: z.string().min(1),
});

authRouter.post('/register', limitSignups, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    }
    const { email, name, password } = parsed.data;

    const existing = await findUserByEmail(email);
    if (existing) throw conflict('An account with this email already exists');

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: { email, name, passwordHash },
    });

    sendWelcomeNotification(user.id, user.name);

    const token = signToken({ sub: user.id, type: 'user', email: user.email ?? undefined });
    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, name: user.name, gender: user.gender, avatar: user.avatar, phone: user.phone, termsAccepted: userHasAcceptedTerms(user) },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', limitLogins, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Email and password required');

    const { email, password } = parsed.data;
    const lockKey = `user:${email}`;
    assertNotLockedOut(lockKey);
    const user = await findUserByEmail(email);
    if (!(await passwordMatches(password, user?.passwordHash))) {
      recordLoginFailure(lockKey);
      throw unauthorized('Invalid credentials');
    }
    clearLoginFailures(lockKey);
    if (!user) throw unauthorized('Invalid credentials');

    const token = signToken({ sub: user.id, type: 'user', email: user.email ?? undefined });
    res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, gender: user.gender, avatar: user.avatar, phone: user.phone, termsAccepted: userHasAcceptedTerms(user) },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/admin/login', limitLogins, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Email and password required');

    const { email, password } = parsed.data;
    const lockKey = `admin:${email}`;
    assertNotLockedOut(lockKey);
    const admin = await findAdminByEmail(email);
    if (!(await passwordMatches(password, admin?.passwordHash))) {
      recordLoginFailure(lockKey);
      throw unauthorized('Invalid credentials');
    }
    clearLoginFailures(lockKey);
    if (!admin) throw unauthorized('Invalid credentials');

    const token = signToken({ sub: admin.id, type: 'admin', email: admin.email });
    res.json({
      token,
      admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
    });
  } catch (err) {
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
].filter((v): v is string => Boolean(v));

const googleClient = new OAuth2Client();

const googleSchema = z.object({
  idToken: z.string().min(10),
});

authRouter.post('/google', limitLogins, async (req, res, next) => {
  try {
    if (googleAllowedAudiences.length === 0) {
      throw new HttpError(500, 'Google auth not configured on server');
    }

    const parsed = googleSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('idToken required');

    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: parsed.data.idToken,
        audience: googleAllowedAudiences,
      });
      payload = ticket.getPayload();
    } catch (e) {
      throw unauthorized('Invalid Google token');
    }

    if (!payload || !payload.sub) throw unauthorized('Invalid Google token');

    const googleSub = payload.sub;
    const email = payload.email?.toLowerCase() ?? null;
    const name = payload.name ?? payload.given_name ?? 'Traveller';
    const avatarUrl = payload.picture ?? null;
    const emailVerified = payload.email_verified === true;

    // 1) Try to find by googleSub (returning Google user).
    let user = await prisma.user.findUnique({ where: { googleSub } });

    // 2) Otherwise link an existing account with the same email, but only when both
    //    sides have verified it, or when the account can be handed over safely (its only
    //    way in is a password, which is deleted; see lib/emailOtp.ts). Emails typed into a
    //    profile or at checkout aren't verified, and linking on those without that rule
    //    would let someone put another person's email on their own account and receive
    //    that person's Google sign-in.
    let emailForNewUser: string | null = email;
    if (!user && email) {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing && emailVerified && existing.emailVerified) {
        user = await prisma.user.update({
          where: { id: existing.id },
          data: { googleSub, avatarUrl: existing.avatarUrl ?? avatarUrl },
        });
      } else if (existing && emailVerified && canHandOver(existing)) {
        user = await prisma.user.update({
          where: { id: existing.id },
          data: { ...handOverData(), googleSub, avatarUrl: existing.avatarUrl ?? avatarUrl },
        });
      } else if (existing && emailVerified) {
        // Google has proved who owns this address, so it moves to their Google account.
        await prisma.user.update({ where: { id: existing.id }, data: { email: null } });
      } else if (existing) {
        emailForNewUser = null;
      }
    }

    // 3) Create a brand-new row.
    if (!user) {
      user = await prisma.user.create({
        data: {
          googleSub,
          email: emailForNewUser,
          name,
          avatarUrl,
          emailVerified,
        },
      });
      // Only send welcome notification if Google gave us a real name.
      // If name fell back to "Traveller", PATCH /me will send it after profile setup.
      if (user.name !== 'Traveller') {
        sendWelcomeNotification(user.id, user.name);
      }
    }

    const token = signToken({
      sub: user.id,
      type: 'user',
      email: user.email ?? undefined,
    });
    res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, gender: user.gender, avatar: user.avatar, phone: user.phone, termsAccepted: userHasAcceptedTerms(user) },
    });
  } catch (err) {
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

authRouter.post('/otp/request', limitCodeSends, async (req, res, next) => {
  try {
    const parsed = otpRequestSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Phone required');

    const phoneE164 = parseIndianPhone(parsed.data.phone);
    await sendPhoneOtp(phoneE164);

    res.json({
      ok: true,
      phone: phoneE164,
      expiresInSeconds: OTP_TTL_SECONDS,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/otp/verify', limitCodeChecks, async (req, res, next) => {
  try {
    const parsed = otpVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    }

    const phoneE164 = parseIndianPhone(parsed.data.phone);
    await verifyPhoneOtp(phoneE164, parsed.data.code);

    // Upsert user by canonical phone. Only an account that had already proved this number
    // is signed in. On any other account the number was never proved, so it moves to the
    // person who just proved it, and they get their own account (same rule as email).
    let isNewUser = false;
    let user = await prisma.user.findUnique({ where: { phone: phoneE164 } });
    if (user && !user.phoneVerified) {
      await prisma.user.update({ where: { id: user.id }, data: { phone: null } });
      user = null;
    }
    if (!user) {
      user = await prisma.user.create({
        data: {
          phone: phoneE164,
          name: 'Traveller',
          phoneVerified: true,
        },
      });
      isNewUser = true;
      // Welcome notification is sent after the user completes their profile
      // (see PATCH /me) so we greet them by their chosen name, not "Traveller".
    }

    const token = signToken({
      sub: user.id,
      type: 'user',
      email: user.email ?? undefined,
    });
    res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, gender: user.gender, avatar: user.avatar, phone: user.phone, termsAccepted: userHasAcceptedTerms(user) },
      isNewUser,
    });
  } catch (err) {
    next(err);
  }
});

// ---------- Email codes (registration on the website) ----------

authRouter.post('/email-otp/request', limitCodeSends, async (req, res, next) => {
  try {
    const email = parseEmail(req.body?.email);
    await sendEmailOtp(email);
    res.json({ ok: true, email, expiresInSeconds: OTP_TTL_SECONDS });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/email-otp/verify', limitCodeChecks, async (req, res, next) => {
  try {
    const email = parseEmail(req.body?.email);
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!/^\d{6}$/.test(code)) throw badRequest('6-digit code required');
    await verifyEmailOtp(email, code);

    const { user, isNewUser } = await userForVerifiedEmail(email);
    const token = signToken({ sub: user.id, type: 'user', email: user.email ?? undefined });
    res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, gender: user.gender, avatar: user.avatar, phone: user.phone, termsAccepted: userHasAcceptedTerms(user) },
      isNewUser,
    });
  } catch (err) {
    next(err);
  }
});

// ---------- Organizer (host) auth ----------

const organizerRegisterSchema = z.object({
  email: emailField(),
  name: z.string().min(1).max(80),         // contact person
  businessName: z.string().min(1).max(120),
  password: z.string().min(8).max(100),
  phone: z.string().min(1, 'Mobile number is required'),
  acceptTerms: z.literal(true, { error: 'Please accept the Host Terms to create an account' }),
});

authRouter.post('/organizer/register', limitSignups, async (req, res, next) => {
  try {
    const parsed = organizerRegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid input');
    }
    const { email, name, businessName, password } = parsed.data;
    const phone = parseIndianPhone(parsed.data.phone);

    const existing = await findOrganizerByEmail(email);
    if (existing) throw conflict('An account with this email already exists');
    await assertPhoneFreeForHost(phone);

    const passwordHash = await bcrypt.hash(password, 10);
    const organizer = await prisma.organizer.create({
      data: { email, name, businessName, phone, passwordHash, termsVersion: HOST_TERMS_VERSION, termsAcceptedAt: new Date() },
    });
    await recordTermsAcceptance('host', organizer.id, req);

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
        phoneVerified: organizer.phoneVerified,
        status: organizer.status,
        commissionPercent: organizer.commissionPercent,
        termsAccepted: hostHasAcceptedTerms(organizer),
      },
    });
  } catch (err) {
    next(err);
  }
});

// ---------- Host sign-in from the app ----------

const phoneCheckSchema = z.object({ phone: z.string() });

// POST /auth/phone/check: lets the app ask a host for their password instead of
// sending an SMS. Only verified numbers count, so nobody can claim a host's
// number by typing it in at signup.
authRouter.post('/phone/check', limitLogins, async (req, res, next) => {
  try {
    const parsed = phoneCheckSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Phone required');
    const phone = parseIndianPhone(parsed.data.phone);
    const hosts = await prisma.organizer.count({ where: { phone, phoneVerified: true } });
    res.json({ isHost: hosts > 0 });
  } catch (err) {
    next(err);
  }
});

const hostPhoneLoginSchema = z.object({ phone: z.string(), password: z.string().min(1).max(100) });

// POST /auth/organizer/phone-login: same result as email login, for the app.
authRouter.post('/organizer/phone-login', limitLogins, async (req, res, next) => {
  try {
    const parsed = hostPhoneLoginSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Phone and password required');
    const phone = parseIndianPhone(parsed.data.phone);
    assertNotLockedOut(phone);

    // Numbers aren't unique across hosts, so the password decides which account it is.
    // If several accounts share the password too, use the one that can actually operate.
    const statusOrder: Record<string, number> = { approved: 0, pending: 1, suspended: 2 };
    const candidates = (await prisma.organizer.findMany({ where: { phone, phoneVerified: true } })).sort(
      (a, b) => (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3),
    );
    let organizer = null;
    for (const candidate of candidates) {
      if (await bcrypt.compare(parsed.data.password, candidate.passwordHash)) {
        organizer = candidate;
        break;
      }
    }
    if (!organizer) {
      recordLoginFailure(phone);
      throw unauthorized('Incorrect password');
    }
    clearLoginFailures(phone);

    if (organizer.status === 'suspended') {
      throw unauthorized('This account has been suspended. Contact Rhoddo support.');
    }

    const token = signToken({ sub: organizer.id, type: 'organizer', email: organizer.email });
    res.json({
      token,
      organizer: {
        id: organizer.id,
        email: organizer.email,
        name: organizer.name,
        businessName: organizer.businessName,
        status: organizer.status,
      },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/organizer/login', limitLogins, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Email and password required');

    const { email, password } = parsed.data;
    const lockKey = `host:${email}`;
    assertNotLockedOut(lockKey);
    const organizer = await findOrganizerByEmail(email);
    if (!(await passwordMatches(password, organizer?.passwordHash))) {
      recordLoginFailure(lockKey);
      throw unauthorized('Invalid credentials');
    }
    clearLoginFailures(lockKey);
    if (!organizer) throw unauthorized('Invalid credentials');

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
        phoneVerified: organizer.phoneVerified,
        status: organizer.status,
        commissionPercent: organizer.commissionPercent,
        termsAccepted: hostHasAcceptedTerms(organizer),
      },
    });
  } catch (err) {
    next(err);
  }
});
