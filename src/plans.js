// Roles: free, full, owner. Limits are enforced server-side.

export const PLAN_NAMES = ['free', 'full', 'owner'];

export const LIMITS = {
  free:  { label: 'Free',  chip: 'dim',  accounts: 1,        schedules: 2,        runsPerDay: 5,        discord: false },
  full:  { label: 'Full',  chip: 'info', accounts: Infinity, schedules: Infinity, runsPerDay: Infinity, discord: true },
  owner: { label: 'Owner', chip: 'warn', accounts: Infinity, schedules: Infinity, runsPerDay: Infinity, discord: true, admin: true },
};

export function roleOf(plan) {
  return PLAN_NAMES.includes(plan) ? plan : 'free';
}

// Emails in OWNER_EMAILS (comma-separated) become Owner automatically
// whenever they register or sign in.
export function ownerEmails() {
  return String(process.env.OWNER_EMAILS || 'hkaug17@gmail.com')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function ownerName() {
  return String(process.env.OWNER_NAME || 'Haris').trim() || 'Haris';
}

export function syncOwnerRole(db, userId) {
  const u = db.prepare('SELECT email FROM users WHERE id = ?').get(Number(userId));
  if (u && ownerEmails().includes(String(u.email).toLowerCase())) {
    db.prepare("UPDATE users SET plan = 'owner' WHERE id = ?").run(Number(userId));
    db.prepare("UPDATE users SET display_name = ? WHERE id = ? AND (display_name IS NULL OR display_name = '')")
      .run(ownerName(), Number(userId));
    return 'owner';
  }
  return null;
}
