// Detention answer hints: outlines the correct choice on Membean training
// questions using your Detention server (answer bank first, AI fallback).
// It never clicks anything - the student still answers themselves.

const QUESTION_SEL = '.question, [class*="question"]';
const CHOICE_SEL = '.answer-option, .choice, [class*="answer"], label';
const BADGES = { bank: 'Detention: banked', ai: 'Detention: AI' };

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
    el.classList.remove('detention-hint', 'detention-hint-ai');
    delete el.dataset.hintBadge;
  }
  hinted = [];
}

function parsePage() {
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
  return { qEl, choices, texts: choices.map((el) => clean(el.innerText)) };
}

async function resolve(questionRaw, texts) {
  const url = cfg.server.replace(/\/+$/, '') + '/api/extension/answer';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-token': cfg.token },
    body: JSON.stringify({ question: questionRaw, choices: texts }),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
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
  const key = clean(parsed.qEl.innerText).slice(0, 100).replace(/\s+/g, ' ');
  if (key === lastQuestionKey) return;
  clearHint();
  lastQuestionKey = key;
  if (!cfg.enabled || !cfg.server || !cfg.token) return;
  if (Date.now() < cooldownUntil) {
    lastQuestionKey = '';
    return;
  }
  scanning = true;
  try {
    const data = await resolve(parsed.qEl.innerText, parsed.texts);
    if (data && data.answer && Number.isInteger(data.index) && data.index >= 0) {
      const el = parsed.choices[data.index];
      if (el) {
        el.classList.add('detention-hint');
        if (data.source === 'ai') el.classList.add('detention-hint-ai');
        el.dataset.hintBadge = BADGES[data.source] || BADGES.bank;
        hinted = [el];
      }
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
