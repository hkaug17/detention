import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORDS } from './vocab.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const statePath = path.join(__dirname, '..', '..', 'data', 'sim-assessments.json');

let state = null;

function load() {
  if (state) return state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    state = {};
  }
  if (typeof state !== 'object' || state === null || Array.isArray(state)) state = {};
  return state;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch {}
}

const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

function makeQuestion(word) {
  const distractors = shuffle(WORDS.map((w) => w[1]).filter((d) => d !== word[1])).slice(0, 3);
  return {
    prompt: `What does "${word[0]}" mean?`,
    choices: shuffle([word[1], ...distractors]),
    correct: word[1],
  };
}

function makeAssessment(id, name, count) {
  return {
    id,
    name,
    className: 'English 9',
    timeLimit: 1800,
    status: 'open',
    openedAt: null,
    submittedAt: null,
    score: null,
    questions: shuffle(WORDS).slice(0, count).map(makeQuestion),
  };
}

export function defaultTimeScale() {
  return Math.max(1, Number(process.env.MOCK_TIME_SCALE || 30));
}

export function ensureAssessments(username) {
  const s = load();
  if (!s[username]) {
    s[username] = [
      makeAssessment('as-1', 'Unit 2 review', 10),
      makeAssessment('as-2', 'Vocabulary check 3', 8),
    ];
    save();
  }
  return s[username];
}

// Lists unfinished assessments; expires started ones whose countdown ran out.
export function listSimAssessments(username, timeScale = defaultTimeScale()) {
  const list = ensureAssessments(username);
  const now = Date.now();
  let changed = false;
  for (const a of list) {
    if (a.status === 'started' && a.openedAt) {
      const simElapsed = ((now - a.openedAt) / 1000) * timeScale;
      if (simElapsed >= a.timeLimit) {
        a.status = 'timedout';
        changed = true;
      }
    }
  }
  if (changed) save();
  return list.filter((a) => a.status === 'open' || a.status === 'started');
}

export function getSimAssessment(username, id) {
  return ensureAssessments(username).find((a) => a.id === id) || null;
}

export function markSimStarted(username, id, openedAtMs) {
  const a = getSimAssessment(username, id);
  if (!a) return;
  if (!a.openedAt) {
    a.openedAt = openedAtMs;
    a.status = 'started';
    save();
  }
}

export function markSimSubmitted(username, id, score) {
  const a = getSimAssessment(username, id);
  if (!a) return;
  a.status = 'submitted';
  a.submittedAt = new Date().toISOString();
  a.score = score;
  save();
}
