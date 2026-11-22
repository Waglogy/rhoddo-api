import { Request, Response, NextFunction } from 'express';
import { verifyToken, TokenPayload } from '../lib/jwt.js';
import { unauthorized, forbidden } from '../lib/errors.js';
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

export function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(unauthorized('Missing token'));
  try {
    req.auth = verifyToken(token);
    next();
  } catch {
    next(unauthorized('Invalid token'));
  }
}

export async function requireUser(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(unauthorized('Missing token'));
  let payload: TokenPayload;
  try {
    payload = verifyToken(token);
  } catch {
    return next(unauthorized('Invalid token'));
  }
  if (payload.type !== 'user') return next(forbidden('User token required'));
  try {
    // A deleted account's old sessions (e.g. on another phone) must stop working.
    const user = await prisma.user.findUnique({ where: { id: payload.sub }, select: { deletedAt: true } });
    if (!user || user.deletedAt) return next(unauthorized('This account no longer exists. Please sign in again.'));
  } catch (err) {
    return next(err);
  }
  req.auth = payload;
  next();
}

export function requireAdmin(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(unauthorized('Missing token'));
  try {
    const payload = verifyToken(token);
    if (payload.type !== 'admin') return next(forbidden('Admin only'));
    req.auth = payload;
    next();
  } catch {
    next(unauthorized('Invalid token'));
  }
}

export function requireOrganizer(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next(unauthorized('Missing token'));
  try {
    const payload = verifyToken(token);
    if (payload.type !== 'organizer') return next(forbidden('Organizer only'));
    req.auth = payload;
    next();
  } catch {
    next(unauthorized('Invalid token'));
  }
}

// Optional auth — attaches req.auth if a valid token is present, otherwise continues
export function optionalAuth(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const token = readToken(req);
  if (!token) return next();
  try {
    req.auth = verifyToken(token);
  } catch {
    // ignore
  }
  next();
}
