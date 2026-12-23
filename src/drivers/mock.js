import { buildPlan, cancelError } from './plan.js';

const WORDS = [
  ['gregarious', 'sociable'], ['meticulous', 'very careful'], ['obsolete', 'out of date'],
  ['placate', 'to soothe'], ['austere', 'stern, plain'], ['lucid', 'easy to understand'],
  ['tenacious', 'persistent'], ['frugal', 'thrifty'], ['abate', 'to lessen'],
  ['candid', 'honest'], ['prudent', 'wise and careful'], ['venal', 'open to bribery'],
  ['ephemeral', 'short-lived'], ['paucity', 'a scarcity'], ['laconic', 'using few words'],
];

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
