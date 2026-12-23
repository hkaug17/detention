import { nowIso, addLog } from './db.js';
import { decrypt } from './crypto.js';
import { notifyUser } from './notify.js';
import { runMockSession, runMockAssessment } from './drivers/mock.js';

const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 2));

function setRun(db, id, fields) {
  const keys = Object.keys(fields);
  const sql = `UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => fields[k]), Number(id));
}

export function startRunner(db) {
  // Recover runs left "running" by a previous process.
  db.prepare(`UPDATE runs SET status = 'failed', error = 'Interrupted by server restart.', finished_at = ? WHERE status = 'running'`)
    .run(nowIso());

  const running = new Set();
  const tick = () => {
    while (running.size < CONCURRENCY) {
      const run = db.prepare(`SELECT * FROM runs WHERE status = 'queued' ORDER BY id LIMIT 1`).get();
      if (!run) break;
      running.add(Number(run.id));
      execute(db, run)
        .catch((e) => console.error('[runner] unexpected:', e))
        .finally(() => running.delete(Number(run.id)));
    }
  };

  tick();
  setInterval(tick, 1000);
  console.log(`[runner] started (concurrency ${CONCURRENCY})`);
}

async function execute(db, run) {
  const runId = Number(run.id);
  const emit = (level, message) => addLog(db, runId, level, message);
  const shouldCancel = () => {
    const row = db.prepare('SELECT cancel_requested, status FROM runs WHERE id = ?').get(runId);
    return !row || row.cancel_requested === 1 || row.status === 'canceled';
  };
  const progress = (p) => db.prepare('UPDATE runs SET progress = ? WHERE id = ?').run(JSON.stringify(p), runId);

  try {
    setRun(db, runId, { status: 'running', started_at: nowIso() });
    const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(run.account_id));
    if (!account) throw new Error('The linked account for this run no longer exists.');
    if (account.status === 'needs_reconnect') throw new Error('Membean session expired. Reconnect your account.');

    let password;
    try {
      password = decrypt(account.password_enc);
    } catch {
      throw new Error('Could not decrypt the stored password (check DETENTION_SECRET).');
    }

    const settings = JSON.parse(run.settings);
    let driverName = 'simulator';
    const isAssessment = run.kind === 'assessment';
    let driver = isAssessment ? runMockAssessment : runMockSession;
    if (String(process.env.DETENTION_REAL_DRIVER || '') === '1') {
      try {
        const live = await import('./drivers/membean.js');
        driver = isAssessment ? live.runRealAssessment : live.runRealSession;
        driverName = 'live';
      } catch (e) {
        emit('warn', `Live Membean driver unavailable (${e.message}). Falling back to the simulator.`);
      }
    }
    setRun(db, runId, { simulated: driverName === 'simulator' ? 1 : 0 });
    if (driverName === 'simulator') {
      emit('info', 'Using the built-in simulator (set DETENTION_REAL_DRIVER=1 with Playwright installed for live runs).');
    }

    if (isAssessment) {
      notifyUser(db, run.user_id, `?? Detention started an assessment run${run.source === 'schedule' ? ' (scheduled)' : ''}.`);
    } else {
      notifyUser(db, run.user_id, `?? Detention started a ${settings.duration}-minute Membean session${run.source === 'schedule' ? ' (scheduled)' : ''}.`);
    }

    const result = await driver({
      settings,
      account: { ...account, password },
      emit,
      shouldCancel,
      progress,
      timeScale: Math.max(1, Number(process.env.MOCK_TIME_SCALE || 30)),
    });

    if (shouldCancel()) throw Object.assign(new Error('canceled'), { cancel: true });

    setRun(db, runId, { status: 'completed', finished_at: nowIso(), result: JSON.stringify(result), progress: null });
    if (isAssessment) {
      const msg = result.submitted
        ? `Assessment submitted: ${result.correct}/${result.total} (${result.score}%), target ${result.target}%.`
        : 'Assessment answers listed - nothing was submitted.';
      emit('success', msg);
      notifyUser(db, run.user_id, `? Detention: ${msg}`);
    } else {
      emit('success', `Session accuracy: ${result.correct} of ${result.total} correct (${result.accuracy}%); target ${result.target}%.`);
      notifyUser(db, run.user_id, `? Detention finished: ${result.correct}/${result.total} (${result.accuracy}%) - target was ${result.target}%.`);
    }
  } catch (e) {
    if (e.cancel || shouldCancel()) {
      emit('info', 'Session canceled.');
      setRun(db, runId, { status: 'canceled', finished_at: nowIso(), progress: null });
      notifyUser(db, run.user_id, '?? Detention session canceled.');
    } else {
      const msg = e.message || String(e);
      emit('error', msg);
      setRun(db, runId, { status: 'failed', finished_at: nowIso(), error: msg, progress: null });
      notifyUser(db, run.user_id, `? Detention session failed: ${msg}`);
    }
  }
}
