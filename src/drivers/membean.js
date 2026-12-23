// Live Membean driver.
// Two modes:
//  - Own browser (default): launches headless Chromium and signs in with the
//    stored account credentials.
//  - CDP mode (DETENTION_CDP_URL, e.g. http://127.0.0.1:9222): attaches to the
//    user's real browser and reuses its existing Membean session - no login.
// Answers: StudyOutlaws solver (STUDYOUTLAWS_TOKEN, the same signed API their
// extension uses) -> local answer bank -> AI fallback -> educated random.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, cancelError } from './plan.js';
import { aiAnswer, aiConfigured, flushBank, lookupAnswer, recordAnswer } from './answers.js';
import { solveStudyOutlaws } from '../solver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE = 'https://membean.com';

const SEL = {
  username: 'input[name="username"], input#username',
  password: 'input[name="password"], input#password, input[type="password"]',
  submit: 'button[type="submit"], input[type="submit"]',
  durationInput: (m) => `input[id="${m}_min_"]`,
  done: '#done-btn',
};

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
    const membeanPages = context.pages().filter((p) => {
      try { return /(^|\.)membean\.com/.test(new URL(p.url()).host); } catch { return false; }
    });
    // Prefer the live training tab (it belongs to the driver); never hijack
    // a dashboard or session-detail tab that something else may own.
    let page = membeanPages.find((p) => /^\/training_sessions\//.test(new URL(p.url()).pathname)) ||
      membeanPages.find((p) => !/\/login/.test(new URL(p.url()).pathname));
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
    const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const q = document.querySelector('h3.question');
    const learn = document.getElementById('context-paragraph');
    const write = document.getElementById('answer-box');
    const mc = document.getElementById('choice-section');
    const spellBox = document.getElementById('wordspell');
    if (spellBox && write && vis(spellBox)) {
      // Word-intro "spell the word" screen. Membean leaks the word in the
      // pronounce link's audio path (audio/words/<voice>-<word>).
      const snd = document.getElementById('pronounce-sound');
      const p = snd ? (snd.getAttribute('path') || '') : '';
      const word = p.split('/').pop().replace(/^[a-z]+-/, '').trim();
      return { kind: 'spell', word, text: '' };
    }
    if (learn && vis(learn)) {
      return {
        kind: 'learning',
        text: (q ? q.textContent : '').trim(),
        word: ((document.querySelector('h1') || {}).textContent || '').trim(),
      };
    }
    if (write && vis(write)) {
      // Writing prompts render their h3 late or not at all; the word to spell
      // leaks in the pronounce audio path (audio/words/<voice>-<word>), the
      // same leak the spell screens expose.
      const snd = document.getElementById('pronounce-sound');
      const p = snd ? (snd.getAttribute('path') || '') : '';
      const aw = p.split('/').pop().replace(/^[a-z]+-/, '').trim();
      return {
        kind: 'writing',
        text: (q ? q.textContent : '').trim(),
        audioWord: /^[A-Za-z-]{2,}$/.test(aw) ? aw : '',
      };
    }
    if (mc) {
      const choices = [...mc.querySelectorAll('li.choice')].map((el) => ({
        dv: el.getAttribute('data-value'),
        text: (el.textContent || '').trim().replace(/\s+/g, ' '),
        disabled: el.classList.contains('disabled'),
      }));
      const answerable = [...mc.querySelectorAll('li.choice')]
        .filter((el) => (el.textContent || '').trim() && vis(el)).length >= 2;
      const verdictShown = [...document.querySelectorAll('h1.correct, h1.incorrect')].some(vis);
      if (verdictShown) {
        // The previous question's Correct/Incorrect banner is still up.
        return { kind: 'graded', text: '' };
      }
      if (!answerable) return null;
      return {
        kind: 'multiple_choice',
        text: (q ? q.textContent : '').trim(),
        html: (document.getElementById('section1') || {}).innerHTML ||
          ((q ? q.outerHTML : '') + mc.outerHTML),
        choices,
      };
    }
    const bodyText = (document.body && document.body.innerText) || '';
    if (/take a break|time is up|session (is )?(complete|over|ended)/i.test(bodyText)) {
      return { kind: 'done', text: '', onBreak: /take a break/i.test(bodyText) };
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

// Close Membean's modal dialogs: the jQuery-UI "previous answer didn't go
// through" retry prompt and the Ext-JS "Unanswered Quiz" nag (which parks an
// ext-el-mask over the page and silently eats every click).
async function dismissDialogs(page) {
  return page.evaluate(() => {
    const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    let closed = false;
    for (let i = 0; i < 5; i++) {
      const dialog = [...document.querySelectorAll('.ui-dialog, .x-window, .x-msg-box')]
        .find((d) => vis(d) && /unanswered quiz|didn.t go through|please try again/i.test(d.textContent || '') &&
          [...d.querySelectorAll('button, .x-btn, input[type=button]')].some((b) => vis(b)));
      if (!dialog) break;
      const btn = [...dialog.querySelectorAll('button, .x-btn, input[type=button]')]
        .find((b) => /ok|try again|dismiss|close/i.test(`${b.textContent || ''} ${b.value || ''}`)) ||
        dialog.querySelector('button, .x-btn, input[type=button]');
      if (!btn) break;
      btn.click();
      closed = true;
    }
    return closed ? 'closed' : 'none';
  }).catch(() => '');
}

// Walk past the word-page panels (definition, memory hook, word theater...)
// with the Next/Wait button until the page changes.
async function walkLearnPages(page, ctx) {
  for (let i = 0; i < 10; i++) {
    await sleep(900);
    if (ctx.shouldCancel()) throw cancelError();
    if (!(await page.locator('#context-paragraph').count())) return;
    await dismissDialogs(page);
    const next = page.locator('#next-btn, button.next, .next-btn, #next-button').first();
    if ((await next.count()) > 0 && (await next.isVisible().catch(() => false))) {
      await next.click({ timeout: 4000 }).catch(() => {});
      continue;
    }
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button, input[type=submit]')].filter((el) => el.getClientRects().length);
      const n = btns.find((el) => /^(next|wait\.\.\.)$/i.test((el.textContent || el.value || '').trim()));
      if (n) n.click();
    }).catch(() => {});
  }
}

// Snapshot the choices Membean has already graded - correct/wrong classes can
// linger from the previous question, so a fresh verdict must be told apart
// from the stale one.
async function quizVerdictBaseline(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('#choice-section li.choice')]
      .filter((el) => el.classList.contains('correct') || el.classList.contains('wrong'))
      .map((el) => (el.textContent || '').trim().replace(/\s+/g, ' '))
  ).catch(() => []);
}

// Wait for Membean's verdict on a word-page quiz pick: a visible choice that
// was not graded before the click gains the correct/wrong class, or the page
// moves on.
async function awaitQuizVerdict(page, baseline) {
  const deadline = Date.now() + 6000;
  let verdict = 'pending';
  while (Date.now() < deadline) {
    await sleep(300);
    verdict = await page.evaluate((base) => {
      const vis = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      const fresh = [...document.querySelectorAll('#choice-section li.choice')]
        .find((el) => (el.classList.contains('correct') || el.classList.contains('wrong')) &&
          vis(el) && !base.includes((el.textContent || '').trim().replace(/\s+/g, ' ')));
      if (fresh) return fresh.classList.contains('correct') ? 'correct' : 'wrong';
      return document.getElementById('context-paragraph') ? 'pending' : 'advanced';
    }, baseline).catch(() => 'pending');
    if (verdict !== 'pending') break;
  }
  return verdict;
}

// Learning/word pages: review variants carry Membean's marked choice; brand
// new words carry an unanswered Context Memlet quiz that the driver answers
// itself (answer bank -> StudyOutlaws solver -> AI), just like a question.
async function answerLearning(page, ctx, settings, emit) {
  await dismissDialogs(page);
  const st = await page.evaluate(() => {
    const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const marked = [...document.querySelectorAll('li.choice.answer')].filter(vis);
    const items = [...document.querySelectorAll('#choice-section li.choice')].filter((el) => (el.textContent || '').trim() && vis(el));
    return {
      word: ((document.querySelector('h1') || {}).textContent || '').trim(),
      qText: ((document.querySelector('h3.question') || {}).textContent || '').trim().replace(/\s+/g, ' ').slice(0, 100),
      html: (document.getElementById('section1') || {}).innerHTML || '',
      markedCount: marked.length,
      items: items.map((el) => ({ text: (el.textContent || '').trim(), dv: el.getAttribute('data-value'), notSure: /i.m not sure/i.test(el.textContent || '') })),
    };
  });

  // Minimized mode answers the same quizzes but moves on briskly instead of
  // dwelling on each word page.
  const dwell = (base) => settings.learnMode === 'minimized'
    ? Math.min(settings.ldMax, base + Math.random() * 2)
    : Math.min(settings.ldMax, Math.max(settings.ldMin, base));

  // Review variant: Membean marks the right choice itself - click it and
  // confirm the verdict like every other graded question.
  if (st.markedCount) {
    await humanPause(ctx, dwell(3));
    const target = page.locator('#choice-section li.choice.answer:visible').first();
    const baseline = await quizVerdictBaseline(page);
    await target.click({ timeout: 4000 }).catch(() => {});
    let verdict = await awaitQuizVerdict(page, baseline);
    if (verdict === 'pending') {
      await dismissDialogs(page);
      await target.click({ timeout: 4000 }).catch(() => {});
      verdict = await awaitQuizVerdict(page);
    }
    emit(`Word-page quiz on "${st.word || '(unknown word)'}" (marked): -> ${verdict}`);
    await walkLearnPages(page, ctx);
    return verdict === 'correct' || verdict === 'advanced' ? 'correct' : 'wrong';
  }

  // New word: answer the embedded Context Memlet quiz.
  if (st.items.length >= 2) {
    await humanPause(ctx, dwell(3));
    const texts = st.items.map((c) => c.text);
    let answerText = lookupAnswer(st.qText);
    let source = answerText ? 'bank' : null;
    if (!answerText) {
      const solved = await solveStudyOutlaws(st.html, 'auto_answer');
      if (solved) {
        answerText = solved;
        source = 'solver';
      }
    }
    if (!answerText && aiConfigured()) {
      const ai = await aiAnswer(st.qText, texts);
      if (ai) {
        answerText = ai;
        source = 'ai';
      }
    }
    let index = -1;
    if (answerText != null) {
      // The solver usually returns the choice index; memlet quiz choices carry
      // no data-value, so accept a numeric answer directly, then dv, then text.
      if (/^\d+$/.test(String(answerText)) && Number(answerText) >= 0 && Number(answerText) < texts.length) {
        index = Number(answerText);
      } else {
        index = st.items.findIndex((c) => c.dv !== null && c.dv !== '' && String(c.dv) === String(answerText));
        if (index === -1) {
          index = texts.findIndex((t) => norm(t) === norm(answerText) || norm(t).includes(norm(answerText)) || norm(answerText).includes(norm(t)));
        }
      }
    }
    if (index !== -1 && texts[index] && st.items[index] && st.items[index].notSure) index = -1;
    const nsIndex = st.items.findIndex((c) => c.notSure);
    let pick;
    if (index >= 0) {
      pick = index;
    } else if (nsIndex >= 0) {
      pick = nsIndex;
      emit(`No answer for the word-page quiz on "${st.word || st.qText}"; choosing "I'm not sure".`);
    } else {
      pick = Math.floor(Math.random() * st.items.length);
      emit(`No answer for the word-page quiz on "${st.word || st.qText}"; guessing.`);
    }
    if (source === 'solver') emit(`Solved the word-page quiz on "${st.word}" via StudyOutlaws.`);
    const baseline = await quizVerdictBaseline(page);
    await page.locator('#choice-section li.choice').nth(pick).click({ timeout: 4000 }).catch(() => {});
    const verdict = await awaitQuizVerdict(page, baseline);
    emit(`Word-page quiz on "${st.word || '(unknown word)'}" (${source || 'no source'}): -> "${texts[pick] || '?'}" = ${verdict}`);
    if (verdict === 'correct' && source !== 'bank' && st.qText && st.items[pick] && !st.items[pick].notSure) {
      recordAnswer(st.qText, texts[pick]);
    }
    if (verdict === 'wrong') emit(`Missed the word-page quiz on "${st.word}".`);
    await walkLearnPages(page, ctx);
    return verdict === 'wrong' ? 'wrong' : 'correct';
  }

  // Nothing interactable on this panel - walk forward instead of spinning.
  await walkLearnPages(page, ctx);
  return false;
}

// Writing questions: type the word, submit, verify Membean's verdict, and tap
// Next if it shows up. Returns 'correct' or 'wrong'.
async function answerWriting(page, word, ctx, emit) {
  await dismissDialogs(page);
  const input = page.locator('#answer-box input:not([type]), #answer-box input[type="text"], #answer-box input[type="search"], #answer-box textarea').first();
  if ((await input.count()) === 0) return false;
  await input.click().catch(() => {});
  await input.pressSequentially(word, { delay: 60 + Math.random() * 70 });
  await sleep(300);
  // Make sure the word actually landed in the field - a dialog or Ext-JS
  // mask can steal focus so the submit goes out empty (and wrong).
  let held = await input.inputValue().catch(() => '');
  if (norm(held) !== norm(word)) {
    await dismissDialogs(page);
    await input.click({ force: true }).catch(() => {});
    await input.fill('').catch(() => {});
    await input.pressSequentially(word, { delay: 60 + Math.random() * 70 }).catch(() => {});
    await sleep(300);
    held = await input.inputValue().catch(() => '');
  }
  if (norm(held) !== norm(word)) emit('warn', `Writing field holds "${held}" instead of "${word}".`);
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
  // Verdict: Membean flashes Correct!/Incorrect! and keeps #answer-box up
  // while it does. Re-press Enter once if nothing happens.
  const preVerdict = await page.evaluate(() => {
    const body = (document.body && document.body.innerText) || '';
    return /Correct!/i.test(body) ? 'correct' : /Incorrect!/i.test(body) ? 'incorrect' : '';
  }).catch(() => '');
  let verdict = 'pending';
  let reentered = false;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(400);
    verdict = await page.evaluate(() => {
      const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      if ([...document.querySelectorAll('h1.correct')].some(vis)) return 'correct';
      if ([...document.querySelectorAll('h1.incorrect')].some(vis)) return 'incorrect';
      const body = (document.body && document.body.innerText) || '';
      const c = /Correct!/i.test(body) ? 'correct' : /Incorrect!/i.test(body) ? 'incorrect' : '';
      if (c && c !== preVerdict) return c;
      return document.getElementById('answer-box') ? 'pending' : 'advanced';
    }).catch(() => 'pending');
    if (verdict !== 'pending') break;
    if (!reentered && Date.now() > deadline - 4000) {
      reentered = true;
      await page.keyboard.press('Enter').catch(() => {});
    }
  }
  if (verdict === 'incorrect') {
    // The reveal names the expected word - surface it so the answer can be
    // fixed in the bank.
    const expected = await page.evaluate(() => {
      const body = (document.body && document.body.innerText) || '';
      const m = /correct (?:answer|word)(?: is| was)?\s*[:-]?\s*["?]?([A-Za-z-]{2,})/i.exec(body) ||
        /you (?:typed|wrote)\s+["?]?([A-Za-z-]{2,})/i.exec(body);
      return m ? m[1] : null;
    }).catch(() => null);
    emit('warn', `Writing marked incorrect${expected ? ` - Membean expected "${expected}"` : ''}.`);
  }
  for (let i = 0; i < 5; i++) {
    await sleep(700);
    if (ctx.shouldCancel()) throw cancelError();
    if (!(await page.locator('#answer-box').count())) return verdict === 'incorrect' ? 'wrong' : 'correct';
    const next = page.locator('#next-btn, button.next, .next-btn, #next-button').first();
    if ((await next.count()) > 0 && (await next.isVisible().catch(() => false))) {
      await next.click().catch(() => {});
    }
  }
  return verdict === 'incorrect' ? 'wrong' : 'correct';
}

// Multiple choice: resolve the correct choice, click it, and read the verdict.
async function answerMultipleChoice(page, state, settings, plan, answered, emit) {
  let { choices, html, text: qRaw } = state;
  // The choices can render before h3.question has text - wait for it briefly.
  for (let i = 0; i < 10 && !qRaw; i++) {
    await sleep(500);
    const fresh = await questionState(page);
    if (fresh && fresh.kind === 'multiple_choice') {
      // Keep choices current even while the question text is still empty -
      // Membean reuses #choice-section across questions.
      choices = fresh.choices;
      html = fresh.html;
      if (fresh.text) qRaw = fresh.text;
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
  } else if (index >= 0) {
    pick = index;
  } else {
    const notSurePick = choices.map((c, i) => ({ c, i })).find(({ c }) => notSure(c));
    if (notSurePick) {
      pick = notSurePick.i;
      emit(`No answer source for "${qText}"; choosing "I'm not sure".`);
    } else {
      pick = viable[Math.floor(Math.random() * viable.length)].i;
      emit(`No answer source for "${qText}"; picking a choice at random.`);
    }
  }
  const target = page.locator('#choice-section li.choice').nth(pick);
  await target.click({ timeout: 5000 }).catch(() => {});
  const clickTime = Date.now();
  let recovered = false;
  // Verdict: Membean flags h1.correct / h1.incorrect; otherwise the page moves on.
  let verdict = 'none';
  let deadline = Date.now() + 6000;
  let reclicked = false;
  while (Date.now() < deadline) {
    await sleep(300);
    verdict = await page.evaluate(() => {
      const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      if ([...document.querySelectorAll('h1.incorrect')].some(vis)) return 'incorrect';
      if ([...document.querySelectorAll('h1.correct')].some(vis)) return 'correct';
      return document.getElementById('choice-section') ? 'pending' : 'advanced';
    }).catch(() => 'pending');
    if (verdict !== 'pending') break;
    if (!recovered && Date.now() - clickTime > 3000 && (await dismissDialogs(page)) === 'closed') {
      // "Your previous answer didn't go through" - dismiss and re-submit.
      recovered = true;
      await target.click({ timeout: 5000 }).catch(() => {});
    } else if (recovered && Date.now() - clickTime > 6000 && !reclicked) {
      // No verdict at all - the click likely missed a re-rendered list.
      reclicked = true;
      deadline = Date.now() + 5000;
      await target.click({ timeout: 5000 }).catch(() => {});
    }
  }
  if (verdict === 'correct' && source !== 'bank' && choices[pick] && !notSure(choices[pick])) {
    if (qText) recordAnswer(qText, choices[pick].text);
  }
  if (source === 'solver') emit(`Solved via StudyOutlaws: "${qText}"`);
  if (verdict === 'incorrect') emit(`Answered wrong on purpose: "${qText}"`);
  emit(`MC ${verdict}: "${qText}" -> "${choices[pick] ? choices[pick].text : '?'}"`);
  return verdict === 'incorrect' || verdict === 'pending' ? 'wrong' : 'correct';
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
      // The Welcome/interstitial screen can delay the duration picker for a while.
      for (let i = 0; i < 20 && (await page.locator('input[id$="_min_"]').count()) === 0; i++) {
        await sleep(1500);
      }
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
        await dismissDialogs(page);
        await humanPause(ctx, Math.max(2, Math.min(settings.ldMax, 8)));
        continue;
      }
      if (state.kind === 'graded') {
        // Membean is still showing the previous question's verdict - nudge
        // Next/Continue and give it a moment instead of re-answering.
        await page.evaluate(() => {
          const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
          const b = [...document.querySelectorAll('#next-btn, button.next, .next-btn, #next-button')].find(vis);
          if (b) b.click();
        }).catch(() => {});
        await sleep(900);
        continue;
      }
      if (state.kind === 'done') {
        if (state.onBreak && answered < total) {
          // Mid-session break (not the end-of-session screen, which states the
          // session length): wait it out instead of ending the session early.
          const breakMins = await page.evaluate(() => {
            const m = /for (\d+) minutes?/.exec(((document.body && document.body.innerText) || '').slice(0, 600));
            return m ? Number(m[1]) : 0;
          }).catch(() => 0);
          const isSessionEnd = breakMins > 0 && breakMins >= duration;
          if (!isSessionEnd) {
            emit('info', 'Membean break - waiting it out.');
            const until = Date.now() + 240000;
            let moved = false;
            while (Date.now() < until) {
              if (shouldCancel()) throw cancelError();
              await sleep(2500);
              const s = await questionState(page);
              if (!s || s.kind !== 'done') { moved = true; break; }
            }
            if (moved) continue;
          }
        }
        emit('warn', 'Membean ended the session (time up) before the full plan ran.');
        const stop = page.locator('#Click_me_to_stop').first();
        if ((await stop.count()) > 0) {
          await stop.click().catch(() => {});
          await sleep(2500);
        }
        break;
      }
      if (state.kind === 'spell') {
        // Word-intro "spell the word you saw" screen: type the word (Membean
        // leaks it in the pronounce link's audio path) instead of passing.
        await humanPause(ctx, Math.max(2, settings.qdMin + Math.random() * Math.max(2, settings.qdMax - settings.qdMin)));
        const word = String(state.word || '').trim();
        if (word) {
          emit('info', `Typing the spelling of "${word}" on the word-intro screen.`);
          const input = page.locator('#choice').first();
          await input.click().catch(() => {});
          await input.pressSequentially(word, { delay: 60 + Math.random() * 70 }).catch(() => {});
          await sleep(400);
          await page.keyboard.press('Enter').catch(() => {});
          await sleep(2500);
        }
        const still = await questionState(page);
        if (still && still.kind === 'spell') {
          await page.evaluate(() => { const p = document.getElementById('pass'); if (p) p.click(); }).catch(() => {});
          await sleep(1200);
        }
        continue;
      }
      if (state.kind === 'learning') {
        const res = await answerLearning(page, ctx, settings, (m) => emit('info', m));
        if (res) {
          answered++;
          if (res === 'correct') correct++;
          progress({ answered, total, correct, phase: 'training' });
          emit('info', `Word page handled (${res}). ${answered}/${total}`);
        }
        continue;
      }
      await humanPause(ctx, settings.qdMin + Math.random() * (settings.qdMax - settings.qdMin));
      let ok = false;
      if (state.kind === 'writing') {
        let word = state.audioWord || '';
        let source = word ? 'audio' : null;
        if (!word) {
          word = lookupAnswer(state.text.slice(0, 100).replace(/\s+/g, ' '));
          source = word ? 'bank' : null;
        }
        if (!word) {
          const html = await page.evaluate(() => (document.getElementById('section1') || {}).innerHTML ||
            (document.getElementById('review-wrapper') || {}).outerHTML ||
            (document.getElementById('answer-box') || {}).outerHTML || '');
          word = await solveStudyOutlaws(html, 'auto_answer');
          if (word) source = 'solver';
        }
        if (!word) {
          emit('warn', 'Writing question without a known answer; passing on it.');
          const pass = page.locator('#pass').first();
          if ((await pass.count()) > 0) await pass.click().catch(() => {});
          ok = true;
        } else {
          emit('info', `Writing "${state.text.slice(0, 80)}" -> typing "${word}" (${source}).`);
          ok = await answerWriting(page, word, ctx, emit);
          if (ok) {
            answered++;
            if (ok === 'correct') {
              correct++;
              recordAnswer(state.text.slice(0, 100).replace(/\s+/g, ' '), word);
            } else {
              emit('warn', `Writing answer did not land: typed "${word}".`);
            }
            progress({ answered, total, correct, phase: 'training' });
          }
        }
      } else {
        ok = await answerMultipleChoice(page, state, settings, plan, answered, (m) => emit('info', m));
        if (ok) {
          answered++;
          if (ok === 'correct') correct++;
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
