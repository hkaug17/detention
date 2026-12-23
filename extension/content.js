// Detention answer hints: outlines the correct choice on Membean training
// questions using your Detention server (answer bank, StudyOutlaws solver
// proxied by the server, AI fallback). It never clicks anything - the student
// still answers themselves.

const QUESTION_SEL = '.question, [class*="question"]';
const CHOICE_SEL = '.answer-option, .choice, [class*="answer"], label';
const BADGES = { bank: 'Detention: banked', solver: 'Detention: solved', ai: 'Detention: AI', marked: 'Detention' };

let cfg = { server: '', token: '', enabled: true };
let lastQuestionKey = '';
let hinted = [];
let scanning = false;
let cooldownUntil = 0;

const clean = (text) => String(text || '').replace(/\u00a0/g, ' ').trim();

function visible(el) {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none';
}

function clearHint() {
  for (const el of hinted) {
    el.classList.remove('detention-hint', 'detention-hint-ai', 'detention-hint-solver');
    delete el.dataset.hintBadge;
  }
  hinted = [];
}

// Membean's real markup: h3.question, #choice-section li.choice[data-value],
// learning pages carry li.choice.answer, writing shows #answer-box.
function parseMembean() {
  const q = document.querySelector('h3.question');
  const learn = document.getElementById('context-paragraph');
  const write = document.getElementById('answer-box');
  const mc = document.getElementById('choice-section');
  if (learn) {
    const marked = [...document.querySelectorAll('li.choice.answer')].filter(visible);
    if (marked.length) {
      return { qEl: q || learn, choices: marked, texts: marked.map((el) => clean(el.textContent)), dvs: [], html: '', key: clean((q || learn).textContent).slice(0, 100), phase: 'learning' };
    }
    // New word: the Context Memlet quiz is unanswered - resolve it like a
    // regular question by falling through to the multiple-choice branch.
  }
  const spellBox = document.getElementById('wordspell');
  if (spellBox) {
    const inp = document.getElementById('choice');
    if (inp && visible(inp)) {
      // Word-intro "spell the word" screen: Membean leaks the word in the
      // pronounce link's audio path (audio/words/<voice>-<word>).
      const snd = document.getElementById('pronounce-sound');
      const p = snd ? (snd.getAttribute('path') || '') : '';
      const word = clean(p.split('/').pop().replace(/^[a-z]+-/, ''));
      return { qEl: inp, choices: [inp], texts: [], dvs: [], html: '', key: 'spell:' + word, phase: 'spell', word };
    }
  }
  if (write) {
    if (!q || !q.textContent.trim()) return null;
    const html = (document.getElementById('section1') || {}).innerHTML ||
      (document.getElementById('review-wrapper') || {}).outerHTML || write.outerHTML || '';
    return { qEl: q, choices: [write], texts: [], dvs: [], html, key: clean(q.textContent), phase: 'writing' };
  }
  if (mc) {
    if (!q || !q.textContent.trim()) return null;
    const items = [...mc.querySelectorAll('li.choice')]
      .map((el) => ({ el, dv: el.getAttribute('data-value'), text: clean(el.textContent) }))
      .filter((c) => c.text && visible(c.el));
    if (items.length < 2) return null;
    const html = (document.getElementById('section1') || {}).innerHTML ||
      (q.outerHTML || '') + mc.outerHTML;
    return { qEl: q, choices: items.map((c) => c.el), texts: items.map((c) => c.text), dvs: items.map((c) => c.dv), html, key: clean(q.textContent), phase: 'mc' };
  }
  return null;
}

// Generic fallback for other quiz layouts.
function parseGeneric() {
  const allChoices = [...document.querySelectorAll(CHOICE_SEL)]
    .filter((el) => clean(el.innerText) && visible(el));
  // Nested matches (e.g. a choice list whose container also matches): keep
  // the innermost element per choice - that is the clickable option.
  const choices = allChoices.filter((el) => !allChoices.some((other) => other !== el && el.contains(other)));
  if (choices.length < 2 || choices.length > 10) return null;
  // The question element must not contain the choices (some wrappers carry a
  // question-ish class); prefer the innermost candidate.
  const candidates = [...document.querySelectorAll(QUESTION_SEL)]
    .filter((el) => clean(el.innerText) && !el.contains(choices[0]));
  if (!candidates.length) return null;
  const qEl = candidates.reduce((innermost, el) => (el.contains(innermost) ? innermost : el));
  return { qEl, choices, texts: choices.map((el) => clean(el.innerText)), dvs: [], html: '', key: '', phase: 'mc' };
}

function parsePage() {
  return parseMembean() || parseGeneric();
}

async function resolve(parsed) {
  const url = cfg.server.replace(/\/+$/, '') + '/api/extension/answer';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-token': cfg.token },
    body: JSON.stringify({
      question: parsed.qEl ? (parsed.qEl.textContent || parsed.qEl.innerText) : '',
      choices: parsed.texts,
      dvs: parsed.dvs,
      html: parsed.html,
    }),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function showHint(el, data, word) {
  el.classList.add('detention-hint');
  if (data.source === 'ai') el.classList.add('detention-hint-ai');
  if (data.source === 'solver') el.classList.add('detention-hint-solver');
  el.dataset.hintBadge = word ? `Detention: ${word}` : (BADGES[data.source] || BADGES.bank);
  hinted = [el];
}

async function scan() {
  if (scanning) return;
  const parsed = parsePage();
  if (!parsed) {
    if (lastQuestionKey) {
      clearHint();
      lastQuestionKey = '';
    }
    return;
  }
  // Same key the live driver banks under: first 100 chars, whitespace collapsed.
  const key = (parsed.key || clean(parsed.qEl ? parsed.qEl.innerText : '')).slice(0, 100).replace(/\s+/g, ' ');
  if (key === lastQuestionKey) return;
  clearHint();
  lastQuestionKey = key;
  if (!cfg.enabled) return;
  if (parsed.phase === 'spell') {
    // Show the exact spelling on the word-intro input - no server call needed.
    if (parsed.word) {
      showHint(parsed.choices[0], { source: 'spell' }, parsed.word);
      hinted = [parsed.choices[0]];
    }
    return;
  }
  if (!cfg.server || !cfg.token) return;
  // Learning pages: Membean itself marks the correct choice (li.choice.answer).
  if (parsed.phase === 'learning') {
    for (const el of parsed.choices) {
      el.classList.add('detention-hint');
      el.dataset.hintBadge = BADGES.marked;
    }
    hinted = parsed.choices.slice();
    return;
  }
  if (Date.now() < cooldownUntil) {
    lastQuestionKey = '';
    return;
  }
  scanning = true;
  try {
    const data = await resolve(parsed);
    if (!data || !data.answer) return;
    const idx = data.index === null || data.index === undefined ? NaN : Number(data.index);
    if (Number.isInteger(idx) && idx >= 0 && parsed.choices[idx]) {
      showHint(parsed.choices[idx], data);
    } else if (parsed.phase === 'writing' && parsed.choices[0]) {
      showHint(parsed.choices[0], data, String(data.answer).slice(0, 40));
    }
  } catch {
    cooldownUntil = Date.now() + 5000;
    lastQuestionKey = '';
  } finally {
    scanning = false;
  }
}

function refreshCfg(after) {
  chrome.storage.local.get({ server: '', token: '', enabled: true }, (items) => {
    cfg = items;
    if (after) after();
  });
}

refreshCfg(scan);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') refreshCfg(scan);
});

let timer = null;
new MutationObserver(() => {
  clearTimeout(timer);
  timer = setTimeout(scan, 250);
}).observe(document.body, { childList: true, subtree: true, characterData: true });
