import { buildPlan, cancelError } from './plan.js';
import { WORDS } from './vocab.js';
import {
  getSimAssessment,
  listSimAssessments,
  markSimStarted,
  markSimSubmitted,
} from './simstate.js';

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const rand = (lo, hi) => lo + Math.random() * (hi - lo);

// Simulator: behaves like the live driver (same logs, same result shape) but
// against an imaginary Membean. MOCK_TIME_SCALE speeds it up for demos.
export async function runMockSession(ctx) {
  const { settings, account, emit, shouldCancel, progress, timeScale } = ctx;
  const wait = async (simSeconds) => {
    let left = (simSeconds * 1000) / Math.max(1, timeScale);
    while (left > 0) {
      if (shouldCancel()) throw cancelError();
      const step = Math.min(250, left);
      await new Promise((r) => setTimeout(r, step));
      left -= step;
    }
  };

  emit('info', `Signed in to Membean as ${account.username}.`);

  let duration = settings.duration;
  if (Math.random() < 0.08) {
    const offered = [5, 10, 15, 20, 25, 30, 35, 45, 60];
    const lower = [...offered].reverse().find((x) => x < duration);
    const higher = offered.find((x) => x > duration);
    const alt = lower ?? higher;
    if (alt && alt !== duration) {
      emit('warn', `Membean offered no ${duration}-minute session; started the ${alt}-minute session instead.`);
      duration = alt;
    }
  }
  emit('info', `Starting the ${duration}-minute training session.`);

  const plan = buildPlan(settings, duration);
  let correct = 0;
  const total = plan.total;

  for (let i = 1; i <= total; i++) {
    if (shouldCancel()) throw cancelError();
    await wait(rand(settings.qdMin, settings.qdMax));
    if (i % 4 === 2) {
      const [w, def] = pick(WORDS);
      emit('info', `Opened new-word page: "${w}" (${def}).`);
      await wait(rand(settings.ldMin, settings.ldMax));
    } else if (i % 9 === 5) {
      const [w] = pick(WORDS);
      emit('info', `Completed restudy page: "${w}".`);
    }
    const miss = plan.missSet.has(i - 1);
    const [w] = pick(WORDS);
    if (miss) {
      emit('info', `Answered question ${i} incorrectly on purpose (target ${plan.target}%).`);
    } else {
      correct++;
      emit('info', `Answered question ${i} correctly - "${w}".`);
    }
    progress({ answered: i, total, correct, phase: 'training' });
  }

  emit('success', `Training complete. ${duration} minutes recorded.`);
  const accuracy = total ? Math.round((correct / total) * 100) : 0;
  return { mode: 'simulator', minutes: duration, target: plan.target, correct, total, accuracy };
}

const fmtClock = (sec) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// Simulator assessments. "answers" lists the answers and never submits;
// backend/controlled answer everything, then submit at the planned moment.
export async function runMockAssessment(ctx) {
  const { settings, account, emit, shouldCancel, progress, timeScale } = ctx;
  const wait = async (simSeconds) => {
    let left = (simSeconds * 1000) / Math.max(1, timeScale);
    while (left > 0) {
      if (shouldCancel()) throw cancelError();
      const step = Math.min(250, left);
      await new Promise((r) => setTimeout(r, step));
      left -= step;
    }
  };

  emit('info', `Signed in to Membean as ${account.username}.`);
  let assessment;
  if (settings.assessmentId === 'all') {
    const open = listSimAssessments(account.username, timeScale).filter((a) => a.status === 'open');
    if (!open.length) throw new Error('No open Membean assessments were available at run time.');
    assessment = open[0];
    emit('info', `"All open" picked ${assessment.name} (first in the list).`);
  } else {
    assessment = getSimAssessment(account.username, settings.assessmentId);
    if (!assessment) throw new Error('That assessment could not be found for this account.');
    if (assessment.status === 'submitted') throw new Error(`${assessment.name} was already submitted.`);
    if (assessment.status === 'timedout') throw new Error(`${assessment.name} timed out. Ask your teacher to reopen it.`);
  }

  markSimStarted(account.username, assessment.id, Date.now());
  assessment = getSimAssessment(account.username, assessment.id);
  const remaining = assessment.timeLimit - ((Date.now() - assessment.openedAt) / 1000) * timeScale;
  if (remaining < 45) {
    throw new Error(`Only ${fmtClock(remaining)} is left on the attempt - Detention needs at least 45 seconds so the timer is not burned.`);
  }
  emit('info', `Opened ${assessment.name}. Countdown is running - ${fmtClock(remaining)} left.`);
  const questions = assessment.questions;
  const total = questions.length;

  if (settings.mode === 'answers') {
    const answers = questions.map((q, i) => {
      emit('info', `Q${i + 1}: ${q.prompt} -> ${q.correct}`);
      return { n: i + 1, prompt: q.prompt, answer: q.correct };
    });
    emit('success', `Listed all ${total} answers. Nothing was submitted - the attempt stays open.`);
    return { mode: 'answers', assessmentName: assessment.name, submitted: false, answers, total };
  }

  const target = Math.round(settings.targetScore);
  let misses = 0;
  if (target < 100) {
    const cap = Math.floor(total / 2);
    let bestM = 0;
    let bestDiff = Infinity;
    for (let m = 0; m <= cap; m++) {
      const diff = Math.abs(((total - m) / total) * 100 - target);
      if (diff < bestDiff) { bestDiff = diff; bestM = m; }
    }
    misses = bestM;
  }
  const order = [...Array(total).keys()];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const missSet = new Set(order.slice(0, misses));

  let submitDelay = settings.timing === 'auto'
    ? remaining * (0.2 + Math.random() * 0.4)
    : rand(settings.timingMin, settings.timingMax);
  submitDelay = Math.max(submitDelay, total * 2.25 + 5);
  if (submitDelay > remaining - 15) {
    throw new Error(`Not enough time left to answer ${total} questions and submit cleanly (${fmtClock(remaining)} left).`);
  }
  const startedAt = Date.now();
  const submitAtReal = startedAt + (submitDelay / timeScale) * 1000;
  const snap = (answered, phase) => progress({
    kind: 'assessment', phase, answered, total,
    openedAt: assessment.openedAt, timeLimit: assessment.timeLimit,
    timeScale, submitAtReal,
  });

  let correct = 0;
  for (let i = 1; i <= total; i++) {
    if (shouldCancel()) throw cancelError();
    await wait(rand(1.5, 3));
    const q = questions[i - 1];
    if (missSet.has(i - 1)) {
      const wrong = q.choices.filter((c) => c !== q.correct);
      emit('info', `Q${i}: answered "${wrong.length ? pick(wrong) : q.correct}" - planned miss (target ${target}%).`);
    } else {
      correct++;
      emit('info', `Q${i}: answered correctly - "${q.correct}".`);
    }
    snap(i, 'answering');
  }

  emit('info', `All ${total} questions answered (${correct} correct). Waiting for the submit moment...`);
  snap(total, 'waiting');
  while (Date.now() < submitAtReal) {
    if (shouldCancel()) throw cancelError();
    await new Promise((r) => setTimeout(r, Math.min(250, submitAtReal - Date.now())));
  }

  const score = Math.round(((total - misses) / total) * 100);
  const fresh = getSimAssessment(account.username, assessment.id);
  if (fresh.status === 'submitted') {
    emit('warn', 'Another run submitted this assessment while this one waited - leaving it as is.');
    return { mode: settings.mode, assessmentName: assessment.name, submitted: false, correct, total, target };
  }
  markSimSubmitted(account.username, assessment.id, score);
  const submittedAfterSec = Math.round(((Date.now() - startedAt) / 1000) * timeScale);
  emit('success', `Submitted ${assessment.name}. Score: ${correct}/${total} (${score}%) - target ${target}%.`);
  return {
    mode: settings.mode,
    assessmentName: assessment.name,
    submitted: true,
    score,
    correct,
    total,
    target,
    submittedAfterSec,
  };
}
