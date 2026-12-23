import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ownerEmails } from './plans.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '..', 'data');

export const nowIso = () => new Date().toISOString();

export function initDb() {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'detention.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      plan TEXT NOT NULL DEFAULT 'founding',
      discord_webhook TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL,
      password_enc TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready',
      last_error TEXT,
      in_use INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'normal',
      source TEXT NOT NULL DEFAULT 'manual',
      schedule_id INTEGER,
      status TEXT NOT NULL DEFAULT 'queued',
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      simulated INTEGER NOT NULL DEFAULT 1,
      settings TEXT NOT NULL,
      progress TEXT,
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      level TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      ts TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'normal',
      type TEXT NOT NULL,
      run_at TEXT,
      weekdays TEXT,
      time_start TEXT,
      time_end TEXT,
      next_run_at TEXT,
      last_run_id INTEGER,
      last_error TEXT,
      settings TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, id);
    CREATE INDEX IF NOT EXISTS idx_logs_run ON run_logs(run_id, id);
  `);
  try { db.exec('ALTER TABLE users ADD COLUMN display_name TEXT'); } catch {}
  for (const col of [
    'api_token TEXT',
    'stripe_customer_id TEXT',
    'stripe_subscription_id TEXT',
    'stripe_plan TEXT',
    'stripe_status TEXT',
    'stripe_period_end TEXT',
  ]) {
    try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch {}
  }
  // Normalize legacy plan values and grant Owner to OWNER_EMAILS.
  const owners = ownerEmails();
  if (owners.length) {
    db.prepare(`UPDATE users SET plan = 'owner' WHERE lower(email) IN (${owners.map(() => '?').join(', ')})`)
      .run(...owners);
    const ownerName = String(process.env.OWNER_NAME || 'Haris').trim() || 'Haris';
    db.prepare(`UPDATE users SET display_name = ? WHERE lower(email) IN (${owners.map(() => '?').join(', ')}) AND (display_name IS NULL OR display_name = '')`)
      .run(ownerName, ...owners);
  }
  db.prepare(`UPDATE users SET plan = 'free' WHERE plan NOT IN ('free', 'full', 'owner')`).run();
  return db;
}

export function addLog(db, runId, level, message) {
  db.prepare('INSERT INTO run_logs (run_id, level, message, ts) VALUES (?, ?, ?, ?)')
    .run(Number(runId), level, String(message).slice(0, 500), nowIso());
}
