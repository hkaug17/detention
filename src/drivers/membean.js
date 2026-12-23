// Live Membean driver.
// Two modes:
//  - Own browser (default): launches headless Chromium and signs in with the
//    stored account credentials.
//  - CDP mode (DETENTION_CDP_URL, e.g. http://127.0.0.1:9222): attaches to the
//    user's real browser and reuses its existing Membean session - no login.
// Answers: StudyOutlaws solver (STUDYOUTLAWS_TOKEN, the same signed API their
// extension uses) -> local answer bank -> AI fallback -> educated random.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, cancelError } from './plan.js';
import { aiAnswer, aiConfigured, flushBank, lookupAnswer, recordAnswer } from './answers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE = 'https://membean.com';

const SEL = {
  username: 'input[name="username"], input#username',
  password: 'input[name="password"], input#password, input[type="password"]',
  submit: 'button[type="submit"], input[type="submit"]',
  durationInput: (m) => `input[id="${m}_min_"]`,
  done: '#done-btn',
};

// StudyOutlaws solve API (same endpoint/signature their extension uses).
const SOLVE_URL = 'https://studyoutlaws.com/api/cheats/membean/solve';
const SOLVE_KEY = Buffer.from([0x6d, 0x42, 0x6e, 0x5f, 0x39, 0x78, 0x4b, 0x70, 0x51, 0x32, 0x76, 0x4c]);

function solveSignature(html, action) {
  const body = html || '';
  const p = body.length;
  const s = body.slice(-12) + body.slice(0, 8);
  const c = String.fromCharCode((p % 26) + 97);
  const msg = p.toString(36) + c + action.charAt(0) + s + action.length;
  return crypto.createHmac('sha256', SOLVE_KEY).update(msg).digest('hex').slice(0, 20);
}

async function solveStudyOutlaws(html, action) {
  const token = String(process.env.STUDYOUTLAWS_TOKEN || '').trim();
  if (!token || !html) return null;
  try {
    const res = await fetch(SOLVE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ html, action, _v: solveSignature(html, action) }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.success ? String(data.result ?? '').trim() || null : null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();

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

// Attach to the user's running browser over CDP and reuse its session.
async function acquirePage(emit) {
  const cdp = String(process.env.DETENTION_CDP_URL || '').trim();
  const { chromium } = await import('playwright');
  if (cdp) {
    const browser = await chromium.connectOverCDP(cdp);
    const context = browser.contexts()[0];
    let page = context.pages().find((p) => /(^|\.)membean\.com/.test(new URL(p.url()).host));
    if (!page) page = await context.newPage();
    const url = page.url();
    if (!/membean\.com/.test(url) || /\/login/.test(new URL(url).pathname)) {
      await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (/\/login/.test(new URL(page.url()).pathname)) {
        throw new Error('The CDP browser is not signed in to Membean. Sign in there once, then retry.');
      }
    }
    emit('info', 'Attached to your browser over CDP (reusing your Membean session).');
    return { browser, page, owned: false };
  }
  const browser = await chromium.launch({ headless: true });
  return { browser, page: null, owned: true };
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

// What kind of screen is Membean showing right now?
async function questionState(page) {
  return page.evaluate(() => {
    const q = document.querySelector('h3.question');
    const learn = document.getElementById('context-paragraph');
    const write = document.getElementById('answer-box');
    const mc = document.getElementById('choice-section');
    if (learn) return { kind: 'learning', text: (q ? q.textContent : '').trim() };
    if (write) return { kind: 'writing', text: (q ? q.textContent : '').trim() };
    if (mc) {
      return {
        kind: 'multiple_choice',
        text: (q ? q.textContent : '').trim(),
        html: (document.getElementById('section1') || {}).innerHTML ||
          ((q ? q.outerHTML : '') + mc.outerHTML),
        choices: [...mc.querySelectorAll('li.choice')].map((el) => ({
          dv: el.getAttribute('data-value'),
          text: (el.textContent || '').trim().replace(/\s+/g, ' '),
          disabled: el.classList.contains('disabled'),
        })),
      };
    }
    if (/take a break|time is up|session (is )?(complete|over|ended)/i.test(document.body.innerText)) {
      return { kind: 'done', text: '' };
    }
    return null;
  });
}

async function waitForQuestion(page, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const state = await questionState(page);
    if (state) return state;
    await sleep(500);
  }
  return null;
}

// Dismiss Membean's "unanswered quiz" dialog if it popped up.
async function dismissUnansweredDialog(page) {
  await page.evaluate(() => {
    const dialog = [...document.querySelectorAll('.ui-dialog')]
      .find((d) => /unanswered quiz/i.test(d.textContent || '') && d.getClientRects().length > 0);
    if (!dialog) return;
    const ok = [...dialog.querySelectorAll('button')]
      .find((b) => (b.textContent || '').trim().toLowerCase() === 'ok');
    if (ok) ok.click();
  }).catch(() => {});
}

// Learning pages: Membean marks the right choice with li.choice.answer.
async function answerLearning(page, ctx, settings, emit) {
  await dismissUnansweredDialog(page);
  const ans = page.locator('li.choice.answer').first();
  if ((await ans.count()) === 0 || !(await ans.isVisible().catch(() => false))) return false;
  await humanPause(ctx, Math.min(settings.ldMax, Math.max(settings.ldMin, 3)));
  await ans.click().catch(() => {});
  // Walk past the explanation with the Next button until the page changes.
  for (let i = 0; i < 6; i++) {
    await sleep(900);
    if (ctx.shouldCancel()) throw cancelError();
    if (!(await page.locator('#context-paragraph').count())) return true;
    const next = page.locator('#next-btn, button.next, .next-btn, #next-button').first();
    if ((await next.count()) > 0 && (await next.isVisible().catch(() => false))) {
      await next.click().catch(() => {});
    }
  }
  return true;
}

// Writing questions: type the word, submit, and tap Next if it shows up.
async function answerWriting(page, word, ctx, emit) {
  const input = page.locator('#answer-box input:not([type]), #answer-box input[type="text"], #answer-box input[type="search"], #answer-box textarea').first();
  if ((await input.count()) === 0) return false;
  await input.click().catch(() => {});
  await input.pressSequentially(word, { delay: 60 + Math.random() * 70 });
  await sleep(300);
  const submitted = await page.evaluate(() => {
    const box = document.getElementById('answer-box');
    const usable = (b) => b && b.isConnected && !b.disabled && b.getAttribute('aria-disabled') !== 'true' &&
      b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden' &&
      !/stop|done|finish|end.session|exit|logout/i.test(`${b.id} ${b.textContent || ''} ${b.value || ''}`);
    const sel = 'button[type="submit"], input[type="submit"], #answer-btn, .submit-btn, button.btn-primary';
    const inBox = [...box.querySelectorAll(sel)].find(usable);
    if (inBox) { inBox.click(); return true; }
    const field = box.querySelector('input, textarea');
    const form = field && field.form;
    if (form) {
      const inForm = [...form.querySelectorAll(sel)].find(usable);
      if (inForm) { inForm.click(); return true; }
      if (typeof form.requestSubmit === 'function') { form.requestSubmit(); return true; }
    }
    return false;
  }).catch(() => false);
  if (!submitted) await page.keyboard.press('Enter').catch(() => {});
  for (let i = 0; i < 5; i++) {
    await sleep(700);
    if (ctx.shouldCancel()) throw cancelError();
    if (!(await page.locator('#answer-box').count())) return true;
    const next = page.locator('#next-btn, button.next, .next-btn, #next-button').first();
    if ((await next.count()) > 0 && (await next.isVisible().catch(() => false))) {
      await next.click().catch(() => {});
    }
  }
  return true;
}

// Multiple choice: resolve the correct choice, click it, and read the verdict.
async function answerMultipleChoice(page, state, settings, plan, answered, emit) {
  let { choices, html, text: qRaw } = state;
  // The choices can render before h3.question has text - wait for it briefly.
  for (let i = 0; i < 4 && !qRaw; i++) {
    await sleep(600);
    const fresh = await questionState(page);
    if (fresh && fresh.kind === 'multiple_choice' && fresh.text) {
      choices = fresh.choices;
      html = fresh.html;
      qRaw = fresh.text;
    }
  }
  const texts = choices.map((c) => c.text);
  const qText = qRaw.slice(0, 100).replace(/\s+/g, ' ');
  let answerText = lookupAnswer(qText);
  let source = answerText ? 'bank' : null;
  if (!answerText) {
    const solved = await solveStudyOutlaws(html, 'auto_answer');
    if (solved) {
      answerText = solved;
      source = 'solver';
    }
  }
  if (!answerText && aiConfigured()) {
    const ai = await aiAnswer(qText, texts);
    if (ai) {
      answerText = ai;
      source = 'ai';
    }
  }
  let index = -1;
  if (answerText) {
    index = choices.findIndex((c) => c.dv !== null && c.dv !== '' && String(c.dv) === String(answerText));
    if (index === -1) index = choices.findIndex((c) => norm(c.text) === norm(answerText));
    if (index === -1) {
      const matches = choices
        .map((c, i) => ({ c, i }))
        .filter(({ c }) => c.text && (norm(c.text).includes(norm(answerText)) || norm(answerText).includes(norm(c.text))));
      if (matches.length === 1) index = matches[0].i;
    }
  }
  const notSure = (el) => el.id === 'notsure' || norm(el.text) === "i'm not sure" || norm(el.text) === 'i\u2019m not sure';
  const viable = choices.map((c, i) => ({ c, i })).filter(({ c }) => !c.disabled && !notSure(c));
  if (!viable.length) return false;
  const miss = plan.missSet.has(answered);
  let pick;
  if (miss) {
    const wrong = viable.filter(({ i }) => i !== index);
    pick = wrong.length ? wrong[Math.floor(Math.random() * wrong.length)].i : viable[0].i;
  } else {
    pick = index >= 0 ? index : viable[Math.floor(Math.random() * viable.length)].i;
    if (index === -1) emit(`No answer source for "${qText}"; picking a choice at random.`);
  }
  const target = page.locator('#choice-section li.choice').nth(pick);
  await target.click().catch(() => {});
  // Verdict: Membean flags h1.correct / h1.incorrect; otherwise the page moves on.
  let verdict = 'none';
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    await sleep(300);
    verdict = await page.evaluate(() => {
      const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      if ([...document.querySelectorAll('h1.incorrect')].some(vis)) return 'incorrect';
      if ([...document.querySelectorAll('h1.correct')].some(vis)) return 'correct';
      return document.getElementById('choice-section') ? 'pending' : 'advanced';
    }).catch(() => 'pending');
    if (verdict !== 'pending') break;
  }
  if (verdict === 'correct' && source !== 'bank' && choices[pick] && !notSure(choices[pick])) {
    recordAnswer(qText, choices[pick].text);
  }
  if (source === 'solver') emit(`Solved via StudyOutlaws: "${qText}"`);
  if (verdict === 'incorrect') emit(`Answered wrong on purpose: "${qText}"`);
  return true;
}

export async function runRealSession(ctx) {
  const { settings, account, emit, shouldCancel, progress } = ctx;
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('Playwright is not installed. Run: npm i playwright && npx playwright install chromium');
  }

  emit('info', 'Launching browser...');
  let browser;
  let page;
  let owned = true;
  let correct = 0;
  let answered = 0;
  let duration = settings.duration;

  try {
    const got = await acquirePage(emit);
    browser = got.browser;
    page = got.page;
    owned = got.owned;
    if (!page) page = await signIn(browser, account, (m) => emit('info', m));

    // Start a new session unless one is already live on this tab.
    const pre = await questionState(page);
    if (!pre || pre.kind === 'done') {
      if (pre && pre.kind === 'done') {
        // A finished session still lingers on the tab - exit it properly first.
        const stop = page.locator('#Click_me_to_stop').first();
        if ((await stop.count()) > 0) {
          await stop.click().catch(() => {});
          await sleep(2500);
        }
      }
      await page.goto(`${BASE}/training_sessions/new`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(2000);
      const btn = page.locator(SEL.durationInput(duration)).first();
      if ((await btn.count()) === 0) {
        const all = [5, 10, 15, 20, 25, 30, 35, 45, 60];
        const lower = [...all].reverse().find((x) => x < duration);
        const higher = all.find((x) => x > duration);
        const alt = lower ?? higher;
        if (!alt) throw new Error('Membean did not offer any session length for this account.');
        emit('warn', `Membean offered no ${duration}-minute session; started the ${alt}-minute session instead.`);
        duration = alt;
        await page.locator(SEL.durationInput(alt)).first().click();
      } else {
        await btn.click();
      }
      emit('info', `Starting the ${duration}-minute training session.`);
      if (!(await waitForQuestion(page, 30000))) {
        throw new Error('The training session did not load a question in time.');
      }
    }

    const plan = buildPlan(settings, duration);
    const total = plan.total;

    while (answered < total) {
      if (shouldCancel()) throw cancelError();
      const state = await questionState(page);
      if (!state) {
        if (!/training_sessions\/[0-9]+/.test(new URL(page.url()).pathname)) {
          emit('warn', 'Membean ended the session (time up) before the full plan ran.');
          break;
        }
        await dismissUnansweredDialog(page);
        await humanPause(ctx, Math.max(2, Math.min(settings.ldMax, 8)));
        continue;
      }
      if (state.kind === 'done') {
        emit('warn', 'Membean ended the session (time up) before the full plan ran.');
        const stop = page.locator('#Click_me_to_stop').first();
        if ((await stop.count()) > 0) {
          await stop.click().catch(() => {});
          await sleep(2500);
        }
        break;
      }
      if (state.kind === 'learning') {
        const ok = await answerLearning(page, ctx, settings, emit);
        if (ok) {
          correct++;
          answered++;
          progress({ answered, total, correct, phase: 'training' });
          emit('info', `Learning page answered (marked choice). ${answered}/${total}`);
        }
        continue;
      }
      await humanPause(ctx, settings.qdMin + Math.random() * (settings.qdMax - settings.qdMin));
      let ok = false;
      if (state.kind === 'writing') {
        let word = lookupAnswer(state.text.slice(0, 100).replace(/\s+/g, ' '));
        if (!word) {
          const html = await page.evaluate(() => (document.getElementById('section1') || {}).innerHTML ||
            (document.getElementById('review-wrapper') || {}).outerHTML ||
            (document.getElementById('answer-box') || {}).outerHTML || '');
          word = await solveStudyOutlaws(html, 'auto_answer');
        }
        if (!word) {
          emit('warn', 'Writing question without a known answer; passing on it.');
          const pass = page.locator('#pass').first();
          if ((await pass.count()) > 0) await pass.click().catch(() => {});
          ok = true;
        } else {
          ok = await answerWriting(page, word, ctx, emit);
          if (ok) {
            correct++;
            recordAnswer(state.text.slice(0, 100).replace(/\s+/g, ' '), word);
          }
        }
      } else {
        ok = await answerMultipleChoice(page, state, settings, plan, answered, (m) => emit('info', m));
        if (ok) {
          answered++;
          progress({ answered, total, correct, phase: 'training' });
        }
      }
      if (!ok) {
        emit('warn', 'Could not interact with the question; stopping the session early.');
        break;
      }
      await humanPause(ctx, 2 + Math.random() * 4);
    }

    const done = page.locator(SEL.done).first();
    if ((await done.count()) > 0) await done.click().catch(() => {});
    flushBank();
    emit('success', `Training complete. ${duration} minutes recorded.`);
    const accuracy = answered ? Math.round((correct / answered) * 100) : 0;
    return { mode: 'live', minutes: duration, target: plan.target, correct, total: answered, accuracy };
  } catch (e) {
    try {
      const p = page || (await browser.contexts())[0]?.pages()[0];
      if (p) await p.screenshot({ path: path.join(__dirname, '..', '..', 'data', 'last-error.png') }).catch(() => {});
    } catch {}
    throw e;
  } finally {
    if (owned && browser) await browser.close().catch(() => {});
    // CDP mode: leave the user's browser and its tabs untouched.
  }
}

// Best-effort scrape of Membean's assessment list. Selectors verified against
// the real dashboard nav (assessments live under /assessments/<id>).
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
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2000);
    const rows = page.locator('a[href*="/assessments/"]');
    const n = await rows.count();
    const out = [];
    for (let i = 0; i < Math.min(n, 25); i++) {
      const text = (await rows.nth(i).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const href = await rows.nth(i).getAttribute('href').catch(() => '');
      if (text) out.push({ id: href.replace(/[^0-9]/g, '') || `live-${i}`, name: text.slice(0, 120), questionCount: null, status: 'open' });
    }
    return out;
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function runRealAssessment() {
  throw new Error('Live-driver assessment automation is scaffolded but not verified yet. Leave the simulator on (unset DETENTION_REAL_DRIVER) to use assessment sessions.');
}
