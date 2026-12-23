import { nowIso, addLog } from './db.js';
import { parseHHMM } from './validate.js';

// Computes the next time a schedule should fire, as a Date (local time of the
// server). One-time schedules return their exact run time. Repeating
// schedules pick a random minute inside the start-time window on the next
// allowed day, so automatic sessions do not start at the same minute daily.
export function computeNextRunAt(s, from = new Date()) {
  if (s.type === 'once') {
    return s.run_at ? new Date(s.run_at) : null;
  }
  let start, end;
  try {
    start = parseHHMM(s.time_start);
    end = parseHHMM(s.time_end);
  } catch {
    return null;
  }
  const startMin = start.h * 60 + start.m;
  const endMin = end.h * 60 + end.m;
  if (endMin <= startMin) return null;
  let allowed;
  if (s.type === 'daily') {
    allowed = [0, 1, 2, 3, 4, 5, 6];
  } else {
    try {
      allowed = JSON.parse(s.weekdays || '[]').map(Number);
    } catch {
      allowed = [];
    }
    if (!allowed.length) return null;
  }
  for (let i = 0; i < 8; i++) {
    const day = new Date(from);
    day.setDate(day.getDate() + i);
    if (!allowed.includes(day.getDay())) continue;
    const minute = startMin + Math.floor(Math.random() * (endMin - startMin + 1));
    const t = new Date(day);
    t.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
    if (t.getTime() > from.getTime()) return t;
  }
  return null;
}

export function startScheduler(db) {
  const enqueueFor = (s) => {
    const info = db.prepare(`
      INSERT INTO runs (user_id, account_id, kind, source, schedule_id, status, settings, created_at)
      VALUES (?, ?, ?, 'schedule', ?, 'queued', ?, ?)`)
      .run(Number(s.user_id), Number(s.account_id), s.kind || 'normal', Number(s.id), s.settings, nowIso());
    const runId = Number(info.lastInsertRowid);
    addLog(db, runId, 'info', `Queued by schedule #${s.id}.`);
    return runId;
  };

  const tick = () => {
    try {
      const due = db.prepare(`
        SELECT * FROM schedules
        WHERE active = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`)
        .all(new Date().toISOString());
      for (const s of due) {
        const runId = enqueueFor(s);
        if (s.type === 'once') {
          db.prepare('UPDATE schedules SET next_run_at = NULL, active = 0, last_run_id = ? WHERE id = ?')
            .run(runId, Number(s.id));
        } else {
          const next = computeNextRunAt(s, new Date(Date.now() + 1000));
          db.prepare('UPDATE schedules SET next_run_at = ?, last_run_id = ? WHERE id = ?')
            .run(next ? next.toISOString() : null, runId, Number(s.id));
        }
      }
    } catch (e) {
      console.error('[scheduler] tick failed:', e.message);
    }
  };

  tick();
  setInterval(tick, 20000);
  console.log('[scheduler] started (tick every 20s)');
}
