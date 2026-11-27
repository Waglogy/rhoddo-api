import { Request, Response, NextFunction } from 'express';
import { verifyToken, TokenPayload } from '../lib/jwt.js';
import { forbidden, sessionExpired } from '../lib/errors.js';
import { prisma } from '../db.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: TokenPayload;
    }
  }
}

function readToken(req: Request): string | null {
  const header = req.header('authorization');
  if (header?.startsWith('Bearer ')) return header.slice(7);
  const cookie = req.header('cookie');
  if (cookie) {
    const adminMatch = cookie.match(/rhoddo_admin=([^;]+)/);
    if (adminMatch) return decodeURIComponent(adminMatch[1]);
    const hostMatch = cookie.match(/rhoddo_host=([^;]+)/);
    if (hostMatch) return decodeURIComponent(hostMatch[1]);
  }
  return null;
}

export async function requireUser(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(sessionExpired('Missing token'));
  let payload: TokenPayload;
  try {
    payload = verifyToken(token);
  } catch {
    return next(sessionExpired('Invalid token'));
  }
  if (payload.type !== 'user') return next(forbidden('User token required'));
  try {
    // A deleted account's old sessions (e.g. on another phone) must stop working.
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { deletedAt: true, tokensValidFrom: true },
    });
    if (!user || user.deletedAt) return next(sessionExpired('This account no longer exists. Please sign in again.'));
    // Tokens from before the account's sessions were reset (iat is in seconds).
    const issuedAt = payload.iat;
    if (user.tokensValidFrom && (!issuedAt || issuedAt * 1000 < user.tokensValidFrom.getTime())) {
      return next(sessionExpired('Please sign in again.'));
    }
  } catch (err) {
    return next(err);
  }
  req.auth = payload;
  next();
}

// Admin and host tokens are checked against the database on every request, like buyer
// tokens: a removed admin or a suspended host loses access at once, not when the
// 30-day token runs out.

export async function requireAdmin(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(sessionExpired('Missing token'));
  let payload: TokenPayload;
  try {
    payload = verifyToken(token);
  } catch {
    return next(sessionExpired('Invalid token'));
  }
  if (payload.type !== 'admin') return next(forbidden('Admin only'));
  try {
    const admin = await prisma.admin.findUnique({ where: { id: payload.sub }, select: { id: true } });
    if (!admin) return next(sessionExpired('This admin account no longer exists. Please sign in again.'));
  } catch (err) {
    return next(err);
  }
  req.auth = payload;
  next();
}

/**
 * The host routes a suspended host may still use: the panel loads /me to show "Account
 * suspended", and has them accept updated Host Terms first if needed.
 */
const isSuspendedHostAllowed = (req: Request) =>
  req.baseUrl === '/organizer' &&
  ((req.method === 'GET' && req.path === '/me') || (req.method === 'POST' && req.path === '/accept-terms'));

export async function requireOrganizer(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(sessionExpired('Missing token'));
  let payload: TokenPayload;
  try {
    payload = verifyToken(token);
  } catch {
    return next(sessionExpired('Invalid token'));
  }
  if (payload.type !== 'organizer') return next(forbidden('Organizer only'));
  try {
    const org = await prisma.organizer.findUnique({ where: { id: payload.sub }, select: { status: true } });
    if (!org) return next(sessionExpired('This host account no longer exists. Please sign in again.'));
    if (org.status === 'suspended' && !isSuspendedHostAllowed(req)) {
      return next(forbidden('This account has been suspended. Contact Rhoddo support.'));
    }
  } catch (err) {
    return next(err);
  }
  req.auth = payload;
  next();
}
