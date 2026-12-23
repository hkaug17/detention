import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bankPath = path.join(__dirname, '..', '..', 'data', 'answer-bank.json');

let bank = null;
let dirty = false;

function load() {
  if (bank) return bank;
  try {
    bank = JSON.parse(fs.readFileSync(bankPath, 'utf8'));
  } catch {
    bank = {};
  }
  if (typeof bank !== 'object' || bank === null || Array.isArray(bank)) bank = {};
  return bank;
}

export function normKey(text) {
  return String(text).toLowerCase().replace(/try again!?/gi, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function lookupAnswer(questionText) {
  const b = load();
  const hit = b[normKey(questionText)];
  return typeof hit === 'string' && hit.trim() ? hit.trim() : null;
}

export function recordAnswer(questionText, answerText) {
  const b = load();
  const key = normKey(questionText);
  if (!key || !answerText) return;
  if (b[key] === answerText) return;
  b[key] = answerText;
  dirty = true;
}

export function flushBank() {
  if (!dirty) return;
  try {
    fs.mkdirSync(path.dirname(bankPath), { recursive: true });
    fs.writeFileSync(bankPath, JSON.stringify(bank, null, 2));
    dirty = false;
  } catch {}
}

export function aiConfigured() {
  return Boolean(process.env.AI_API_KEY);
}

// Optional AI fallback (any OpenAI-compatible API). Returns the text of the
// choice it thinks is correct, or null on any problem.
export async function aiAnswer(questionText, options) {
  if (!aiConfigured() || !options.length) return null;
  const base = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';
  try {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env.AI_API_KEY },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You answer vocabulary questions. Reply with ONLY the text of the correct choice.' },
          { role: 'user', content: 'Question: ' + questionText + '\nChoices:\n' + options.map((o, i) => (i + 1) + '. ' + o).join('\n') },
        ],
        temperature: 0,
        max_tokens: 20,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data && data.choices && data.choices[0] && data.choices[0].message ? String(data.choices[0].message.content || '').trim() : '';
    return text || null;
  } catch {
    return null;
  }
}
