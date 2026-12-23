export function notifyUser(db, userId, message) {
  const row = db.prepare('SELECT discord_webhook FROM users WHERE id = ?').get(Number(userId));
  const hook = row && row.discord_webhook;
  if (!hook) return;
  fetch(hook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: message }),
  }).catch(() => {});
}
