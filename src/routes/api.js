import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { nowIso, addLog } from '../db.js';
import { bcrypt, createSession, destroySession, requireUserApi } from '../auth.js';
import { encrypt, decrypt } from '../crypto.js';
import { parseSettings, parseHHMM, parseAssessmentRun, parseAssessmentSchedule } from '../validate.js';
import { listSimAssessments, getSimAssessment } from '../drivers/simstate.js';
import { computeNextRunAt } from '../scheduler.js';
import { LIMITS, PLAN_NAMES, roleOf, syncOwnerRole } from '../plans.js';
import { stripeClient, handleStripeEvent } from '../stripe.js';
import { rateLimit } from '../ratelimit.js';
import { aiAnswer, aiConfigured, lookupAnswer } from '../drivers/answers.js';
import { solveStudyOutlaws } from '../solver.js';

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
    const info = db.prepare('INSERT INTO users (email, password_hash, plan, created_at) VALUES (?, ?, ?, ?)')
      .run(email, bcrypt.hashSync(password, 10), 'free', nowIso());
    const userId = Number(info.lastInsertRowid);
    syncOwnerRole(db, userId);
    createSession(db, userId, res);
    res.json({ ok: true });
  });

  r.post('/auth/login', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!row || !bcrypt.compareSync(String(req.body.password || ''), row.password_hash)) {
      return res.status(400).json({ error: 'Wrong email or password.' });
    }
    syncOwnerRole(db, row.id);
    createSession(db, row.id, res);
    res.json({ ok: true });
  });

  r.post('/auth/logout', (req, res) => {
    destroySession(db, req, res);
    res.json({ ok: true });
  });

  // Stripe webhooks: signature-verified raw body, no session required.
  r.post('/stripe/webhook', (req, res) => {
    const stripe = stripeClient();
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!stripe || !secret) return res.status(503).json({ error: 'Stripe webhooks are not configured.' });
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, String(req.headers['stripe-signature'] || ''), secret);
    } catch (e) {
      return res.status(400).json({ error: `Invalid Stripe signature: ${e.message}` });
    }
    handleStripeEvent(db, event)
      .then((outcome) => {
        console.log(`[stripe] ${event.type}: ${outcome}`);
        res.json({ received: true, outcome });
      })
      .catch((e) => {
        console.error('[stripe] webhook failed:', event.type, e.message);
        res.status(500).json({ error: 'Webhook handler failed.' });
      });
  });

  // ---- Membean answer-highlight extension (per-user token, CORS open) ----
  const extCors = (res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-Api-Token');
  };
  r.options('/extension/answer', (req, res) => {
    extCors(res);
    res.set('Access-Control-Max-Age', '600');
    res.status(204).end();
  });
  r.post('/extension/answer', rateLimit(60000, 120, 'ext-answer'), async (req, res) => {
    extCors(res);
    const token = String(req.headers['x-api-token'] || '').trim();
    const user = token ? db.prepare('SELECT id FROM users WHERE api_token = ?').get(token) : null;
    if (!user) return res.status(401).json({ error: 'Invalid extension token.' });
    // Same key the live driver banks under: first 100 chars of the raw
    // question text, whitespace collapsed.
    const qText = String(req.body.question || '').slice(0, 100).replace(/\s+/g, ' ');
    const choices = (Array.isArray(req.body.choices) ? req.body.choices : [])
      .slice(0, 10).map((c) => String(c || '').trim());
    // data-value per choice (parallel array) - solver results match on these.
    const dvs = (Array.isArray(req.body.dvs) ? req.body.dvs : [])
      .slice(0, 10).map((d) => (d === null || d === undefined ? null : String(d)));
    const html = typeof req.body.html === 'string' ? req.body.html.slice(0, 1000000) : '';
    if (!qText.trim() || (choices.length < 2 && !html)) return res.json({ answer: null, index: null, source: null });
    let answer = lookupAnswer(qText);
    let source = answer ? 'bank' : null;
    if (!answer && html) {
      const solved = await solveStudyOutlaws(html, 'auto_answer');
      if (solved) {
        answer = solved;
        source = 'solver';
      }
    }
    if (!answer && aiConfigured()) {
      const ai = await aiAnswer(qText, choices.filter(Boolean));
      if (ai) {
        answer = ai;
        source = 'ai';
      }
    }
    let index = null;
    if (answer) {
      if (source === 'solver') {
        const di = dvs.findIndex((d) => d !== null && d !== '' && String(d) === String(answer));
        if (di >= 0) index = di;
      }
      if (index === null && choices.length) {
        const lower = String(answer).toLowerCase();
        let i = choices.findIndex((c) => c.toLowerCase() === lower);
        if (i < 0) {
          const matches = choices
            .map((c, ci) => ({ c, ci }))
            .filter(({ c }) => c && (c.toLowerCase().includes(lower) || lower.includes(c.toLowerCase())));
          if (matches.length === 1) i = matches[0].ci;
        }
        if (i >= 0) index = i;
      }
    }
    console.log(`[extension] user=${user.id} src=${source || 'none'} q=${qText.slice(0, 60)}`);
    res.json({ answer: answer || null, index, source });
  });

  // everything below requires a signed-in user
  r.use(requireUserApi);

  // ---- state (single poll for the whole dashboard) ----
  r.get('/state', (req, res) => {
    const userId = res.locals.user.id;
    const u = db.prepare('SELECT email, plan, discord_webhook, display_name FROM users WHERE id = ?').get(userId);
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
      user: { email: u.email, plan: roleOf(u.plan), discordWebhook: u.discord_webhook || '', displayName: u.display_name || '' },
      driver: String(process.env.DETENTION_REAL_DRIVER || '') === '1' ? 'live' : 'simulator',
      accounts, runs, schedules,
      usage: {
        accounts: accounts.length,
        schedules: schedules.length,
        runsToday: Number(db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE user_id = ? AND substr(created_at, 1, 10) = ?`)
          .get(userId, new Date().toISOString().slice(0, 10)).n),
      },
      limits: {
        accounts: LIMITS[roleOf(u.plan)].accounts === Infinity ? 'unlimited' : LIMITS[roleOf(u.plan)].accounts,
        schedules: LIMITS[roleOf(u.plan)].schedules === Infinity ? 'unlimited' : LIMITS[roleOf(u.plan)].schedules,
        runsPerDay: LIMITS[roleOf(u.plan)].runsPerDay === Infinity ? 'unlimited' : LIMITS[roleOf(u.plan)].runsPerDay,
        discord: LIMITS[roleOf(u.plan)].discord,
      },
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
    const role = roleOf(res.locals.user.plan);
    const lim = LIMITS[role];
    const count = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE user_id = ?').get(res.locals.user.id);
    if (Number(count.n) >= lim.accounts) {
      return res.status(400).json({
        error: `The ${lim.label} plan allows ${lim.accounts} linked account${lim.accounts === 1 ? '' : 's'}. Full gives unlimited.`,
      });
    }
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

  // ---- assessments ----
  r.get('/assessments', async (req, res) => {
    const account = pickAccount(res.locals.user.id, req.query.accountId);
    if (!account) return res.status(400).json({ error: 'Connect a Membean account first.' });
    if (String(process.env.DETENTION_REAL_DRIVER || '') === '1') {
      try {
        const { listRealAssessments } = await import('../drivers/membean.js');
        const list = await listRealAssessments({ account: { ...account, password: decrypt(account.password_enc) }, emit: () => {} });
        return res.json({
          driver: 'live',
          assessments: list,
          notice: list.length ? 'Live scraping is unverified - double-check the names below.' : 'No open assessments were found.',
        });
      } catch (e) {
        return res.json({ driver: 'live', assessments: [], notice: `Live assessment list unavailable: ${e.message}` });
      }
    }
    const timeScale = Math.max(1, Number(process.env.MOCK_TIME_SCALE || 30));
    const list = listSimAssessments(account.username, timeScale).map((a) => ({
      id: a.id,
      name: a.name,
      className: a.className,
      questionCount: a.questions.length,
      status: a.status,
      openedAt: a.openedAt,
      timeLimit: a.timeLimit,
    }));
    res.json({ driver: 'simulator', assessments: list, notice: '' });
  });

  // ---- runs ----
  r.post('/runs', (req, res) => {
    const isAssessment = String(req.body.kind || '') === 'assessment';
    let settings;
    try { settings = isAssessment ? parseAssessmentRun(req.body) : parseSettings(req.body); }
    catch (e) { return bad(res, e); }
    const account = pickAccount(res.locals.user.id, req.body.accountId);
    if (!account) return res.status(400).json({ error: 'Connect a Membean account first.' });
    if (account.status === 'needs_reconnect') return res.status(400).json({ error: 'That account needs to be reconnected first.' });
    if (isAssessment && String(process.env.DETENTION_REAL_DRIVER || '') !== '1' && settings.assessmentId !== 'all') {
      const a = getSimAssessment(account.username, settings.assessmentId);
      if (!a) return res.status(400).json({ error: 'That assessment could not be found. Refresh the list and try again.' });
      if (a.status === 'submitted') return res.status(400).json({ error: `${a.name} was already submitted.` });
      if (a.status === 'timedout') return res.status(400).json({ error: `${a.name} timed out. Ask your teacher to reopen it.` });
    }
    if (!isAssessment) {
      const role = roleOf(res.locals.user.plan);
      const lim = LIMITS[role];
      const today = new Date().toISOString().slice(0, 10);
      const used = db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE user_id = ? AND substr(created_at, 1, 10) = ?`)
        .get(res.locals.user.id, today);
      if (Number(used.n) >= lim.runsPerDay) {
        return res.status(400).json({ error: `The ${lim.label} plan allows ${lim.runsPerDay} sessions per day. Full gives unlimited.` });
      }
    }
    const info = db.prepare(`
      INSERT INTO runs (user_id, account_id, kind, source, status, settings, created_at)
      VALUES (?, ?, ?, 'manual', 'queued', ?, ?)`)
      .run(res.locals.user.id, Number(account.id), isAssessment ? 'assessment' : 'normal', JSON.stringify(settings), nowIso());
    const id = Number(info.lastInsertRowid);
    addLog(db, id, 'info', isAssessment ? `Queued assessment run for ${account.username}.` : `Queued manual session for ${account.username}.`);
    res.json({ ok: true, id });
  });

  r.get('/runs/:id', (req, res) => {
    const run = db.prepare(`
      SELECT r.*, a.username AS account_username
      FROM runs r LEFT JOIN accounts a ON a.id = r.account_id
      WHERE r.id = ?`).get(Number(req.params.id));
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    if (Number(run.user_id) !== res.locals.user.id && roleOf(res.locals.user.plan) !== 'owner') {
      return res.status(403).json({ error: 'Not your run.' });
    }
    const logs = db.prepare('SELECT level, message, ts FROM run_logs WHERE run_id = ? ORDER BY id ASC LIMIT 500')
      .all(Number(run.id));
    res.json({
      id: Number(run.id),
      kind: run.kind,
      status: run.status,
      simulated: Number(run.simulated) === 1,
      settings: safeParse(run.settings),
      progress: safeParse(run.progress),
      result: safeParse(run.result),
      error: run.error,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      accountUsername: run.account_username || '',
      logs,
    });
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
    const isAssessment = String(req.body.kind || '') === 'assessment';
    let settings;
    try { settings = isAssessment ? parseAssessmentSchedule(req.body) : parseSettings(req.body); }
    catch (e) { return bad(res, e); }
    const account = pickAccount(res.locals.user.id, req.body.accountId);
    if (!account) return res.status(400).json({ error: 'Connect a Membean account first.' });
    const role = roleOf(res.locals.user.plan);
    const lim = LIMITS[role];
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM schedules WHERE user_id = ?').get(res.locals.user.id);
    if (Number(cnt.n) >= lim.schedules) {
      return res.status(400).json({ error: `The ${lim.label} plan allows ${lim.schedules} saved schedule${lim.schedules === 1 ? '' : 's'}. Full gives unlimited.` });
    }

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
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(res.locals.user.id, Number(account.id), isAssessment ? 'assessment' : 'normal', type, run_at, weekdays, time_start, time_end,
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
    if (hook && !LIMITS[roleOf(res.locals.user.plan)].discord) {
      return res.status(400).json({ error: 'Discord notifications need the Full plan (or Owner).' });
    }
    const displayName = String(req.body.displayName || '').trim().slice(0, 40);
    db.prepare('UPDATE users SET discord_webhook = ?, display_name = ? WHERE id = ?')
      .run(hook || null, displayName || null, res.locals.user.id);
    res.json({ ok: true });
  });

  // ---- Membean answer-highlight extension token ----
  r.get('/extension/token', (req, res) => {
    const userId = res.locals.user.id;
    const row = db.prepare('SELECT api_token FROM users WHERE id = ?').get(userId);
    if (row && row.api_token) return res.json({ token: row.api_token });
    const token = randomBytes(16).toString('hex');
    db.prepare('UPDATE users SET api_token = ? WHERE id = ?').run(token, userId);
    res.json({ token });
  });

  r.post('/extension/token/regenerate', (req, res) => {
    const token = randomBytes(16).toString('hex');
    db.prepare('UPDATE users SET api_token = ? WHERE id = ?').run(token, res.locals.user.id);
    res.json({ token });
  });

  // ---- owner admin ----
  r.get('/admin/users', (req, res) => {
    if (roleOf(res.locals.user.plan) !== 'owner') return res.status(403).json({ error: 'Owners only.' });
    const today = new Date().toISOString().slice(0, 10);
    const users = db.prepare(`
      SELECT u.id, u.email, u.plan, u.created_at, u.display_name,
        (SELECT COUNT(*) FROM accounts a WHERE a.user_id = u.id) AS accounts,
        (SELECT COUNT(*) FROM runs r WHERE r.user_id = u.id) AS runs,
        (SELECT COUNT(*) FROM runs r WHERE r.user_id = u.id AND substr(r.created_at, 1, 10) = ?) AS runs_today,
        (SELECT COUNT(*) FROM schedules s WHERE s.user_id = u.id) AS schedules,
        (SELECT MAX(r.created_at) FROM runs r WHERE r.user_id = u.id) AS last_run_at
      FROM users u ORDER BY u.id`).all(today);
    res.json({
      users: users.map((x) => ({
        id: Number(x.id),
        email: x.email,
        plan: roleOf(x.plan),
        displayName: x.display_name || '',
        createdAt: x.created_at,
        accounts: Number(x.accounts),
        runs: Number(x.runs),
        runsToday: Number(x.runs_today),
        schedules: Number(x.schedules),
        lastRunAt: x.last_run_at || null,
      })),
    });
  });

  r.get('/admin/overview', (req, res) => {
    if (roleOf(res.locals.user.plan) !== 'owner') return res.status(403).json({ error: 'Owners only.' });
    const today = new Date().toISOString().slice(0, 10);
    const totals = {
      users: Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n),
      accounts: Number(db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n),
      runs: Number(db.prepare('SELECT COUNT(*) AS n FROM runs').get().n),
      runsToday: Number(db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE substr(created_at, 1, 10) = ?`).get(today).n),
      activeSchedules: Number(db.prepare('SELECT COUNT(*) AS n FROM schedules WHERE active = 1').get().n),
      completed: Number(db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE status = 'completed'`).get().n),
      failed: Number(db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE status = 'failed'`).get().n),
    };
    let minutesTrained = 0;
    for (const row of db.prepare(`SELECT result FROM runs WHERE status = 'completed' AND result IS NOT NULL`).all()) {
      const result = safeParse(row.result);
      if (result && Number.isFinite(result.minutes)) minutesTrained += result.minutes;
    }
    totals.minutesTrained = minutesTrained;
    const recent = db.prepare(`
      SELECT r.id, r.status, r.source, r.created_at, r.result, u.email
      FROM runs r LEFT JOIN users u ON u.id = r.user_id
      ORDER BY r.id DESC LIMIT 10`).all()
      .map((row) => {
        const result = safeParse(row.result) || {};
        return {
          id: Number(row.id),
          email: row.email || '(deleted account)',
          status: row.status,
          source: row.source,
          createdAt: row.created_at,
          minutes: Number.isFinite(result.minutes) ? result.minutes : null,
          accuracy: Number.isFinite(result.accuracy) ? result.accuracy : null,
        };
      });
    res.json({ totals, recent });
  });

  r.post('/admin/users/:id/role', (req, res) => {
    if (roleOf(res.locals.user.plan) !== 'owner') return res.status(403).json({ error: 'Owners only.' });
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (Number(target.id) === res.locals.user.id) return res.status(400).json({ error: 'You cannot change your own role.' });
    const role = String(req.body.role || '');
    if (!PLAN_NAMES.includes(role)) return res.status(400).json({ error: 'Role must be free, full, or owner.' });
    db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(role, Number(target.id));
    res.json({ ok: true });
  });

  return r;
}
