'use strict';

/* ============================================================
 * Google LinkedIn Bulk Lead Finder — popup UI
 * The popup is only the UI/controller. All automation runs in
 * the background service worker so it survives popup close.
 * ============================================================ */

const $ = function (s) { return document.querySelector(s); };

const KEYS = {
  settings: 'glbf_settings',
  state: 'glbf_state',
  results: 'glbf_results',
  history: 'glbf_history'
};

const DEFAULT_SETTINGS = {
  pagesPerQuery: 5,
  delayPage: 5,
  delayQuery: 5,
  googleDomain: 'google.com.pk'
};

let settings = Object.assign({}, DEFAULT_SETTINGS);
let state = null;
let results = [];

function get(k, fb) {
  return chrome.storage.local.get(k).then(function (r) { return r[k] !== undefined ? r[k] : fb; });
}
function set(k, v) {
  return chrome.storage.local.set({ [k]: v });
}
function sendMsg(m) {
  return chrome.runtime.sendMessage(m);
}
function clampInt(v, min, max, fb) {
  v = parseInt(v, 10);
  if (isNaN(v)) return fb;
  return Math.min(max, Math.max(min, v));
}

function showToast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(function () { t.classList.add('hidden'); }, 2600);
}

/* Shows any popup script error at the top so nothing fails silently. */
function showFatal(text) {
  const el = $('#fatalError');
  if (el) {
    el.textContent = text;
    el.classList.remove('hidden');
  }
}

window.addEventListener('error', function (e) {
  showFatal('Popup script error: ' + ((e && e.message) || 'Unknown error') +
    (e && e.filename ? '\nFile: ' + e.filename : '') +
    (e && e.lineno ? '\nLine: ' + e.lineno : ''));
});

/* ---------- rendering ---------- */
function render() {
  const totals = (state && state.totals) || { found: 0, unique: 0, duplicates: 0, errors: 0, pagesCompleted: 0, queriesCompleted: 0 };

  // status
  const statusText = $('#statusText');
  const statusDot = $('#statusDot');
  statusText.textContent = (state && state.status) || 'Ready';
  statusDot.className = 'dot';
  if (state) {
    if (state.running && state.paused) statusDot.classList.add('paused');
    else if (state.running) statusDot.classList.add('running');
    else if (state.stopped || state.totals.captchaDetected) statusDot.classList.add('error');
    else if (state.status === 'Finished') statusDot.classList.add('finished');
    else statusDot.classList.add('paused');
  }

  // progress
  const totalQueries = (state && state.queries.length) || 0;
  const pagesPerQuery = (state && state.pagesPerQuery) || 1;
  const totalSteps = totalQueries * pagesPerQuery;
  let done = 0;
  if (state && totalSteps) {
    done = (state.queryIndex * pagesPerQuery) + (state.pageIndex - 1);
    done = Math.min(Math.max(done, 0), totalSteps);
  }
  const pct = totalSteps ? Math.round((done / totalSteps) * 100) : 0;
  $('#progressFill').style.width = pct + '%';
  $('#progressLabel').textContent = pct + '%';

  // counters
  $('#curQuery').textContent = state ? (state.queryIndex + 1) + ' / ' + (totalQueries || 0) : '- / -';
  $('#curPage').textContent = state ? state.pageIndex + ' / ' + pagesPerQuery : '- / -';
  $('#statFound').textContent = totals.found || 0;
  $('#statUnique').textContent = (totals.unique !== undefined ? totals.unique : results.length);
  $('#statDuplicates').textContent = totals.duplicates || 0;
  $('#statErrors').textContent = totals.errors || 0;
  $('#statQueriesDone').textContent = totals.queriesCompleted || 0;
  $('#statPagesDone').textContent = totals.pagesCompleted || 0;

  $('#currentQueryText').textContent = (state && state.currentQuery) || '-';
  $('#currentUrlText').textContent = (state && state.currentUrl) || '-';
  $('#resultCount').textContent = results.length ? results.length + ' stored' : '';

  // buttons
  const running = !!(state && state.running);
  const paused = running && state.paused;
  $('#btnStart').disabled = running && !paused;
  $('#btnPause').disabled = !running || paused;
  $('#btnResume').disabled = !(paused || (state && state.stopped && state.queries && state.queries.length));
  $('#btnStop').disabled = !running;

  renderTable();
}

function renderTable() {
  const tbody = $('#resultsTableBody');
  if (!results.length) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="5">No results yet</td></tr>';
    return;
  }
  const rows = results.slice(-25).reverse();
  let html = '';
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const score = Number(r.lead_score) || 0;
    const hot = score >= 7;
    const url = encodeURI(r.linkedin_url);
    html += '<tr>' +
      '<td title="' + esc(r.name) + '">' + esc(r.name) + '</td>' +
      '<td title="' + esc(r.title) + '">' + esc(r.title) + '</td>' +
      '<td title="' + esc(r.company) + '">' + esc(r.company) + '</td>' +
      '<td><a href="' + url + '" target="_blank" rel="noopener">Profile</a></td>' +
      '<td><span class="score-badge' + (hot ? ' hot' : '') + '">' + score + '</span></td>' +
      '</tr>';
  }
  tbody.innerHTML = html;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ---------- settings form ---------- */
function applySettingsToForm() {
  $('#pages').value = settings.pagesPerQuery;
  $('#delayPage').value = String(settings.delayPage);
  $('#delayQuery').value = String(settings.delayQuery);
}

function readFormSettings() {
  return {
    pagesPerQuery: clampInt($('#pages').value, 1, 20, 5),
    delayPage: clampInt($('#delayPage').value, 3, 15, 5),
    delayQuery: clampInt($('#delayQuery').value, 3, 15, 5)
  };
}

/* ---------- history ---------- */
async function saveHistory(queries) {
  const hist = await get(KEYS.history, []);
  hist.unshift({
    id: Date.now(),
    ts: new Date().toISOString(),
    queries: queries.slice()
  });
  if (hist.length > 20) hist.length = 20;
  await set(KEYS.history, hist);
}

async function renderHistory() {
  const hist = await get(KEYS.history, []);
  const sel = $('#histSelect');
  if (!hist.length) {
    sel.innerHTML = '<option value="">No saved queries</option>';
    $('#btnLoadHist').disabled = true;
    return;
  }
  let html = '';
  for (let i = 0; i < hist.length; i++) {
    const h = hist[i];
    const d = new Date(h.ts);
    const label = d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) +
      ' (' + h.queries.length + ' queries)';
    html += '<option value="' + i + '">' + esc(label) + '</option>';
  }
  sel.innerHTML = html;
  $('#btnLoadHist').disabled = false;
}

/* ---------- exports ---------- */
function download(filename, content, mime) {
  const blob = new Blob([content], { type: mime + ';charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
}

function csvField(v) {
  v = String(v == null ? '' : v);
  if (/[",\n\r]/.test(v)) {
    return '"' + v.replace(/"/g, '""') + '"';
  }
  return v;
}

function exportCsv() {
  if (!results.length) { showToast('No results to export.'); return; }
  const cols = ['Query', 'Page', 'Name', 'Title', 'Company', 'LinkedIn URL', 'Description',
    'Decision Maker', 'Industry Match', 'Location Match', 'Export Related', 'Lead Score', 'Collected At'];
  const lines = [cols.map(csvField).join(',')];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    lines.push([
      csvField(r.query), csvField(r.page), csvField(r.name), csvField(r.title), csvField(r.company),
      csvField(r.linkedin_url), csvField(r.description),
      r.decision_maker ? 'true' : 'false',
      r.industry_match ? 'true' : 'false',
      r.location_match ? 'true' : 'false',
      r.export_related ? 'true' : 'false',
      csvField(r.lead_score), csvField(r.collected_at)
    ].join(','));
  }
  const date = new Date().toISOString().slice(0, 10);
  download('linkedin_google_leads_' + date + '.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv');
  showToast('CSV exported.');
}

function exportJson() {
  if (!results.length) { showToast('No results to export.'); return; }
  const date = new Date().toISOString().slice(0, 10);
  download('linkedin_google_leads_' + date + '.json', JSON.stringify(results, null, 2), 'application/json');
  showToast('JSON exported.');
}

/* ---------- actions ---------- */
async function onStart() {
  try {
    const queries = $('#queries').value.split('\n').map(function (q) { return q.trim(); }).filter(Boolean);
    if (!queries.length) { showToast('Enter at least one query.'); return; }
    const form = readFormSettings();
    settings = Object.assign({}, settings, form);
    await set(KEYS.settings, settings);
    await saveHistory(queries);
    await sendMsg({ type: 'START', queries: queries, pagesPerQuery: form.pagesPerQuery, delayPage: form.delayPage, delayQuery: form.delayQuery });
    showToast('Started. Watch the Google tab.');
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (msg.indexOf('Receiving end does not exist') !== -1 || msg.indexOf('Could not establish connection') !== -1) {
      $('#swWarning').classList.remove('hidden');
    }
    showToast('Start failed: ' + msg);
  }
}

async function onLoadHistory() {
  const idx = parseInt($('#histSelect').value, 10);
  if (isNaN(idx)) return;
  const hist = await get(KEYS.history, []);
  if (hist[idx]) $('#queries').value = hist[idx].queries.join('\n');
}

/* ---------- diagnostics ---------- */
async function runDiagnostics() {
  const out = $('#diagOutput');
  out.classList.remove('hidden');
  const lines = [];
  lines.push('Diagnostics report:');
  lines.push('-------------------');

  let snap = null;
  try {
    snap = await sendMsg({ type: 'GET_STATE' });
    lines.push('Background worker: REACHABLE');
  } catch (e) {
    lines.push('Background worker: NOT REACHABLE (' + ((e && e.message) || e) + ')');
  }

  const raw = await get(KEYS.state, null);
  lines.push('Stored state exists: ' + (raw ? 'yes' : 'no'));

  if (snap && snap.ok) {
    const s = snap.state;
    lines.push('Status: ' + (s && s.status));
    lines.push('Running: ' + (s ? s.running : '-'));
    lines.push('Paused: ' + (s ? s.paused : '-'));
    lines.push('Stopped: ' + (s ? s.stopped : '-'));
    lines.push('Query ' + (s ? (s.queryIndex + 1) : '-') + ' of ' + (s ? s.queries.length : 0));
    lines.push('Page ' + (s ? s.pageIndex : '-'));
    lines.push('Stored results: ' + snap.resultsCount);
    lines.push('Automation tab exists: ' + (snap.tabExists === true ? 'yes' : 'no'));
    lines.push('Tab id: ' + (s && s.tabId != null ? s.tabId : 'none'));
    lines.push('Google domain: ' + (snap.settings && snap.settings.googleDomain));
    lines.push('Pages per query: ' + (snap.settings && snap.settings.pagesPerQuery));
    lines.push('Total errors recorded: ' + (s && s.totals ? s.totals.errors : 0));
  }
  lines.push('-------------------');
  lines.push('If worker is REACHABLE but no tab opens, press START and run Diagnose again while it is supposed to be running.');
  out.textContent = lines.join('\n');
}

/* ---------- init ---------- */
async function init() {
  const loadedSettings = await get(KEYS.settings, {});
  settings = Object.assign({}, DEFAULT_SETTINGS, loadedSettings);
  applySettingsToForm();
  await renderHistory();

  const s = await get(KEYS.state, null);
  if (s) state = s;
  results = await get(KEYS.results, []);
  render();

  // Verify the background service worker is reachable; warn if not.
  try {
    const r = await sendMsg({ type: 'GET_STATE' });
    if (r && r.ok && r.state) {
      state = r.state;
      render();
      $('#swWarning').classList.add('hidden');
    }
  } catch (e) {
    $('#swWarning').classList.remove('hidden');
  }

  // background keeps everything updated
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') return;
    if (changes[KEYS.state]) {
      state = changes[KEYS.state].newValue;
      render();
    }
    if (changes[KEYS.results]) {
      results = changes[KEYS.results].newValue || [];
      render();
    }
    if (changes[KEYS.settings]) {
      settings = Object.assign({}, DEFAULT_SETTINGS, changes[KEYS.settings].newValue);
      applySettingsToForm();
    }
  });

  $('#btnStart').addEventListener('click', onStart);
  $('#btnPause').addEventListener('click', function () { sendMsg({ type: 'PAUSE' }).catch(function (e) { showToast('Pause failed: ' + (e.message || e)); }); });
  $('#btnResume').addEventListener('click', function () { sendMsg({ type: 'RESUME' }).catch(function (e) { showToast('Resume failed: ' + (e.message || e)); }); });
  $('#btnStop').addEventListener('click', function () { sendMsg({ type: 'STOP' }).catch(function (e) { showToast('Stop failed: ' + (e.message || e)); }); });
  $('#btnLoadHist').addEventListener('click', onLoadHistory);
  $('#btnExportCsv').addEventListener('click', exportCsv);
  $('#btnExportJson').addEventListener('click', exportJson);
  $('#btnDiagnose').addEventListener('click', runDiagnostics);

  $('#btnClear').addEventListener('click', function () {
    $('#clearModal').classList.remove('hidden');
  });
  $('#btnCancelClear').addEventListener('click', function () {
    $('#clearModal').classList.add('hidden');
  });
  $('#btnConfirmClear').addEventListener('click', async function () {
    $('#clearModal').classList.add('hidden');
    try {
      await sendMsg({ type: 'CLEAR_RESULTS' });
      showToast('Results cleared.');
    } catch (e) {
      showToast('Clear failed: ' + (e.message || e));
    }
  });
}

document.addEventListener('DOMContentLoaded', function () {
  init().catch(function (err) {
    showFatal('Popup init error: ' + ((err && err.message) || err));
  });
});
