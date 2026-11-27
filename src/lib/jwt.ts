import jwt, { SignOptions } from 'jsonwebtoken';

// The secret that signs every sign-in token. Anyone who knows it can make a token for any
// account, admins included, so production refuses to start without a real one.
// (A missing secret used to fall back to 'dev-secret' silently.)
const DEV_SECRET = 'dev-secret';
function loadSecret(): string {
  const secret = process.env.JWT_SECRET?.trim() || '';
  if (process.env.NODE_ENV === 'production') {
    if (!secret || secret === DEV_SECRET) {
      throw new Error('JWT_SECRET must be set in production. Refusing to start.');
    }
    if (secret.length < 32) {
      console.warn('[auth] JWT_SECRET is shorter than 32 characters. Use a long random value.');
    }
  }
  return secret || DEV_SECRET;
}

/** Also signs private file links (lib/storage.ts). */
export const JWT_SECRET = loadSecret();
const EXPIRES = (process.env.JWT_EXPIRES || '30d') as SignOptions['expiresIn'];
// Only the one algorithm we sign with is accepted when checking a token.
const ALGORITHM = 'HS256' as const;

export type TokenPayload = {
  sub: string;
  type: 'user' | 'admin' | 'organizer';
  email?: string;
  /** Issued-at, in seconds. Added by jsonwebtoken. */
  iat?: number;
};

export function signToken(payload: TokenPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: EXPIRES, algorithm: ALGORITHM });
}

export function verifyToken(token: string): TokenPayload {
  return jwt.verify(token, JWT_SECRET, { algorithms: [ALGORITHM] }) as TokenPayload;
}
