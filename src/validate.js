export const DURATIONS = [5, 10, 15, 20, 25, 30, 35, 45, 60];

function num(v, lo, hi, name) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    throw new Error(`${name} must be between ${lo} and ${hi}.`);
  }
  return n;
}

export function parseSettings(b = {}) {
  const out = {};
  out.duration = num(b.duration, 5, 60, 'Session length');
  if (!DURATIONS.includes(out.duration)) {
    throw new Error(`Session length must be one of: ${DURATIONS.join(', ')} minutes.`);
  }
  out.accMin = Math.round(num(b.accMin, 50, 100, 'Min accuracy'));
  out.accMax = Math.round(num(b.accMax, 50, 100, 'Max accuracy'));
  if (out.accMin > out.accMax) throw new Error('Min accuracy must be at most max accuracy.');
  out.qdMin = num(b.qdMin, 0, 20, 'Question delay');
  out.qdMax = num(b.qdMax, 0, 20, 'Question delay');
  if (out.qdMin > out.qdMax) throw new Error('Question delay min must be at most its max.');
  out.ldMin = Math.round(num(b.ldMin, 0, 240, 'Learning-page delay'));
  out.ldMax = Math.round(num(b.ldMax, 0, 240, 'Learning-page delay'));
  if (out.ldMin > out.ldMax) throw new Error('Learning-page delay min must be at most its max.');
  out.learnMode = String(b.learnMode || 'normal') === 'minimized' ? 'minimized' : 'normal';
  return out;
}

export function parseHHMM(v) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v || ''));
  if (!m) throw new Error('Times must be in HH:MM format.');
  return { h: Number(m[1]), m: Number(m[2]) };
}

export function parseAssessmentRun(b = {}) {
  const out = {};
  out.mode = String(b.mode || '');
  if (!['answers', 'controlled', 'backend'].includes(out.mode)) {
    throw new Error('Assessment mode must be answers, controlled, or backend.');
  }
  const id = String(b.assessmentId || '').trim();
  if (!id) throw new Error('Pick an assessment (or "all").');
  out.assessmentId = id;
  out.targetScore = Math.round(num(b.targetScore, 50, 100, 'Target score'));
  out.timing = String(b.timing || 'auto');
  if (out.timing === 'range') {
    out.timingMin = Math.round(num(b.timingMin, 30, 7200, 'Submit-after min'));
    out.timingMax = Math.round(num(b.timingMax, 30, 7200, 'Submit-after max'));
    if (out.timingMin > out.timingMax) throw new Error('Submit-after min must be at most its max.');
  } else if (out.timing !== 'auto') {
    throw new Error('Submit timing must be auto or a custom range.');
  }
  return out;
}

// Scheduled assessments always run unattended (backend mode).
export function parseAssessmentSchedule(b = {}) {
  if (!b.confirm) throw new Error('Confirm that scheduled assessments run unattended and submit on their own.');
  const run = parseAssessmentRun({ ...b, mode: 'backend', timing: 'auto' });
  return { mode: run.mode, assessmentId: run.assessmentId, targetScore: run.targetScore, timing: 'auto' };
}
