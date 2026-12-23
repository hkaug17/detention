import { Router } from 'express';
import { nowIso, addLog } from '../db.js';
import { bcrypt, createSession, destroySession, requireUserApi } from '../auth.js';
import { encrypt } from '../crypto.js';
import { parseSettings, parseHHMM } from '../validate.js';
import { computeNextRunAt } from '../scheduler.js';

const safeParse = (s) => {
  try { return s ? JSON.parse(s) : null; } catch { return null; }
};

export default function apiRoutes(db) {
  const r = Router();
  const bad = (res, e) => res.status(400).json({ error: e.message || String(e) });

  const pickAccount = (userId, accountId) => {
    if (accountId) {
      return db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').get(Number(accountId), userId);
    }
    return db.prepare('SELECT * FROM accounts WHERE user_id = ? AND in_use = 1 ORDER BY id LIMIT 1').get(userId);
  };

  // ---- auth ----
  r.post('/auth/register', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (exists) return res.status(400).json({ error: 'That email is already registered.' });
    const info = db.prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)')
      .run(email, bcrypt.hashSync(password, 10), nowIso());
    createSession(db, Number(info.lastInsertRowid), res);
    res.json({ ok: true });
  });

  r.post('/auth/login', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!row || !bcrypt.compareSync(String(req.body.password || ''), row.password_hash)) {
      return res.status(400).json({ error: 'Wrong email or password.' });
    }
    createSession(db, row.id, res);
    res.json({ ok: true });
  });

  r.post('/auth/logout', (req, res) => {
    destroySession(db, req, res);
    res.json({ ok: true });
  });

  // everything below requires a signed-in user
  r.use(requireUserApi);

  // ---- state (single poll for the whole dashboard) ----
  r.get('/state', (req, res) => {
    const userId = res.locals.user.id;
    const u = db.prepare('SELECT email, plan, discord_webhook FROM users WHERE id = ?').get(userId);
    const accounts = db.prepare(`
      SELECT id, label, username, status, last_error, in_use, created_at
      FROM accounts WHERE user_id = ? ORDER BY id`).all(userId);
    const runRows = db.prepare(`
      SELECT r.*, a.username AS account_username
      FROM runs r LEFT JOIN accounts a ON a.id = r.account_id
      WHERE r.user_id = ? ORDER BY r.id DESC LIMIT 15`).all(userId);
    const logStmt = db.prepare('SELECT level, message, ts FROM run_logs WHERE run_id = ? ORDER BY id ASC LIMIT 200');
    const runs = runRows.map((row) => ({
      id: Number(row.id),
      kind: row.kind,
      source: row.source,
      status: row.status,
      simulated: Number(row.simulated) === 1,
      cancelRequested: Number(row.cancel_requested) === 1,
      accountUsername: row.account_username || '(deleted account)',
      settings: safeParse(row.settings),
      progress: safeParse(row.progress),
      result: safeParse(row.result),
      error: row.error,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      logs: logStmt.all(Number(row.id)),
    }));
    const schedRows = db.prepare(`
      SELECT s.*, a.username AS account_username
      FROM schedules s LEFT JOIN accounts a ON a.id = s.account_id
      WHERE s.user_id = ? ORDER BY s.id DESC`).all(userId);
    const schedules = schedRows.map((row) => ({
      id: Number(row.id),
      kind: row.kind,
      type: row.type,
      runAt: row.run_at,
      weekdays: safeParse(row.weekdays) || [],
      timeStart: row.time_start,
      timeEnd: row.time_end,
      nextRunAt: row.next_run_at,
      lastRunId: row.last_run_id ? Number(row.last_run_id) : null,
      lastError: row.last_error,
      active: Number(row.active) === 1,
      accountUsername: row.account_username || '(deleted account)',
      settings: safeParse(row.settings),
    }));
    res.json({
      user: { email: u.email, plan: u.plan, discordWebhook: u.discord_webhook || '' },
      driver: String(process.env.DETENTION_REAL_DRIVER || '') === '1' ? 'live' : 'simulator',
      accounts, runs, schedules,
      serverTime: nowIso(),
    });
  });

  // ---- accounts ----
  r.post('/accounts', (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const label = String(req.body.label || '').trim();
    if (!username) return res.status(400).json({ error: 'Enter the Membean username.' });
    if (!password) return res.status(400).json({ error: 'Enter the Membean password.' });
    const count = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE user_id = ?').get(res.locals.user.id);
    const inUse = Number(count.n) === 0 ? 1 : 0;
    const info = db.prepare(`
      INSERT INTO accounts (user_id, label, username, password_enc, status, in_use, created_at)
      VALUES (?, ?, ?, ?, 'ready', ?, ?)`)
      .run(res.locals.user.id, label, username, encrypt(password), inUse, nowIso());
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  });

  r.post('/accounts/:id/use', (req, res) => {
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), res.locals.user.id);
    if (!acc) return res.status(404).json({ error: 'Account not found.' });
    db.prepare('UPDATE accounts SET in_use = 0 WHERE user_id = ?').run(res.locals.user.id);
    db.prepare('UPDATE accounts SET in_use = 1 WHERE id = ?').run(Number(acc.id));
    res.json({ ok: true });
  });

  r.post('/accounts/:id/reconnect', (req, res) => {
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), res.locals.user.id);
    if (!acc) return res.status(404).json({ error: 'Account not found.' });
    const password = String(req.body.password || '');
    if (!password) return res.status(400).json({ error: 'Enter the current Membean password.' });
    db.prepare(`UPDATE accounts SET password_enc = ?, status = 'ready', last_error = NULL WHERE id = ?`)
      .run(encrypt(password), Number(acc.id));
    res.json({ ok: true });
  });

  r.post('/accounts/:id/delete', (req, res) => {
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), res.locals.user.id);
    if (!acc) return res.status(404).json({ error: 'Account not found.' });
    db.prepare('DELETE FROM schedules WHERE account_id = ?').run(Number(acc.id));
    db.prepare('DELETE FROM accounts WHERE id = ?').run(Number(acc.id));
    res.json({ ok: true });
  });

  // ---- runs ----
  r.post('/runs', (req, res) => {
    let settings;
    try { settings = parseSettings(req.body); } catch (e) { return bad(res, e); }
    const account = pickAccount(res.locals.user.id, req.body.accountId);
    if (!account) return res.status(400).json({ error: 'Connect a Membean account first.' });
    if (account.status === 'needs_reconnect') return res.status(400).json({ error: 'That account needs to be reconnected first.' });
    const info = db.prepare(`
      INSERT INTO runs (user_id, account_id, kind, source, status, settings, created_at)
      VALUES (?, ?, 'normal', 'manual', 'queued', ?, ?)`)
      .run(res.locals.user.id, Number(account.id), JSON.stringify(settings), nowIso());
    const id = Number(info.lastInsertRowid);
    addLog(db, id, 'info', `Queued manual session for ${account.username}.`);
    res.json({ ok: true, id });
  });

  r.post('/runs/:id/cancel', (req, res) => {
    const run = db.prepare('SELECT * FROM runs WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), res.locals.user.id);
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    if (['completed', 'failed', 'canceled'].includes(run.status)) {
      return res.status(400).json({ error: 'This run already finished.' });
    }
    if (run.status === 'queued') {
      db.prepare(`UPDATE runs SET status = 'canceled', finished_at = ? WHERE id = ?`).run(nowIso(), Number(run.id));
      addLog(db, run.id, 'info', 'Canceled before it started.');
    } else {
      db.prepare('UPDATE runs SET cancel_requested = 1 WHERE id = ?').run(Number(run.id));
      addLog(db, run.id, 'info', 'Cancel requested - stopping at the next step.');
    }
    res.json({ ok: true });
  });

  // ---- schedules ----
  r.post('/schedules', (req, res) => {
    let settings;
    try { settings = parseSettings(req.body); } catch (e) { return bad(res, e); }
    const account = pickAccount(res.locals.user.id, req.body.accountId);
    if (!account) return res.status(400).json({ error: 'Connect a Membean account first.' });

    const type = String(req.body.type || '');
    if (!['once', 'daily', 'weekly'].includes(type)) {
      return res.status(400).json({ error: 'Invalid schedule type.' });
    }
    let run_at = null, weekdays = null, time_start = null, time_end = null;
    if (type === 'once') {
      const d = new Date(String(req.body.runAt || ''));
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'Pick a valid date and time.' });
      run_at = d.toISOString();
    } else {
      try {
        const s = parseHHMM(req.body.timeStart);
        const e = parseHHMM(req.body.timeEnd);
        if (s.h * 60 + s.m >= e.h * 60 + e.m) {
          return res.status(400).json({ error: 'The end of the start-time window must be after the start.' });
        }
        time_start = String(req.body.timeStart);
        time_end = String(req.body.timeEnd);
      } catch (e) { return bad(res, e); }
      if (type === 'weekly') {
        const wd = (Array.isArray(req.body.weekdays) ? req.body.weekdays : [])
          .map(Number).filter((n) => n >= 0 && n <= 6);
        if (!wd.length) return res.status(400).json({ error: 'Pick at least one weekday.' });
        weekdays = JSON.stringify([...new Set(wd)].sort((a, b) => a - b));
      }
    }

    const draft = { type, run_at, weekdays, time_start, time_end };
    const next = computeNextRunAt(draft, new Date());
    if (type !== 'once' && !next) return res.status(400).json({ error: 'Could not compute the next run time. Check the window and weekdays.' });
    const info = db.prepare(`
      INSERT INTO schedules (user_id, account_id, kind, type, run_at, weekdays, time_start, time_end, next_run_at, settings, active, created_at)
      VALUES (?, ?, 'normal', ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(res.locals.user.id, Number(account.id), type, run_at, weekdays, time_start, time_end,
        next ? next.toISOString() : null, JSON.stringify(settings), nowIso());
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  });

  r.post('/schedules/:id/toggle', (req, res) => {
    const s = db.prepare('SELECT * FROM schedules WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), res.locals.user.id);
    if (!s) return res.status(404).json({ error: 'Schedule not found.' });
    if (s.type === 'once' && s.last_run_id && !s.active) {
      return res.status(400).json({ error: 'This one-time schedule already ran. Create a new one.' });
    }
    const active = s.active ? 0 : 1;
    let next = s.next_run_at;
    if (active && !next) {
      const d = computeNextRunAt(s, new Date());
      next = d ? d.toISOString() : null;
    }
    db.prepare('UPDATE schedules SET active = ?, next_run_at = ? WHERE id = ?').run(active, next, Number(s.id));
    res.json({ ok: true });
  });

  r.post('/schedules/:id/delete', (req, res) => {
    const s = db.prepare('SELECT * FROM schedules WHERE id = ? AND user_id = ?')
      .get(Number(req.params.id), res.locals.user.id);
    if (!s) return res.status(404).json({ error: 'Schedule not found.' });
    db.prepare('DELETE FROM schedules WHERE id = ?').run(Number(s.id));
    res.json({ ok: true });
  });

  // ---- settings ----
  r.post('/settings', (req, res) => {
    const hook = String(req.body.discordWebhook || '').trim();
    if (hook && !/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//.test(hook)) {
      return res.status(400).json({ error: 'That does not look like a Discord webhook URL.' });
    }
    db.prepare('UPDATE users SET discord_webhook = ? WHERE id = ?').run(hook || null, res.locals.user.id);
    res.json({ ok: true });
  });

  return r;
}
