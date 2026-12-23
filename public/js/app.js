const $ = (sel) => document.querySelector(sel);

let state = null;
let pollTimer = null;

const fmtDT = (iso) => iso
  ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  : '-';
const fmtT = (iso) => iso
  ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
  : '-';

function esc(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 3200);
}

// ---------- paired sliders ----------
function wirePair(prefix, suffix) {
  const min = $(`#${prefix}Min`);
  const max = $(`#${prefix}Max`);
  const out = $(`#${prefix}Out`);
  const update = () => {
    let a = Number(min.value);
    let b = Number(max.value);
    if (a > b) { const t = a; a = b; b = t; min.value = a; max.value = b; }
    out.textContent = `${a}${suffix} - ${b}${suffix}`;
  };
  min.addEventListener('input', update);
  max.addEventListener('input', update);
  update();
}

// ---------- rendering ----------
function settingsSummary(s) {
  if (!s) return '';
  const mode = s.learnMode === 'minimized' ? 'minimized' : 'normal';
  return `${s.duration} min | accuracy ${s.accMin}-${s.accMax}% | delays ${s.qdMin}-${s.qdMax}s / ${s.ldMin}-${s.ldMax}s | new words ${mode}`;
}

// ---------- assessments ----------
const ASSESS_MODES = { backend: 'Backend Only', controlled: 'Controlled View', answers: 'Answers Only' };
const assessmentNames = {};
const assessName = (id) => assessmentNames[id] || (id === 'all' ? 'all open' : id);

function assessSummary(s) {
  if (!s) return '';
  const bits = [ASSESS_MODES[s.mode] || s.mode, assessName(s.assessmentId)];
  if (s.mode !== 'answers') bits.push(`target ${s.targetScore}%`);
  return bits.join(' | ');
}

async function loadAssessments() {
  const meta = $('#assessMeta');
  const sel = $('#assessSelect');
  const target = $('#schedAssessTarget');
  try {
    const data = await api('/api/assessments');
    const list = data.assessments || [];
    list.forEach((a) => { assessmentNames[a.id] = a.name; });
    meta.textContent = list.length
      ? `${list.length} open assessment${list.length === 1 ? '' : 's'}${data.notice ? ` - ${data.notice}` : ''}`
      : (data.notice || 'No open assessments right now.');
    sel.innerHTML = list.length
      ? list.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} - ${esc(a.className || '')} (${a.questionCount ?? '?'} Q)</option>`).join('')
      : '<option value="">No open assessments</option>';
    const current = target.value;
    target.innerHTML = '<option value="all" selected>All open assessments</option>'
      + list.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
    if ([...target.options].some((o) => o.value === current)) target.value = current;
  } catch (e) {
    meta.textContent = e.message;
    sel.innerHTML = '<option value="">-</option>';
  }
}

const STATUS_CHIP = {
  queued: ['info', 'Queued'],
  running: ['warn', 'Running'],
  completed: ['ok', 'Completed'],
  failed: ['bad', 'Failed'],
  canceled: ['dim', 'Canceled'],
};

function renderAccounts() {
  const box = $('#accountList');
  if (!state.accounts.length) {
    box.innerHTML = '<div class="empty">No Membean account linked yet. Add one above - sessions run on this account.</div>';
    return;
  }
  box.innerHTML = state.accounts.map((a) => {
    const status = a.status === 'ready'
      ? '<span class="chip ok">Ready</span>'
      : '<span class="chip bad">Needs reconnect</span>';
    const inUse = a.in_use
      ? '<span class="chip info">In use</span>'
      : `<button class="btn subtle" data-act="use" data-id="${a.id}">Use</button>`;
    return `
      <div class="account-row">
        <span class="name">${esc(a.label || a.username)}</span>
        <span class="muted small">${esc(a.username)}</span>
        ${status}${inUse}
        <span class="spacer"></span>
        ${a.status !== 'ready' ? `<button class="btn subtle" data-act="reconnect" data-id="${a.id}">Reconnect</button>` : ''}
        <button class="btn subtle" data-act="delAccount" data-id="${a.id}">Delete</button>
      </div>`;
  }).join('');
}

function scheduleText(s) {
  const parts = [];
  if (s.type === 'once') parts.push(`Once | ${fmtDT(s.runAt)}`);
  else {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    parts.push(s.type === 'daily' ? 'Daily' : `Weekly | ${s.weekdays.map((d) => days[d]).join(', ')}`);
    parts.push(`${s.timeStart}-${s.timeEnd} window`);
  }
  return parts.join(' | ');
}

function renderSchedules() {
  const box = $('#scheduleList');
  if (!state.schedules.length) {
    box.innerHTML = '<div class="empty">No schedules yet. Save one above and Detention runs it for you.</div>';
    return;
  }
  box.innerHTML = state.schedules.map((s) => {
    const next = s.active
      ? (s.nextRunAt ? `Next run: ${fmtDT(s.nextRunAt)}` : 'Waiting for window')
      : (s.type === 'once' ? 'Done' : 'Paused');
    const toggleLabel = s.active ? 'Pause' : 'Resume';
    const canToggle = !(s.type === 'once' && s.lastRunId && !s.active);
    return `
      <div class="schedule-row">
        <div class="top">
          <strong>${s.kind === 'assessment' ? 'Assessment Session' : 'Normal Session'}</strong>
          <span class="chip ${s.active ? 'ok' : 'dim'}">${s.active ? 'Active' : (s.type === 'once' ? 'Done' : 'Paused')}</span>
        </div>
        <div class="meta">${scheduleText(s)} | ${esc(s.accountUsername)} | ${s.kind === 'assessment' ? assessSummary(s.settings) : settingsSummary(s.settings)}</div>
        <div class="meta">${esc(next)}${s.lastRunId ? ` | last run #${s.lastRunId}` : ''}</div>
        ${s.lastError ? `<div class="err">${esc(s.lastError)}</div>` : ''}
        <div class="actions">
          ${canToggle ? `<button class="btn subtle" data-act="toggleSched" data-id="${s.id}">${toggleLabel}</button>` : ''}
          <button class="btn subtle" data-act="delSched" data-id="${s.id}">Delete</button>
        </div>
      </div>`;
  }).join('');
}

function renderRuns() {
  const box = $('#runList');
  if (!state.runs.length) {
    box.innerHTML = '<div class="empty">No sessions yet. Configure one and press Run now.</div>';
    return;
  }
  box.innerHTML = state.runs.map((run) => {
    const [chipClass, chipText] = STATUS_CHIP[run.status] || ['dim', run.status];
    const active = run.status === 'queued' || run.status === 'running';
    const isAssess = run.kind === 'assessment';
    let progress = '';
    if (run.progress && run.progress.total) {
      const p = run.progress;
      const width = Math.min(100, Math.round((p.answered / p.total) * 100));
      const label = p.kind === 'assessment'
        ? `Answered ${p.answered}/${p.total}${p.phase ? ` - ${p.phase}` : ''}`
        : `Question ${p.answered}/${p.total} | ${p.correct} correct`;
      progress = `<div class="progress"><i style="width:${width}%"></i></div><div class="meta">${label}</div>`;
    }
    let result = '';
    if (run.result) {
      const r = run.result;
      if (isAssess && r.mode === 'answers') {
        result = `<div class="result"><b>Answers listed</b> (${r.total} questions) - nothing submitted</div>
          ${(r.answers || []).map((a) => `<div class="meta">Q${a.n}: ${esc(a.prompt)} -> <b>${esc(a.answer)}</b></div>`).join('')}`;
      } else if (isAssess && r.submitted) {
        result = `<div class="result"><b>Score ${r.correct}/${r.total} (${r.score}%)</b> | target ${r.target}% | submitted after ~${Math.round(r.submittedAfterSec || 0)}s of timer</div>`;
      } else if (isAssess) {
        result = `<div class="result">Nothing submitted - ${esc(r.assessmentName || 'assessment')} stayed open</div>`;
      } else {
        result = `<div class="result"><b>${r.correct}/${r.total}</b> correct (${r.accuracy}%) | target ${r.target}% | ${r.minutes} min</div>`;
      }
    }
    const viewLink = isAssess && run.settings && run.settings.mode === 'controlled' && active
      ? `<div class="actions"><a class="btn subtle" href="/runs/${run.id}/view" target="_blank" rel="noopener">Open live view</a></div>`
      : '';
    const error = run.error ? `<div class="result" style="color:var(--red)">${esc(run.error)}</div>` : '';
    const logs = run.logs.length
      ? `<div class="log">${run.logs.map((l) =>
          `<div class="log-line ${esc(l.level)}"><span class="t">${fmtT(l.ts)}</span> ${esc(l.message)}</div>`).join('')}</div>`
      : '';
    const cancel = active
      ? `<div class="actions"><button class="btn subtle" data-act="cancel" data-id="${run.id}">Cancel session</button></div>`
      : '';
    const sim = run.simulated ? '<span class="chip dim">SIM</span>' : '';
    const src = run.source === 'schedule' ? '<span class="chip info">Scheduled</span>' : '';
    return `
      <div class="run-card">
        <div class="head">
          <span class="rid">#${run.id}</span>
          <span class="chip ${chipClass}">${chipText}</span>
          ${sim}${src}
          <span class="muted small">${esc(run.accountUsername)}</span>
        </div>
        <div class="meta">${isAssess ? assessSummary(run.settings) : settingsSummary(run.settings)} | ${fmtDT(run.createdAt)}</div>
        ${progress}${result}${error}${logs}${viewLink}${cancel}
      </div>`;
  }).join('');
}

function renderDriver() {
  const b = $('#driverBanner');
  if (state.driver === 'live') {
    b.classList.add('live');
    b.innerHTML = '<b>Live driver enabled</b> (experimental) - sessions drive the real membean.com with a headless browser.';
  } else {
    b.innerHTML = '<b>Simulator mode.</b> Sessions run against a built-in Membean simulator so you can try everything safely. Install Playwright and set <code>DETENTION_REAL_DRIVER=1</code> to go live.';
  }
}

function renderGreeting() {
  const h = new Date().getHours();
  const g = h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const name = String(state.user.displayName || state.user.email.split('@')[0] || 'there').trim();
  $('#greeting').textContent = `${g}, ${name}.`;
}

function renderOwnerStats() {
  const el = $('#ownerStats');
  if (!el) return;
  if (state.user.plan !== 'owner' || !state.adminOverview) { el.innerHTML = ''; return; }
  const t = state.adminOverview.totals;
  const successRate = t.runs ? Math.round((t.completed / t.runs) * 100) + '%' : '-';
  el.innerHTML = [
    ['Users', t.users], ['Accounts', t.accounts], ['Sessions', t.runs],
    ['Today', t.runsToday], ['Active schedules', t.activeSchedules],
    ['Success rate', successRate], ['Minutes trained', t.minutesTrained],
  ].map(([k, v]) => `<div class="stat-tile"><div class="stat-v">${esc(v)}</div><div class="stat-k">${esc(k)}</div></div>`).join('');
}

function renderRecent() {
  const el = $('#recentRuns');
  if (!el) return;
  if (state.user.plan !== 'owner' || !state.adminOverview) { el.innerHTML = ''; return; }
  const rows = state.adminOverview.recent || [];
  el.innerHTML = rows.length ? rows.map((r) => {
    const chip = STATUS_CHIP[r.status] || ['dim', r.status];
    const bits = [];
    if (r.minutes != null) bits.push(r.minutes + ' min');
    if (r.accuracy != null) bits.push(r.accuracy + '%');
    return `<div class="recent-row">
      <span class="rid">#${r.id}</span>
      <span>${esc(r.email)}</span>
      <span class="chip ${chip[0]}">${chip[1]}</span>
      <span class="muted small">${bits.join(' | ')}${bits.length ? ' | ' : ''}${fmtDT(r.createdAt)}</span>
    </div>`;
  }).join('') : '<div class="empty">No sessions yet.</div>';
}

function renderSettings() {
  const input = $('#webhookInput');
  if (document.activeElement !== input) input.value = state.user.discordWebhook || '';
  const nameInput = $('#displayNameInput');
  if (nameInput && document.activeElement !== nameInput) nameInput.value = state.user.displayName || '';
  const extServer = $('#extServerInput');
  if (extServer && !extServer.value) extServer.value = location.origin;
  const extToken = $('#extTokenInput');
  if (extToken && document.activeElement !== extToken) extToken.value = state.extToken || '';
}

function render() {
  if (!state) return;
  renderGreeting();
  renderDriver();
  renderRole();
  renderAccounts();
  renderSchedules();
  renderRuns();
  renderSettings();
  renderUsers();
  renderOwnerStats();
  renderRecent();
}

async function refresh() {
  try {
    state = await api('/api/state');
    if (!state.extToken) {
      try { state.extToken = (await api('/api/extension/token')).token; } catch { state.extToken = ''; }
    }
    if (state.user.plan === 'owner') {
      try { state.adminUsers = (await api('/api/admin/users')).users; } catch { state.adminUsers = null; }
      try { state.adminOverview = await api('/api/admin/overview'); } catch { state.adminOverview = null; }
    }
    render();
  } catch (e) {
    if (e.message !== 'Signed out.') console.error(e);
  }
}

function renderRole() {
  const role = state.user.plan;
  const lim = state.limits || {};
  const usage = state.usage || {};
  const chips = { free: 'dim', full: 'info', owner: 'warn' };
  let html = `Plan: <span class="chip ${chips[role] || 'dim'}">${esc(role)}</span>`;
  if (role === 'free') {
    html += ` <span class="muted small">| ${usage.accounts}/${lim.accounts} accounts | ${usage.schedules}/${lim.schedules} schedules | ${lim.runsPerDay} sessions/day | Discord needs Full</span>`;
  } else {
    html += ' <span class="muted small">| accounts, schedules and sessions unlimited' + (role === 'owner' ? ' | admin tools on' : '') + '</span>';
  }
  $('#roleBanner').innerHTML = html;
}

function renderUsers() {
  const card = $('#ownerCard');
  if (!card) return;
  if (state.user.plan !== 'owner') { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  const box = $('#userList');
  if (!state.adminUsers) { box.innerHTML = '<div class="empty">Loading users...</div>'; return; }
  box.innerHTML = state.adminUsers.map((u) => `
    <div class="account-row">
      <span class="name">${esc(u.email)}</span>
      <span class="muted small">${u.accounts} accounts | ${u.runs} sessions</span>
      <span class="spacer"></span>
      ${['free', 'full', 'owner'].map((r) =>
        `<button class="btn subtle${u.plan === r ? ' active' : ''}" data-act="setRole" data-id="${u.id}" data-role="${r}"${u.plan === r ? ' disabled' : ''}>${r}</button>`
      ).join('')}
    </div>`).join('');
}

// ---------- actions ----------
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  try {
    switch (btn.dataset.act) {
      case 'use':
        await api(`/api/accounts/${id}/use`, { method: 'POST' });
        toast('Account marked in use.');
        break;
      case 'reconnect': {
        const pw = prompt('Current Membean password:');
        if (!pw) return;
        await api(`/api/accounts/${id}/reconnect`, { method: 'POST', body: JSON.stringify({ password: pw }) });
        toast('Account reconnected.');
        break;
      }
      case 'delAccount':
        if (!confirm('Delete this account? Its schedules are removed too.')) return;
        await api(`/api/accounts/${id}/delete`, { method: 'POST' });
        toast('Account deleted.');
        break;
      case 'cancel':
        await api(`/api/runs/${id}/cancel`, { method: 'POST' });
        toast('Cancel requested.');
        break;
      case 'toggleSched':
        await api(`/api/schedules/${id}/toggle`, { method: 'POST' });
        break;
      case 'delSched':
        await api(`/api/schedules/${id}/delete`, { method: 'POST' });
        toast('Schedule deleted.');
        break;
      case 'setRole':
        await api(`/api/admin/users/${id}/role`, { method: 'POST', body: JSON.stringify({ role: btn.dataset.role }) });
        toast('Role updated.');
        break;
    }
    if (btn.dataset.act === 'use' || btn.dataset.act === 'delAccount') await loadAssessments();
    await refresh();
  } catch (err) {
    toast(err.message);
  }
});

$('#accountForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#accountError');
  err.textContent = '';
  try {
    await api('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        label: $('#accLabel').value,
        username: $('#accUser').value,
        password: $('#accPass').value,
      }),
    });
    $('#accountForm').reset();
    toast('Membean account linked.');
    await refresh();
    await loadAssessments();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

$('#sessionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#sessionError');
  err.textContent = '';
  try {
    const body = {
      duration: Number($('#duration').value),
      accMin: Number($('#accMin').value),
      accMax: Number($('#accMax').value),
      qdMin: Number($('#qdMin').value),
      qdMax: Number($('#qdMax').value),
      ldMin: Number($('#ldMin').value),
      ldMax: Number($('#ldMax').value),
      learnMode: $('#learnMode').value,
    };
    await api('/api/runs', { method: 'POST', body: JSON.stringify(body) });
    toast('Session queued - watch it on the right.');
    await refresh();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

function updateScheduleGroups() {
  const type = $('#schedType').value;
  $('#schedOnceGroup').classList.toggle('hidden', type !== 'once');
  $('#schedWindowGroup').classList.toggle('hidden', type === 'once');
  $('#schedWeekdayGroup').classList.toggle('hidden', type !== 'weekly');
}
$('#schedType').addEventListener('change', updateScheduleGroups);

function updateScheduleKind() {
  const kind = $('#schedKind').value;
  $('#schedAssessGroup').classList.toggle('hidden', kind !== 'assessment');
  $('#schedTrainGroup').classList.toggle('hidden', kind === 'assessment');
}
$('#schedKind').addEventListener('change', updateScheduleKind);

function updateAssessRange() {
  $('#assessRangeGroup').classList.toggle('hidden', $('#assessTiming').value !== 'range');
}
$('#assessTiming').addEventListener('change', updateAssessRange);
$('#assessScore').addEventListener('input', () => {
  $('#assessScoreOut').textContent = `${$('#assessScore').value}%`;
});
$('#assessRefresh').addEventListener('click', () => loadAssessments());

$('#assessForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#assessError');
  err.textContent = '';
  try {
    await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'assessment',
        mode: $('#assessMode').value,
        assessmentId: $('#assessSelect').value,
        targetScore: Number($('#assessScore').value),
        timing: $('#assessTiming').value,
        timingMin: Number($('#assessMin').value),
        timingMax: Number($('#assessMax').value),
      }),
    });
    toast('Assessment queued - watch it on the right.');
    await refresh();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

$('#scheduleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#schedError');
  err.textContent = '';
  try {
    const type = $('#schedType').value;
    const body = {
      kind: $('#schedKind').value,
      type,
      runAt: $('#schedRunAt').value,
      timeStart: $('#schedStart').value,
      timeEnd: $('#schedEnd').value,
      weekdays: [...document.querySelectorAll('.weekdayBox:checked')].map((c) => Number(c.value)),
    };
    if (body.kind === 'assessment') {
      body.assessmentId = $('#schedAssessTarget').value;
      body.targetScore = Number($('#schedAssessScore').value);
      body.confirm = $('#schedAssessConfirm').checked;
    } else {
      Object.assign(body, {
      duration: Number($('#schedDuration').value),
      accMin: Number($('#schedAccMin').value),
      accMax: Number($('#schedAccMax').value),
      qdMin: Number($('#schedQdMin').value),
      qdMax: Number($('#schedQdMax').value),
      ldMin: Number($('#schedLdMin').value),
      ldMax: Number($('#schedLdMax').value),
      learnMode: $('#schedLearnMode').value,
      });
    }
    await api('/api/schedules', { method: 'POST', body: JSON.stringify(body) });
    toast('Schedule saved.');
    await refresh();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#settingsError');
  err.textContent = '';
  try {
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ discordWebhook: $('#webhookInput').value, displayName: $('#displayNameInput').value }),
    });
    toast('Settings saved.');
    await refresh();
  } catch (ex) {
    err.textContent = ex.message;
  }
});

$('#extRegenBtn').addEventListener('click', async () => {
  const err = $('#extError');
  err.textContent = '';
  try {
    const r = await api('/api/extension/token/regenerate', { method: 'POST' });
    state.extToken = r.token;
    $('#extTokenInput').value = r.token;
    toast('New extension token generated.');
  } catch (ex) {
    err.textContent = ex.message;
  }
});

// ---------- boot ----------
wirePair('acc', '%');
wirePair('qd', 's');
wirePair('ld', 's');
updateScheduleGroups();
updateScheduleKind();
updateAssessRange();
$('#assessScoreOut').textContent = `${$('#assessScore').value}%`;
await refresh();
loadAssessments();
pollTimer = setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, 2500);
