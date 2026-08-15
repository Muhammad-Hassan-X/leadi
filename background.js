'use strict';

/* ============================================================
 * Google LinkedIn Bulk Lead Finder — background service worker
 * Main automation controller. Keeps state in chrome.storage.local
 * so the popup can close while the process keeps running.
 * ============================================================ */

const KEYS = {
  settings: 'glbf_settings',
  state: 'glbf_state',
  results: 'glbf_results',
  history: 'glbf_history'
};

const WATCHDOG_ALARM = 'glbf_watchdog';
const WATCHDOG_MINUTES = 1.5; // must stay >= 0.5 (chrome.alarms minimum)

const DEFAULT_SETTINGS = {
  pagesPerQuery: 5,
  delayPage: 5,
  delayQuery: 5,
  googleDomain: 'google.com.pk'
};

function defaultState() {
  return {
    running: false,
    paused: false,
    stopped: false,
    status: 'Ready',
    queryIndex: 0,
    pageIndex: 1,
    pagesPerQuery: 5,
    queries: [],
    currentQuery: '',
    currentUrl: '',
    tabId: null,
    pendingAction: null,
    awaitingPageData: false,
    awaitingWait: false,
    totals: {
      found: 0,
      unique: 0,
      duplicates: 0,
      errors: 0,
      pagesCompleted: 0,
      queriesCompleted: 0,
      captchaDetected: false
    }
  };
}

let settings = null;
let state = null;
let resultsCache = null;

/* ---------- storage helpers ---------- */
function storageGet(key, fallback) {
  return chrome.storage.local.get(key).then(function (r) {
    return r[key] !== undefined ? r[key] : fallback;
  });
}
function storageSet(key, val) {
  return chrome.storage.local.set({ [key]: val });
}

async function ensureLoaded() {
  if (settings === null) {
    settings = Object.assign({}, DEFAULT_SETTINGS, await storageGet(KEYS.settings, {}));
  }
  if (state === null) {
    const stored = await storageGet(KEYS.state, null);
    state = Object.assign(defaultState(), stored || {});
  }
  return state;
}
async function getResults() {
  if (resultsCache === null) resultsCache = await storageGet(KEYS.results, []);
  return resultsCache;
}
async function saveState() {
  try { await storageSet(KEYS.state, state); } catch (e) { /* ignore */ }
}
async function saveSettings() {
  try { await storageSet(KEYS.settings, settings); } catch (e) { /* ignore */ }
}

function clampInt(v, min, max, fb) {
  v = parseInt(v, 10);
  if (isNaN(v)) return fb;
  return Math.min(max, Math.max(min, v));
}

/* ---------- toolbar badge feedback ---------- */
function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text || '' });
    if (color) chrome.action.setBadgeBackgroundColor({ color: color });
  } catch (e) { /* ignore */ }
}

/* ---------- URL helpers ---------- */
function isGoogleUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    return /(^|\.)google\.(co\.[a-z]{2}|com\.[a-z]{2}|com|net|ae|ca|[a-z]{2})$/i.test(u.hostname);
  } catch (e) {
    return false;
  }
}

/* Compare the search query + start offset of two Google page URLs.
 * Google may redirect between www / country domains, but the q= and
 * start= parameters are preserved, which lets us reject stale messages
 * from a previously visited page. */
function pagesMatch(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.pathname.indexOf('/search') === -1 || ub.pathname.indexOf('/search') === -1) return false;
    return ua.searchParams.get('q') === ub.searchParams.get('q') &&
      ua.searchParams.get('start') === ub.searchParams.get('start');
  } catch (e) {
    return false;
  }
}

function buildSearchUrl(query, page) {
  const domain = (settings && settings.googleDomain) || DEFAULT_SETTINGS.googleDomain;
  const base = 'https://www.' + domain + '/search';
  const params = new URLSearchParams({ q: query, num: '10' });
  if (page > 1) params.set('start', String((page - 1) * 10));
  return base + '?' + params.toString();
}

/* ---------- watchdog ---------- */
function setWatchdog() {
  try { chrome.alarms.create(WATCHDOG_ALARM, { delayInMinutes: WATCHDOG_MINUTES }); } catch (e) { /* ignore */ }
}
function clearWatchdog() {
  try { chrome.alarms.clear(WATCHDOG_ALARM); } catch (e) { /* ignore */ }
}

/* ---------- tab management ---------- */
async function ensureTab() {
  if (state.tabId != null) {
    try {
      const t = await chrome.tabs.get(state.tabId);
      if (t && t.id) return t.id;
    } catch (e) { /* tab gone, create a new one */ }
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  state.tabId = tab.id;
  await saveState();
  return tab.id;
}

async function navigateTo(url, nextPage) {
  await ensureLoaded();
  if (!isGoogleUrl(url)) {
    url = buildSearchUrl(state.currentQuery || (state.queries[state.queryIndex] || ''), state.pageIndex || 1);
  }
  if (nextPage != null) state.pageIndex = nextPage;
  state.currentUrl = url;
  state.currentQuery = state.currentQuery || (state.queries[state.queryIndex] || '');
  state.status = 'Loading Google page ' + state.pageIndex + ' ...';
  state.awaitingPageData = true;
  state.awaitingWait = false;
  clearWatchdog();
  setWatchdog();
  await saveState();
  const id = await ensureTab();
  try {
    await chrome.tabs.update(id, { url: url, active: true });
  } catch (e) {
    state.totals.errors += 1;
    state.status = 'Navigation failed: ' + e.message;
    await saveState();
  }
}

/* ---------- automation logic ---------- */
async function addResults(items) {
  const res = await getResults();
  const existing = new Set(res.map(function (r) { return r.linkedin_url; }));
  let duplicates = 0;
  let added = 0;
  const page = state.pageIndex;
  const query = state.currentQuery || '';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || !it.linkedin_url) continue;
    if (existing.has(it.linkedin_url)) { duplicates++; continue; }
    existing.add(it.linkedin_url);
    res.push({
      query: query,
      page: page,
      name: it.name || '',
      title: it.title || '',
      company: it.company || '',
      linkedin_url: it.linkedin_url,
      description: it.description || '',
      source: 'Google',
      collected_at: new Date().toISOString(),
      status: 'new',
      decision_maker: !!it.decision_maker,
      industry_match: !!it.industry_match,
      location_match: !!it.location_match,
      export_related: !!it.export_related,
      lead_score: Number(it.lead_score) || 0
    });
    added++;
  }
  if (added) {
    resultsCache = res;
    await storageSet(KEYS.results, res);
  }
  return { added: added, duplicates: duplicates };
}

function computeNextAction(nextUrl) {
  const totalQueries = state.queries.length;
  const lastQuery = state.queryIndex >= totalQueries - 1;
  const lastPage = state.pageIndex >= state.pagesPerQuery;
  if (lastQuery && lastPage) {
    return { kind: 'finish' };
  }
  if (!lastPage) {
    let url = (nextUrl && isGoogleUrl(nextUrl)) ? nextUrl : buildSearchUrl(state.currentQuery, state.pageIndex + 1);
    return { kind: 'navigate', url: url, nextPage: state.pageIndex + 1, delay: clampInt(settings.delayPage, 3, 15, 5) };
  }
  state.queryIndex += 1;
  state.pageIndex = 1;
  state.totals.queriesCompleted = state.queryIndex;
  state.currentQuery = state.queries[state.queryIndex] || '';
  return {
    kind: 'navigate',
    url: buildSearchUrl(state.currentQuery, 1),
    nextPage: 1,
    delay: clampInt(settings.delayQuery, 3, 15, 5)
  };
}

async function executePendingAction() {
  await ensureLoaded();
  const action = state.pendingAction;
  state.pendingAction = null;
  if (!action) return;
  if (action.kind === 'finish') { finishRun(); return; }
  await navigateTo(action.url, action.nextPage);
}

async function onPageData(msg) {
  if (!state.running) return;
  if (!state.awaitingPageData) return;
  // Ignore stale messages from a previously visited page.
  if (msg.url && !pagesMatch(msg.url, state.currentUrl)) return;
  state.awaitingPageData = false;
  clearWatchdog();

  if (msg.captcha) {
    state.running = false;
    state.paused = false;
    state.stopped = true;
    state.pendingAction = null;
    state.awaitingWait = false;
    state.totals.captchaDetected = true;
    state.status = 'Google verification/CAPTCHA detected. Automation paused for safety.';
    setBadge('CAPTCHA', '#dc2626');
    await saveState();
    return;
  }

  if (msg.consent) {
    state.running = false;
    state.paused = false;
    state.stopped = true;
    state.pendingAction = null;
    state.awaitingWait = false;
    state.status = 'Google consent page detected. Complete it once in the tab, then press RESUME.';
    setBadge('CONSENT', '#d97706');
    await saveState();
    return;
  }

  if (msg.results && msg.results.length) {
    const added = await addResults(msg.results);
    state.totals.duplicates += added.duplicates;
    state.totals.found += added.added + added.duplicates;
  }
  if (msg.error) state.totals.errors += 1;
  state.totals.pagesCompleted += 1;

  const action = computeNextAction(msg.nextUrl);
  state.pendingAction = action;

  if (action.kind === 'finish') {
    await saveState();
    finishRun();
    return;
  }
  if (state.paused) {
    state.status = 'Paused';
    await saveState();
    return;
  }

  const seconds = clampInt(action.delay, 3, 15, 5) + (Math.random() * 2);
  state.status = 'Waiting ' + seconds.toFixed(1) + 's ...';
  state.awaitingWait = true;
  await saveState();

  // Watchdog for the wait period as well — if the content script dies,
  // the alarm fires and we execute the pending action.
  setWatchdog();

  try {
    await chrome.tabs.sendMessage(state.tabId, { type: 'DO_WAIT', seconds: seconds });
  } catch (e) {
    // content script unavailable — continue immediately
    state.awaitingWait = false;
    await saveState();
    executePendingAction();
  }
}

async function onWaitDone() {
  if (!state.running || state.paused) return;
  if (!state.awaitingWait) return;
  state.awaitingWait = false;
  await saveState();
  executePendingAction();
}

async function finishRun() {
  await ensureLoaded();
  clearWatchdog();
  state.running = false;
  state.paused = false;
  state.stopped = false;
  state.awaitingPageData = false;
  state.awaitingWait = false;
  state.totals.queriesCompleted = state.queries.length;
  state.totals.unique = (await getResults()).length;
  state.status = 'Finished';
  setBadge('', null);
  await saveState();
}

/* ---------- commands from popup ---------- */
async function startRun(req) {
  await ensureLoaded();
  const queries = (req.queries || []).map(function (q) { return String(q).trim(); }).filter(Boolean);
  if (!queries.length) throw new Error('Enter at least one query.');

  settings = Object.assign({}, settings, {
    pagesPerQuery: clampInt(req.pagesPerQuery, 1, 20, 5),
    delayPage: clampInt(req.delayPage, 3, 15, 5),
    delayQuery: clampInt(req.delayQuery, 3, 15, 5),
    googleDomain: req.googleDomain || settings.googleDomain || DEFAULT_SETTINGS.googleDomain
  });
  await saveSettings();

  const results = await getResults();
  const unique = new Set(results.map(function (r) { return r.linkedin_url; })).size;

  state = Object.assign(defaultState(), {
    running: true,
    paused: false,
    stopped: false,
    status: 'Starting',
    queryIndex: 0,
    pageIndex: 1,
    pagesPerQuery: settings.pagesPerQuery,
    queries: queries,
    currentQuery: queries[0],
    currentUrl: '',
    totals: {
      found: results.length,
      unique: unique,
      duplicates: 0,
      errors: 0,
      pagesCompleted: 0,
      queriesCompleted: 0,
      captchaDetected: false
    }
  });
  await saveState();
  setBadge('ON', '#16a34a');
  const url = buildSearchUrl(queries[0], 1);
  // Await the full navigation so the service worker stays alive until the
  // Google tab is actually created and updated (prevents a silent no-op).
  await navigateTo(url, 1);
}

async function pauseRun() {
  await ensureLoaded();
  if (!state.running) return;
  state.paused = true;
  state.status = 'Paused';
  setBadge('II', '#d97706');
  if (state.awaitingWait && state.tabId != null) {
    try { await chrome.tabs.sendMessage(state.tabId, { type: 'ABORT_WAIT' }); } catch (e) { /* ignore */ }
  }
  await saveState();
}

async function resumeRun() {
  await ensureLoaded();
  if (state.stopped) {
    state.stopped = false;
    state.running = true;
    state.paused = false;
    state.pendingAction = null;
    state.awaitingWait = false;
    if (!state.queries.length) {
      state.status = 'No saved queries. Press START.';
      await saveState();
      return;
    }
    state.currentQuery = state.queries[state.queryIndex] || '';
    state.status = 'Resuming ...';
    await saveState();
    navigateTo(buildSearchUrl(state.currentQuery, state.pageIndex), state.pageIndex);
    return;
  }
  if (!state.running) return;
  state.paused = false;
  state.status = 'Resuming ...';
  setBadge('ON', '#16a34a');
  await saveState();
  if (state.pendingAction) {
    executePendingAction();
  } else {
    state.awaitingPageData = true;
    setWatchdog();
    await saveState();
  }
}

async function stopRun() {
  await ensureLoaded();
  clearWatchdog();
  state.running = false;
  state.paused = false;
  state.stopped = true;
  state.awaitingPageData = false;
  state.awaitingWait = false;
  state.status = 'Stopped - data preserved. Use RESUME to continue from saved position.';
  setBadge('OFF', '#dc2626');
  if (state.tabId != null) {
    try { await chrome.tabs.sendMessage(state.tabId, { type: 'ABORT_WAIT' }); } catch (e) { /* ignore */ }
  }
  await saveState();
}

async function clearResults() {
  resultsCache = [];
  await storageSet(KEYS.results, []);
  await ensureLoaded();
  if (state) {
    state.totals.found = 0;
    state.totals.unique = 0;
    state.totals.duplicates = 0;
    await saveState();
  }
}

/* ---------- message routing ---------- */
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  handleMessage(msg, sender)
    .then(function (res) {
      try { sendResponse(res || { ok: true }); } catch (e) { /* ignore */ }
    })
    .catch(function (err) {
      try { sendResponse({ ok: false, error: String((err && err.message) || err) }); } catch (e) { /* ignore */ }
    });
  return true; // async response
});

async function handleMessage(msg, sender) {
  await ensureLoaded();
  if (!msg || !msg.type) return { ok: false, error: 'Unknown message' };

  if (msg.type === 'PAGE_DATA' || msg.type === 'WAIT_DONE') {
    if (sender && sender.tab && state.tabId != null && sender.tab.id !== state.tabId) return;
  }

  switch (msg.type) {
    case 'PAGE_DATA': await onPageData(msg); return;
    case 'WAIT_DONE': await onWaitDone(); return;
    case 'CONTENT_READY': return;
    case 'START': await startRun(msg); return;
    case 'PAUSE': await pauseRun(); return;
    case 'RESUME': await resumeRun(); return;
    case 'STOP': await stopRun(); return;
    case 'CLEAR_RESULTS': await clearResults(); return;
    case 'GET_STATE': {
      let tabExists = false;
      if (state && state.tabId != null) {
        try {
          const t = await chrome.tabs.get(state.tabId);
          tabExists = !!(t && t.id);
        } catch (e) { tabExists = false; }
      }
      return {
        ok: true,
        state: state,
        settings: settings,
        resultsCount: (await getResults()).length,
        tabExists: tabExists
      };
    }
    default:
      return { ok: false, error: 'Unknown message type: ' + msg.type };
  }
}

/* ---------- alarm (watchdog for stuck pages) ---------- */
chrome.alarms.onAlarm.addListener(async function (alarm) {
  if (!alarm || alarm.name !== WATCHDOG_ALARM) return;
  await ensureLoaded();
  if (!state.running || state.paused || state.stopped) return;

  if (state.awaitingPageData) {
    state.totals.errors += 1;
    state.status = 'Page load timeout - skipped (error recorded)';
    state.awaitingPageData = false;
    const action = computeNextAction(null);
    state.pendingAction = action;
    if (action.kind === 'finish') {
      await saveState();
      finishRun();
      return;
    }
    await saveState();
    navigateTo(action.url, action.nextPage);
  } else if (state.awaitingWait) {
    state.awaitingWait = false;
    await saveState();
    executePendingAction();
  }
});

/* ---------- tab events ---------- */
chrome.tabs.onRemoved.addListener(async function (tabId) {
  await ensureLoaded();
  if (tabId !== state.tabId || !state.running) return;
  state.tabId = null;
  state.running = false;
  state.stopped = true;
  state.awaitingPageData = false;
  state.awaitingWait = false;
  clearWatchdog();
  state.status = 'Automation tab was closed - stopped. Press RESUME to continue.';
  await saveState();
});

chrome.tabs.onUpdated.addListener(function (tabId, info) {
  if (!state || tabId !== state.tabId) return;
  if (info.status === 'complete' && state.running && !state.paused && state.awaitingPageData) {
    setTimeout(async function () {
      await ensureLoaded();
      if (!state.awaitingPageData) return;
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT' });
      } catch (e) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content.js'] });
        } catch (e2) { /* watchdog will handle */ }
      }
    }, 2200);
  }
});

/* ---------- error surfacing (never fail silently) ---------- */
async function reportError(label, err) {
  try {
    await ensureLoaded();
    const msg = label + ': ' + String((err && err.message) || err);
    state.totals.errors += 1;
    if (state.running) state.status = msg;
    await saveState();
  } catch (e) { /* ignore */ }
}

self.addEventListener('error', function (e) {
  reportError('Extension error', e && e.message ? e : 'Unknown');
});
self.addEventListener('unhandledrejection', function (e) {
  reportError('Unhandled error', e && e.reason ? e.reason : 'Unknown');
});
