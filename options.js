'use strict';

/* ============================================================
 * Google LinkedIn Bulk Lead Finder — options page
 * Saves default run settings + the Google domain to storage.
 * The popup reads these defaults and can override them per run.
 * ============================================================ */

const KEY_SETTINGS = 'glbf_settings';

const DEFAULT_SETTINGS = {
  pagesPerQuery: 5,
  delayPage: 5,
  delayQuery: 5,
  googleDomain: 'google.com.pk'
};

function clampInt(v, min, max, fb) {
  v = parseInt(v, 10);
  if (isNaN(v)) return fb;
  return Math.min(max, Math.max(min, v));
}

async function load() {
  const r = await chrome.storage.local.get(KEY_SETTINGS);
  const s = Object.assign({}, DEFAULT_SETTINGS, r[KEY_SETTINGS] || {});
  document.getElementById('pages').value = s.pagesPerQuery;
  document.getElementById('delayPage').value = String(s.delayPage);
  document.getElementById('delayQuery').value = String(s.delayQuery);
  document.getElementById('domain').value = s.googleDomain;
}

async function save() {
  const settings = {
    pagesPerQuery: clampInt(document.getElementById('pages').value, 1, 20, 5),
    delayPage: clampInt(document.getElementById('delayPage').value, 3, 15, 5),
    delayQuery: clampInt(document.getElementById('delayQuery').value, 3, 15, 5),
    googleDomain: document.getElementById('domain').value
  };
  await chrome.storage.local.set({ [KEY_SETTINGS]: settings });
  const status = document.getElementById('saveStatus');
  status.textContent = 'Saved.';
  clearTimeout(save._t);
  save._t = setTimeout(function () { status.textContent = ''; }, 2200);
}

document.addEventListener('DOMContentLoaded', function () {
  load();
  document.getElementById('btnSave').addEventListener('click', save);
});
