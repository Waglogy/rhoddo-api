// Which version of the Terms each person has accepted. Change a version (to the date
// the text changed) whenever /terms or /host-terms changes in a way people must
// agree to again: everyone is then asked to accept the new version.

import type { Request } from 'express';
import { clientIp } from './clientIp.js';
import { prisma } from '../db.js';
import { HttpError } from './errors.js';

/** The Terms of Use and Privacy Policy buyers accept (rhoddo.com/terms, /privacy). */
export const USER_TERMS_VERSION = '2026-11-17';
/** The Host Terms hosts accept (rhoddo.com/host-terms). */
export const HOST_TERMS_VERSION = '2026-11-17';

export const TERMS_REQUIRED = 'TERMS_REQUIRED';

export function userHasAcceptedTerms(u: { termsVersion: string | null }): boolean {
  return u.termsVersion === USER_TERMS_VERSION;
}

export function hostHasAcceptedTerms(o: { termsVersion: string | null }): boolean {
  return o.termsVersion === HOST_TERMS_VERSION;
}

export const termsRequired = (who: 'user' | 'host') =>
  new HttpError(
    403,
    who === 'host'
      ? 'Please accept the Rhoddo Host Terms to continue.'
      : 'Please accept the Rhoddo Terms of Use to continue.',
    TERMS_REQUIRED,
  );

/** Records an acceptance: the latest on the account, and a permanent log entry. */
export async function recordTermsAcceptance(kind: 'user' | 'host', subjectId: string, req: Request) {
  const version = kind === 'host' ? HOST_TERMS_VERSION : USER_TERMS_VERSION;
  const acceptedAt = new Date();
  // The visitor's real IP, including for the website (lib/clientIp.ts). A user can't
  // record a made-up IP by sending their own X-Forwarded-For.
  const ip = clientIp(req);
  const userAgent = req.headers['user-agent']?.slice(0, 300) ?? null;
  await prisma.$transaction([
    kind === 'host'
      ? prisma.organizer.update({ where: { id: subjectId }, data: { termsVersion: version, termsAcceptedAt: acceptedAt } })
      : prisma.user.update({ where: { id: subjectId }, data: { termsVersion: version, termsAcceptedAt: acceptedAt } }),
    prisma.termsAcceptance.create({ data: { kind, subjectId, version, acceptedAt, ip, userAgent } }),
  ]);
  return { version, acceptedAt };
}

/** Stops a buyer who hasn't accepted the current Terms from booking. */
export async function assertUserAcceptedTerms(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { termsVersion: true } });
  if (!user || !userHasAcceptedTerms(user)) throw termsRequired('user');
}
