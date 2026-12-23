// Shared session planning: pick a target accuracy inside the user's range and
// pre-decide which questions to miss, so the final score lands in the range.
export function buildPlan(settings, duration) {
  const target = settings.accMin + Math.floor(Math.random() * (settings.accMax - settings.accMin + 1));
  const avgQuestion = (settings.qdMin + settings.qdMax) / 2 + 6;
  const avgLearn = (settings.ldMin + settings.ldMax) / 2;
  const perQuestion = avgQuestion + avgLearn / 4;
  const total = Math.max(6, Math.min(220, Math.round((duration * 60) / perQuestion)));
  let misses = target >= 100 ? 0 : Math.round(total * (1 - target / 100));
  misses = Math.min(misses, Math.floor(total / 3), total - 1);
  misses = Math.max(misses, 0);
  const idx = [...Array(total).keys()];
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return { target, total, missSet: new Set(idx.slice(0, misses)) };
}

export function cancelError() {
  const e = new Error('canceled');
  e.cancel = true;
  return e;
}
