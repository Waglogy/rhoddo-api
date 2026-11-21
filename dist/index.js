import 'dotenv/config';
import express from 'express';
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
// ---------- Middleware ----------
const PROD_ORIGINS = [
    'https://rhoddo.com',
    'https://www.rhoddo.com',
    'https://himato.in',
    'https://www.himato.in',
];
const origins = [
    ...(process.env.CORS_ORIGIN || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ...PROD_ORIGINS,
];
app.use(cors({
    origin: (origin, cb) => {
        // Allow mobile apps (no origin), curl, Postman
        if (!origin)
            return cb(null, true);
        if (origins.length === 0 || origins.includes(origin))
            return cb(null, true);
        // Wildcard for dev — allow anything on localhost / LAN
        if (/^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.|10\.)/.test(origin)) {
            return cb(null, true);
        }
        cb(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
}));
app.use(express.json({ limit: '2mb' }));
// Static uploads
const uploadsDir = path.resolve('uploads');
if (!fs.existsSync(uploadsDir))
    fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));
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
app.use('/me', mePublicRouter); // public (no auth) — account deletion
app.use('/me', meRouter); // authenticated user routes
app.use('/saved-events', savedEventsRouter);
// ---------- Error handler ----------
app.use((err, _req, res, _next) => {
    if (err?.name === 'MulterError') {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? 'That image is too big. Use one under 8 MB.' : 'Upload failed. Try another image.';
        res.status(400).json({ error: msg });
        return;
    }
    if (err?.message === 'Upload a JPG, PNG, WebP or HEIC image') {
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
    console.error('[server error]', err);
    res.status(500).json({ error: err?.message || 'Internal server error' });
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
