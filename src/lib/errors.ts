export class HttpError extends Error {
  status: number;
  /** A fixed value apps can act on, e.g. TERMS_REQUIRED opens the terms screen. */
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (msg: string) => new HttpError(400, msg);
export const unauthorized = (msg = 'Unauthorized') => new HttpError(401, msg);
export const forbidden = (msg = 'Forbidden') => new HttpError(403, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);
export const conflict = (msg: string) => new HttpError(409, msg);

/**
 * 401 for a sign-in that no longer works (missing, invalid, expired, signed out, or the
 * account is gone). The code lets apps tell it from other 401s such as "Incorrect code",
 * and send the person to sign in again.
 */
export const SESSION_EXPIRED = 'SESSION_EXPIRED';
export const sessionExpired = (msg = 'Please sign in again.') => new HttpError(401, msg, SESSION_EXPIRED);
