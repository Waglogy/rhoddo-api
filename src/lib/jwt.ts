import jwt, { SignOptions } from 'jsonwebtoken';

const SECRET = process.env.JWT_SECRET || 'dev-secret';
const EXPIRES = (process.env.JWT_EXPIRES || '30d') as SignOptions['expiresIn'];

export type TokenPayload = {
  sub: string;
  type: 'user' | 'admin' | 'organizer';
  email?: string;
};

export function signToken(payload: TokenPayload): string {
  return jwt.sign(payload, SECRET, { expiresIn: EXPIRES });
}

export function verifyToken(token: string): TokenPayload {
  return jwt.verify(token, SECRET) as TokenPayload;
}
