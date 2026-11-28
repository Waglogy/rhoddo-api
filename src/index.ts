import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';

import { authRouter } from './routes/auth.js';
import { eventsRouter } from './routes/events.js';
import { venuesRouter } from './routes/venues.js';
import { bookingsRouter } from './routes/bookings.js';
import { adminRouter } from './routes/admin.js';
import { organizerRouter } from './routes/organizer.js';
import { paymentsRouter } from './routes/payments.js';
import { promosRouter } from './routes/promos.js';
import { categoriesRouter } from './routes/categories.js';
import { ensureDefaultCategories } from './lib/categories.js';
import { startPaymentSweep } from './lib/payments.js';
import { startPrivacyRetention } from './lib/privacyRetention.js';
import { ticketsRouter } from './routes/tickets.js';
import { meRouter, mePublicRouter } from './routes/me.js';
import { savedEventsRouter } from './routes/savedEvents.js';
import { HttpError } from './lib/errors.js';
import { startFestivalCron } from './lib/festivalCron.js';
import { localPrivateFileFor } from './lib/storage.js';

const app = express();

// Don't advertise the framework in every response.
app.disable('x-powered-by');

// In production the API sits behind a proxy (e.g. Cloudflare, nginx). Trusting it lets Express
// read the user's real IP (req.ip) and https (req.protocol) from the proxy's headers.
// TRUST_PROXY is how many proxies are in front of the API (default 1, set 0 for none).
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

// ---------- Middleware ----------

const PROD_ORIGINS = [
  'https://rhoddo.com',
  'https://www.rhoddo.com',
];

const origins = [
  ...(process.env.CORS_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  ...PROD_ORIGINS,
];

app.use(
  cors({
    origin: (origin, cb) => {
      // Allow mobile apps (no origin), curl, Postman
      if (!origin) return cb(null, true);
      if (origins.includes(origin)) return cb(null, true);
      // Dev only: allow localhost and LAN addresses. The whole origin must match (host plus an
      // optional port), so lookalikes such as http://localhost.evil.com are refused.
      // Never in production, where a page on someone's laptop on the same Wi-Fi would count as allowed.
      if (
        process.env.NODE_ENV !== 'production' &&
        /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$/.test(origin)
      ) {
        return cb(null, true);
      }
      // Refuse quietly: no CORS headers, so the browser blocks it. Not a server error.
      cb(null, false);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '2mb' }));

// Static uploads
const uploadsDir = path.resolve('uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use(
  '/uploads',
  express.static(uploadsDir, {
    // Browsers must use the file's stated type and never guess it's a page that can run scripts.
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  })
);

// Private registration-form images, when they're on this server's disk instead of R2.
// Only reachable through a signed link that expires (see lib/storage.ts).
app.get('/files/private', (req, res) => {
  const file = localPrivateFileFor(req.query);
  if (!file) {
    res.status(404).json({ error: 'This link has expired or is not valid' });
    return;
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(file);
});

// ---------- Health ----------

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'rhoddo-backend', time: new Date().toISOString() });
});

// ---------- Routes ----------

app.use('/auth', authRouter);
app.use('/events', eventsRouter);
app.use('/venues', venuesRouter);
app.use('/bookings', bookingsRouter);
app.use('/payments', paymentsRouter);
app.use('/promos', promosRouter);
app.use('/categories', categoriesRouter);
app.use('/admin', adminRouter);
app.use('/organizer', organizerRouter);
app.use('/tickets', ticketsRouter);
app.use('/me', mePublicRouter);  // public (no auth) — account deletion
app.use('/me', meRouter);        // authenticated user routes
app.use('/saved-events', savedEventsRouter);

// Unknown address: answer in JSON like every other route, not Express's HTML page.
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ---------- Error handler ----------

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.name === 'MulterError') {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'That image is too big. Use one under 8 MB.' : 'Upload failed. Try another image.';
    res.status(400).json({ error: msg });
    return;
  }
  // Upload filters reject a wrong file type with a plain Error, in two wordings
  // ("...HEIC image" and "...HEIC image, or a PDF").
  if (typeof err?.message === 'string' && err.message.startsWith('Upload a JPG, PNG, WebP or HEIC image')) {
    res.status(400).json({ error: err.message });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, ...(err.code && { code: err.code }) });
    return;
  }
  if (err?.code === 'P2025') {
    res.status(404).json({ error: 'Record not found' });
    return;
  }
  if (err?.code === 'P2002') {
    res.status(409).json({ error: 'Duplicate value' });
    return;
  }
  // Errors Express itself raises for a bad request carry their own status: broken JSON (400),
  // a body over the 2 MB limit (413). They are the caller's mistake, not a server failure.
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
    const msg =
      err.type === 'entity.parse.failed' ? 'The request body is not valid JSON'
      : err.type === 'entity.too.large' ? 'The request is too large'
      : 'Bad request';
    res.status(err.status).json({ error: msg });
    return;
  }
  // Anything else is a real server failure. Log the details here; never send them to the caller.
  console.error('[server error]', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ---------- Start ----------

const PORT = Number(process.env.PORT || 4001);
startPaymentSweep();
startPrivacyRetention();
ensureDefaultCategories().catch((err) => console.error('[categories] setup failed', err));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Rhoddo backend listening on http://localhost:${PORT}`);
  startFestivalCron();
});
