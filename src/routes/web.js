import crypto from 'node:crypto';
import { Router } from 'express';
import { requireUserPage, createSession, parseCookies } from '../auth.js';
import { syncOwnerRole } from '../plans.js';
import { nowIso } from '../db.js';
import { stripeConfigured, stripeClient, resolvePriceId, applySubscription } from '../stripe.js';

const googleConfigured = () =>
  Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const notConfiguredPage = () => `
  <html><body style="font-family:system-ui,sans-serif;background:#0e1014;color:#e9ecf2;
    display:grid;place-items:center;height:100vh;margin:0">
  <div style="text-align:center;max-width:420px">
    <h2 style="color:#f5c542">Google sign-in is not configured yet</h2>
    <p style="color:#98a2b3">The server owner needs to add GOOGLE_CLIENT_ID and
    GOOGLE_CLIENT_SECRET (see the README's "Google sign-in setup" section).</p>
    <a href="/login" style="color:#f5c542">Back to sign in</a>
  </div></body></html>`;

const errorPage = (message) => `
  <html><body style="font-family:system-ui,sans-serif;background:#0e1014;color:#e9ecf2;
    display:grid;place-items:center;height:100vh;margin:0">
  <div style="text-align:center;max-width:420px">
    <h2 style="color:#e5484d">Google sign-in failed</h2>
    <p style="color:#98a2b3">${escapeHtml(message)}</p>
    <a href="/login" style="color:#f5c542">Back to sign in</a>
  </div></body></html>`;

export default function webRoutes(db) {
  const r = Router();

  r.get('/', (req, res) => {
    if (res.locals.user) return res.redirect('/app');
    res.render('landing', { title: 'Detention - Membean training on autopilot' });
  });

  r.get('/pricing', (req, res) => {
    res.render('pricing', { title: 'Pricing - Detention', stripeReady: stripeConfigured() });
  });

  r.get('/billing', requireUserPage, (req, res) => {
    const sub = db.prepare('SELECT stripe_customer_id, stripe_subscription_id, stripe_plan, stripe_status, stripe_period_end FROM users WHERE id = ?')
      .get(Number(res.locals.user.id));
    res.render('billing', {
      title: 'Billing - Detention',
      stripeReady: stripeConfigured(),
      sub,
      flash: String(req.query.err || ''),
      ok: Boolean(req.query.ok),
      canceled: Boolean(req.query.canceled),
    });
  });

  r.get('/billing/checkout', requireUserPage, async (req, res) => {
    const stripe = stripeClient();
    if (!stripe) return res.redirect('/billing?err=billing');
    // Only Full is for sale; Owner is a private rank granted via OWNER_EMAILS.
    const plan = 'full';
    const interval = req.query.interval === 'yearly' ? 'yearly' : 'monthly';
    try {
      const priceId = await resolvePriceId(db, plan, interval);
      const base = `${req.protocol}://${req.get('host')}`;
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        customer_email: res.locals.user.email,
        metadata: { userId: String(res.locals.user.id), plan },
        subscription_data: { metadata: { userId: String(res.locals.user.id), plan } },
        success_url: `${base}/billing/return?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}/billing?canceled=1`,
      });
      res.redirect(session.url);
    } catch (e) {
      console.error('[stripe] checkout failed:', e.message);
      res.redirect('/billing?err=checkout');
    }
  });

  // Checkout success landing: confirm the session directly so the plan
  // activates even if the webhook has not arrived yet.
  r.get('/billing/return', requireUserPage, async (req, res) => {
    const stripe = stripeClient();
    const sessionId = String(req.query.session_id || '');
    if (!stripe || !sessionId) return res.redirect('/billing');
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      if (String((session.metadata || {}).userId) !== String(res.locals.user.id)) return res.redirect('/billing?err=sync');
      if (session.status !== 'complete' || !session.subscription) return res.redirect('/billing?canceled=1');
      const sub = await stripe.subscriptions.retrieve(String(session.subscription));
      applySubscription(db, Number(res.locals.user.id), sub);
      res.redirect('/billing?ok=1');
    } catch (e) {
      console.error('[stripe] return sync failed:', e.message);
      res.redirect('/billing?err=sync');
    }
  });

  r.get('/billing/portal', requireUserPage, async (req, res) => {
    const stripe = stripeClient();
    if (!stripe) return res.redirect('/billing?err=billing');
    const row = db.prepare('SELECT stripe_customer_id FROM users WHERE id = ?').get(Number(res.locals.user.id));
    if (!row || !row.stripe_customer_id) return res.redirect('/billing?err=portal');
    try {
      const portal = await stripe.billingPortal.sessions.create({
        customer: row.stripe_customer_id,
        return_url: `${req.protocol}://${req.get('host')}/billing`,
      });
      res.redirect(portal.url);
    } catch (e) {
      console.error('[stripe] portal failed:', e.message);
      res.redirect('/billing?err=portal');
    }
  });

  r.get('/login', (req, res) => {
    if (res.locals.user) return res.redirect('/app');
    res.render('login', { title: 'Sign in - Detention', googleEnabled: googleConfigured() });
  });

  r.get('/register', (req, res) => {
    if (res.locals.user) return res.redirect('/app');
    res.render('register', { title: 'Get started - Detention', googleEnabled: googleConfigured() });
  });

  r.get('/app', requireUserPage, (req, res) => {
    const driverMode = String(process.env.DETENTION_REAL_DRIVER || '') === '1' ? 'live' : 'simulator';
    res.render('app', { title: 'Dashboard - Detention', driverMode });
  });

  // Live hosted view for controlled assessment runs.
  r.get('/runs/:id/view', requireUserPage, (req, res) => {
    const run = db.prepare('SELECT id, user_id FROM runs WHERE id = ?').get(Number(req.params.id));
    if (!run) return res.status(404).send('Run not found.');
    if (Number(run.user_id) !== res.locals.user.id) return res.status(403).send('This is not your run.');
    res.render('view', { title: `Assessment view #${Number(req.params.id)} - Detention`, runId: Number(run.id) });
  });

  // ---- Google sign-in (OAuth 2.0 authorization code flow) ----
  r.get('/auth/google/start', (req, res) => {
    if (!googleConfigured()) return res.status(503).send(notConfiguredPage());
    const state = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', `google_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`);
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${req.protocol}://${req.get('host')}/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email',
      state,
    });
    res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
  });

  r.get('/auth/google/callback', async (req, res) => {
    if (!googleConfigured()) return res.status(503).send(notConfiguredPage());
    const cookieState = parseCookies(req).google_state;
    res.setHeader('Set-Cookie', 'google_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    if (!req.query.code || !req.query.state || !cookieState || req.query.state !== cookieState) {
      return res.status(400).send(errorPage('Invalid sign-in state. Please try again.'));
    }
    if (req.query.error) return res.status(400).send(errorPage('Sign-in was canceled.'));
    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(req.query.code),
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: `${req.protocol}://${req.get('host')}/auth/google/callback`,
          grant_type: 'authorization_code',
        }),
      });
      const tok = await tokenRes.json();
      if (!tok.id_token) throw new Error(tok.error_description || 'Google did not return an id token.');
      const payload = JSON.parse(Buffer.from(tok.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      const email = String(payload.email || '').trim().toLowerCase();
      if (!email) throw new Error('Your Google account has no email address.');
      if (payload.email_verified === false) throw new Error('Your Google email address is not verified.');
      if (payload.aud && payload.aud !== process.env.GOOGLE_CLIENT_ID) throw new Error('Token audience mismatch.');

      let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!user) {
        const info = db.prepare('INSERT INTO users (email, password_hash, plan, created_at) VALUES (?, ?, ?, ?)')
          .run(email, '(google)', 'free', nowIso());
        user = { id: Number(info.lastInsertRowid) };
      }
      syncOwnerRole(db, user.id);
      createSession(db, user.id, res);
      res.redirect('/app');
    } catch (e) {
      res.status(400).send(errorPage(e.message || 'Unknown error.'));
    }
  });

  return r;
}
