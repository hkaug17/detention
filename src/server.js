import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb } from './db.js';
import { attachAuth } from './auth.js';
import webRoutes from './routes/web.js';
import apiRoutes from './routes/api.js';
import { startScheduler } from './scheduler.js';
import { startRunner } from './runner.js';
import { rateLimit } from './ratelimit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const db = initDb();
const app = express();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.disable('x-powered-by');
app.set('trust proxy', true);

// Stripe webhooks need the raw body for signature verification.
app.use('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const authLimiter = rateLimit(60000, 10, 'auth');
const writeLimiter = rateLimit(60000, 120, 'write');
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return authLimiter(req, res, next);
  if (req.method !== 'GET') return writeLimiter(req, res, next);
  next();
});

attachAuth(app, db);
app.use('/', webRoutes(db));
app.use('/api', apiRoutes(db));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.status(404).send('Not found');
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[server]', err);
  if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'Server error.' });
  res.status(500).send('Server error');
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`Detention running on http://localhost:${port}`);
});

startScheduler(db);
startRunner(db);
