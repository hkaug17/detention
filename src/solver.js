// StudyOutlaws solve API client (same endpoint/signature their extension uses).
import crypto from 'node:crypto';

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

export async function solveStudyOutlaws(html, action) {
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
