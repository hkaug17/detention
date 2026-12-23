import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

const COOKIE = 'detention_session';
const MAX_AGE = 30 * 24 * 60 * 60; // 30 days, in seconds

export function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function attachAuth(app, db) {
  app.use((req, res, next) => {
    res.locals.user = null;
    const token = parseCookies(req)[COOKIE];
    if (token) {
      const row = db.prepare(`
        SELECT u.id, u.email, u.plan, t.expires_at
        FROM auth_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token = ?`).get(token);
      if (row && row.expires_at > new Date().toISOString()) {
        res.locals.user = { id: Number(row.id), email: row.email, plan: row.plan };
      }
    }
    next();
  });
}

export function createSession(db, userId, res) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + MAX_AGE * 1000).toISOString();
  db.prepare('INSERT INTO auth_tokens (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(token, Number(userId), expires, new Date().toISOString());
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}`);
}

export function destroySession(db, req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) db.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function requireUserApi(req, res, next) {
  if (!res.locals.user) return res.status(401).json({ error: 'Not signed in.' });
  next();
}

export function requireUserPage(req, res, next) {
  if (!res.locals.user) return res.redirect('/login');
  next();
}

export { bcrypt };
