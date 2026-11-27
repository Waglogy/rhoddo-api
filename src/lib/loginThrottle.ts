// Slows password guessing on phone login. Counts are kept in memory, so they reset
// when the API restarts, which is fine for stopping someone trying many passwords.

import { HttpError } from './errors.js';

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;

const failures = new Map<string, { count: number; firstAt: number }>();

// Forget failures older than the window now and then, so the map doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of failures) if (now - entry.firstAt > WINDOW_MS) failures.delete(key);
}, 10 * 60 * 1000).unref();

export function assertNotLockedOut(key: string): void {
  const entry = failures.get(key);
  if (!entry) return;
  if (Date.now() - entry.firstAt > WINDOW_MS) {
    failures.delete(key);
    return;
  }
  if (entry.count >= MAX_FAILURES) {
    throw new HttpError(429, 'Too many attempts. Please try again in 15 minutes.');
  }
}

export function recordLoginFailure(key: string): void {
  const entry = failures.get(key);
  if (entry && Date.now() - entry.firstAt <= WINDOW_MS) entry.count += 1;
  else failures.set(key, { count: 1, firstAt: Date.now() });
}

export function clearLoginFailures(key: string): void {
  failures.delete(key);
}
