// Live Membean driver (experimental scaffold).
// Requires:  npm i playwright && npx playwright install chromium
// Then set DETENTION_REAL_DRIVER=1 in .env and restart.
//
// Membean has no public API and its markup is not documented, so the
// selectors below are a best-effort starting point: verify/adjust them
// against a real account before relying on this driver.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, cancelError } from './plan.js';
import { aiAnswer, aiConfigured, flushBank, lookupAnswer, recordAnswer } from './answers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE = 'https://www.membean.com';

const SEL = {
  username: 'input[name="username"], input#username',
  password: 'input[name="password"], input#password, input[type="password"]',
  submit: 'button[type="submit"], input[type="submit"]',
  durationButton: (m) => `button:has-text("${m} min"), a:has-text("${m} min")`,
  questionText: '.question, [class*="question"]',
  choice: '.answer-option, .choice, [class*="answer"], label',
  stop: 'button:has-text("Stop"), a:has-text("Stop"), button:has-text("End"), a:has-text("End")',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function signIn(browser, account, emit) {
  const page = await browser.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.fill(SEL.username, account.username);
  await page.fill(SEL.password, account.password);
  await page.click(SEL.submit);
  await page.waitForLoadState('domcontentloaded');
  await sleep(2500);
  if (/\/login/.test(new URL(page.url()).pathname)) {
    throw new Error('Membean rejected the login. Reconnect the account with the current password.');
  }
  emit(`Signed in to Membean as ${account.username}.`);
  return page;
}

async function humanPause(ctx, seconds) {
  let left = seconds * 1000;
  while (left > 0) {
    if (ctx.shouldCancel()) throw cancelError();
    const step = Math.min(400, left);
    await sleep(step);
    left -= step;
  }
}

export async function runRealSession(ctx) {
  const { settings, account, emit, shouldCancel, progress } = ctx;
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('Playwright is not installed. Run: npm i playwright && npx playwright install chromium');
  }

  emit('info', 'Launching headless browser...');
  const browser = await chromium.launch({ headless: true });
  let correct = 0;
  let answered = 0;
  let duration = settings.duration;

  try {
    const page = await signIn(browser, account, (m) => emit('info', m));

    await page.goto(`${BASE}/sessions/new`, { waitUntil: 'domcontentloaded' });
    const btn = page.locator(SEL.durationButton(duration)).first();
    if ((await btn.count()) === 0) {
      const all = [5, 10, 15, 20, 25, 30, 35, 45, 60];
      const lower = [...all].reverse().find((x) => x < duration);
      const higher = all.find((x) => x > duration);
      const alt = lower ?? higher;
      if (!alt) throw new Error('Membean did not offer any session length for this account.');
      emit('warn', `Membean offered no ${duration}-minute session; started the ${alt}-minute session instead.`);
      duration = alt;
      await page.locator(SEL.durationButton(duration)).first().click();
    } else {
      await btn.click();
    }
    emit('info', `Starting the ${duration}-minute training session.`);

    const plan = buildPlan(settings, duration);
    const total = plan.total;

    while (answered < total) {
      if (shouldCancel()) throw cancelError();
      const question = page.locator(SEL.questionText).first();
      if ((await question.count()) === 0) {
        // Learning page or transition screen: dwell like a student would.
        await humanPause(ctx, Math.max(settings.ldMin, Math.min(settings.ldMax, 20)));
        continue;
      }
      const qText = (await question.innerText().catch(() => '')).slice(0, 100).replace(/\s+/g, ' ');
      await humanPause(ctx, settings.qdMin + Math.random() * (settings.qdMax - settings.qdMin));
      const choices = page.locator(SEL.choice);
      const n = await choices.count();
      if (n === 0) {
        emit('warn', 'Could not find answer choices; stopping the session early.');
        break;
      }
      const miss = plan.missSet.has(answered);
      const optionTexts = [];
      for (let i = 0; i < n; i++) {
        optionTexts.push((await choices.nth(i).innerText().catch(() => '')).trim());
      }
      let correctIndex = -1;
      const banked = lookupAnswer(qText);
      if (banked) correctIndex = optionTexts.findIndex((t) => t.toLowerCase().includes(banked.toLowerCase()));
      if (correctIndex === -1 && aiConfigured()) {
        const aiPick = await aiAnswer(qText, optionTexts);
        if (aiPick) {
          correctIndex = optionTexts.findIndex((t) => t.toLowerCase().includes(aiPick.toLowerCase()));
          if (correctIndex !== -1) emit('info', 'Used the AI fallback for this question.');
        }
      }
      let index;
      if (miss) {
        const wrong = [...Array(n).keys()].filter((i) => i !== correctIndex);
        index = wrong.length ? wrong[Math.floor(Math.random() * wrong.length)] : 0;
      } else {
        correct++;
        index = correctIndex >= 0 ? correctIndex : 0;
      }
      await choices.nth(index).click().catch(() => {});
      // Learn: if the page shows the answer was right, bank it for next time.
      if (!miss && correctIndex === -1 && optionTexts[index]) {
        await sleep(1200);
        const tail = (await page.locator('body').innerText().catch(() => '')).slice(-400).toLowerCase();
        if (tail.includes('correct')) recordAnswer(qText, optionTexts[index]);
      }
      answered++;
      progress({ answered, total, correct, phase: 'training' });
      emit('info', `Answered question ${answered} ${miss ? 'incorrectly on purpose' : `correctly - "${qText}"`}.`);
      await humanPause(ctx, 2 + Math.random() * 4);
    }

    const stop = page.locator(SEL.stop).first();
    if ((await stop.count()) > 0) await stop.click().catch(() => {});
    flushBank();
    emit('success', `Training complete. ${duration} minutes recorded.`);
    const accuracy = answered ? Math.round((correct / answered) * 100) : 0;
    return { mode: 'live', minutes: duration, target: plan.target, correct, total: answered, accuracy };
  } catch (e) {
    try {
      const ctxPage = (await browser.contexts())[0]?.pages()[0];
      if (ctxPage) await ctxPage.screenshot({ path: path.join(__dirname, '..', '..', 'data', 'last-error.png') }).catch(() => {});
    } catch {}
    throw e;
  } finally {
    await browser.close().catch(() => {});
  }
}

// Best-effort scrape of Membean's assessment list. The selectors are a guess
// until they are verified against a real account with an open assessment.
export async function listRealAssessments(ctx = {}) {
  const { account, emit = () => {} } = ctx;
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('Playwright is not installed. Run: npm i playwright && npx playwright install chromium');
  }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await signIn(browser, account, (m) => emit('info', m));
    await page.goto(`${BASE}/assessments`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(1500);
    const rows = page.locator('[class*="assessment"]');
    const n = await rows.count();
    const out = [];
    for (let i = 0; i < Math.min(n, 25); i++) {
      const text = (await rows.nth(i).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text) out.push({ id: `live-${i}`, name: text.slice(0, 120), questionCount: null, status: 'open' });
    }
    return out;
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function runRealAssessment() {
  throw new Error('Live-driver assessment automation is scaffolded but not verified yet. Leave the simulator on (unset DETENTION_REAL_DRIVER) to use assessment sessions.');
}
