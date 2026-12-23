import Stripe from 'stripe';
import { ownerEmails } from './plans.js';

// Prices in US cents: Full $4.99/mo and $49/yr. Owner is a private rank
// (granted via OWNER_EMAILS) and is not sold.
export const PRICING = {
  full: { label: 'Full', monthly: 499, yearly: 4900 },
  owner: { label: 'Owner', monthly: 999, yearly: 9900 },
};

const PAID_PLANS = ['full', 'owner'];
const INTERVALS = ['monthly', 'yearly'];
const KV_KEYS = {
  full: { monthly: 'stripe_price_full_monthly', yearly: 'stripe_price_full_yearly' },
  owner: { monthly: 'stripe_price_owner_monthly', yearly: 'stripe_price_owner_yearly' },
};

let cachedClient = null;

export const stripeConfigured = () => Boolean(process.env.STRIPE_SECRET_KEY);

export function stripeClient() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  if (!cachedClient) cachedClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  return cachedClient;
}

const kvGet = (db, key) => {
  const row = db.prepare('SELECT value FROM app_kv WHERE key = ?').get(key);
  return row ? String(row.value) : null;
};

const kvSet = (db, key, value) => {
  db.prepare('INSERT INTO app_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
};

// Price IDs come from env when provided; otherwise the matching Stripe
// product/price is created on first checkout and cached in app_kv.
export async function resolvePriceId(db, plan, interval) {
  if (!PAID_PLANS.includes(plan) || !INTERVALS.includes(interval)) throw new Error('Unknown plan.');
  const envKey = `STRIPE_PRICE_${plan.toUpperCase()}_${interval.toUpperCase()}`;
  if (process.env[envKey]) return String(process.env[envKey]);
  const cached = kvGet(db, KV_KEYS[plan][interval]);
  if (cached) return cached;
  const stripe = stripeClient();
  if (!stripe) throw new Error('Stripe is not configured.');
  const product = await stripe.products.create({ name: `Detention ${PRICING[plan].label}`, metadata: { plan } });
  const price = await stripe.prices.create({
    product: product.id,
    currency: 'usd',
    unit_amount: PRICING[plan][interval],
    recurring: { interval },
    metadata: { plan, interval },
  });
  kvSet(db, KV_KEYS[plan][interval], price.id);
  return price.id;
}

const subPeriodEnd = (sub) => {
  if (sub.current_period_end) return new Date(sub.current_period_end * 1000).toISOString();
  const item = sub.items && sub.items.data && sub.items.data[0];
  return item && item.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null;
};

function findUserForSubscription(db, sub) {
  const meta = sub.metadata || {};
  if (meta.userId && /^\d+$/.test(String(meta.userId))) return Number(meta.userId);
  if (sub.customer) {
    const byCustomer = db.prepare('SELECT id FROM users WHERE stripe_customer_id = ?').get(String(sub.customer));
    if (byCustomer) return Number(byCustomer.id);
  }
  const bySub = db.prepare('SELECT id FROM users WHERE stripe_subscription_id = ?').get(String(sub.id));
  return bySub ? Number(bySub.id) : null;
}

function clearSubscription(db, userId, keepPlan) {
  if (!keepPlan) {
    const u = db.prepare('SELECT email FROM users WHERE id = ?').get(Number(userId));
    if (u && !ownerEmails().includes(String(u.email).toLowerCase())) {
      db.prepare("UPDATE users SET plan = 'free' WHERE id = ?").run(Number(userId));
    }
  }
  db.prepare('UPDATE users SET stripe_subscription_id = NULL, stripe_status = NULL, stripe_period_end = NULL WHERE id = ?')
    .run(Number(userId));
}

// Store subscription state. The plan changes only on active <-> dead
// transitions (past_due keeps the plan as a grace period); OWNER_EMAILS
// accounts are never demoted.
export function applySubscription(db, userId, sub) {
  const row = db.prepare('SELECT email, stripe_plan FROM users WHERE id = ?').get(Number(userId));
  if (!row) return 'unknown-user';
  const meta = sub.metadata || {};
  const plan = PAID_PLANS.includes(meta.plan) ? meta.plan : (row.stripe_plan || 'full');
  const periodEnd = subPeriodEnd(sub);
  const common = [
    sub.customer ? String(sub.customer) : null,
    sub.id ? String(sub.id) : null,
    plan,
    sub.status || null,
    periodEnd,
    Number(userId),
  ];
  if (sub.status === 'active' || sub.status === 'trialing') {
    db.prepare('UPDATE users SET plan = ?, stripe_customer_id = ?, stripe_subscription_id = ?, stripe_plan = ?, stripe_status = ?, stripe_period_end = ? WHERE id = ?')
      .run(plan, ...common);
    return `granted ${plan}`;
  }
  db.prepare('UPDATE users SET stripe_customer_id = ?, stripe_subscription_id = ?, stripe_plan = ?, stripe_status = ?, stripe_period_end = ? WHERE id = ?')
    .run(...common);
  if (['canceled', 'unpaid', 'incomplete_expired'].includes(sub.status)) {
    const keepPlan = ownerEmails().includes(String(row.email).toLowerCase());
    clearSubscription(db, userId, keepPlan);
    return `revoked ${plan}`;
  }
  return `kept ${plan} (${sub.status})`;
}

export async function handleStripeEvent(db, event) {
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const meta = session.metadata || {};
    const userId = Number(meta.userId);
    if (session.mode !== 'subscription' || !session.subscription || !userId) return 'ignored';
    const stripe = stripeClient();
    const sub = await stripe.subscriptions.retrieve(String(session.subscription));
    return applySubscription(db, userId, sub);
  }
  if (event.type === 'customer.subscription.updated') {
    const sub = event.data.object;
    const userId = findUserForSubscription(db, sub);
    return userId ? applySubscription(db, userId, sub) : 'ignored';
  }
  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data.object;
    const userId = findUserForSubscription(db, sub);
    if (!userId) return 'ignored';
    const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
    clearSubscription(db, userId, u && ownerEmails().includes(String(u.email).toLowerCase()));
    return 'revoked';
  }
  return 'ignored';
}
