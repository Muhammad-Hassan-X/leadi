'use strict';

/* ============================================================
 * Google LinkedIn Bulk Lead Finder — content script
 * Runs on Google search result pages. Extracts public LinkedIn
 * profile links, detects CAPTCHA / unusual traffic and finds the
 * real Google "Next" pagination link.
 * ============================================================ */

(function () {
  if (window.__glbfInjected) return;
  window.__glbfInjected = true;

  const LINKEDIN_ANCHOR_SELECTOR = 'a[href*="linkedin.com/in/"]';
  const SETTLE_DELAY_MS = 1200;

  let extracted = false;
  let waitTimer = null;
  let waitAbort = false;

  function send(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
  }

  /* ---------- URL normalization ---------- */
  function normalizeLinkedInUrl(raw) {
    try {
      const u = new URL(raw, location.href);
      const host = u.hostname.toLowerCase();
      if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;
      const m = u.pathname.match(/^\/in\/([^\/?#]+)\/?$/);
      if (!m) return null;
      return 'https://www.linkedin.com/in/' + m[1];
    } catch (e) {
      return null;
    }
  }

  /* ---------- CAPTCHA detection ---------- */
  function detectCaptcha() {
    const url = location.href;
    if (/\/sorry\//i.test(url)) return true;

    if (document.querySelector(
      '#captcha-form, .g-recaptcha, iframe[src*="recaptcha"], iframe[src*="/sorry/"], #rc-anchor-container, .g-recaptcha-response'
    )) return true;

    if (!document.body || !document.body.innerText) return false;
    const text = document.body.innerText.toLowerCase().replace(/\s+/g, ' ');
    const strongMarkers = [
      'our systems have detected unusual traffic',
      'unusual traffic',
      'not a robot',
      "please confirm you're not a robot",
      'please confirm you are not a robot',
      'enter the characters you see below',
      'automated queries',
      'verify you are human',
      "verify you're a human"
    ];
    return strongMarkers.some(function (m) { return text.indexOf(m) !== -1; });
  }

  /* ---------- Google consent / "before you continue" detection ---------- */
  function detectConsent() {
    if (location.hostname.indexOf('consent.google.') !== -1) return true;
    if (!document.body || !document.body.innerText) return false;
    const text = document.body.innerText.toLowerCase().replace(/\s+/g, ' ');
    return text.indexOf('before you continue to google') !== -1;
  }

  /* ---------- pagination ---------- */
  function findNextUrl() {
    try {
      const anchors = document.querySelectorAll('a');
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        if (a.id === 'pnnext' && a.href) return new URL(a.href, location.href).href;
      }
      const aria = document.querySelector('a[aria-label*="Next"], a[aria-label*="next"]');
      if (aria && aria.href) return new URL(aria.href, location.href).href;
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        if (!a.href) continue;
        const txt = (a.textContent || '').trim();
        if (/^next$/i.test(txt)) {
          try {
            const u = new URL(a.href, location.href);
            if (u.hostname.indexOf('google.') !== -1) return u.href;
          } catch (e) { /* ignore */ }
        }
        if (/next/i.test(txt) && /[?&]start=/.test(a.href)) {
          return new URL(a.href, location.href).href;
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  /* ---------- helpers ---------- */
  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function findContainer(anchor) {
    let el = anchor;
    for (let i = 0; i < 8 && el && el !== document.body; i++) {
      el = el.parentElement;
      if (!el) break;
      const h3 = el.querySelector('h3');
      let width = 0;
      try { width = el.getBoundingClientRect().width; } catch (e) { width = 0; }
      if (h3 && width > 200) return el;
    }
    return null;
  }

  function getHeadingText(anchor) {
    let text = '';
    const container = findContainer(anchor);
    if (container) {
      const h3 = container.querySelector('h3');
      if (h3 && h3.innerText) text = h3.innerText;
    }
    if (!text) text = anchor.textContent;
    text = cleanText(text);
    text = text.replace(/\s*[|–—\-]\s*LinkedIn\s*$/i, '').trim();
    return text;
  }

  function getDescriptionText(anchor) {
    const container = findContainer(anchor);
    if (!container) return '';
    const snippet = container.querySelector('.VwiC3b, [data-sncf], .IsZvec');
    if (snippet && snippet.innerText) return cleanText(snippet.innerText);
    const lines = (container.innerText || '').split('\n')
      .map(function (l) { return cleanText(l); })
      .filter(Boolean);
    const heading = getHeadingText(anchor);
    const urlLine = anchor.href;
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l === heading) continue;
      if (urlLine && l.indexOf('linkedin.com') !== -1 && l.indexOf('/in/') !== -1) continue;
      kept.push(l);
    }
    return cleanText(kept.join(' '));
  }

  /* ---------- name / title / company parsing ---------- */
  const DECISION_KEYWORDS = [
    'managing director',
    'co-founder',
    'international sales manager',
    'commercial director',
    'business development director',
    'business development manager',
    'sales director',
    'sales head',
    'export director',
    'export manager',
    'general manager',
    'founder',
    'ceo',
    'owner',
    'director'
  ];

  function looksLikeCompany(s) {
    s = String(s || '').trim();
    if (s.length < 3) return false;
    if (/^\d+$/.test(s)) return false;
    return true;
  }

  function parseHeading(heading) {
    let name = heading, title = '', company = '';
    const parts = heading.split(/\s+[-–—]\s+/);
    if (parts.length > 1) {
      name = (parts.shift() || '').trim();
      let role = parts.join(' - ').trim();
      if (role) {
        const atIdx = role.lastIndexOf(' at ');
        if (atIdx > -1) {
          title = role.slice(0, atIdx).trim();
          const companyPart = role.slice(atIdx + 4).trim();
          if (companyPart && looksLikeCompany(companyPart)) company = companyPart;
          if (!title) title = role;
        } else {
          const dashParts = role.split(/\s+[-–—]\s+/);
          if (dashParts.length > 1) {
            const lastPart = dashParts[dashParts.length - 1].trim();
            const rest = dashParts.slice(0, -1).join(' - ').trim();
            if (lastPart && looksLikeCompany(lastPart)) {
              company = lastPart;
              title = rest;
              role = rest;
            }
          }
          if (!title) {
            const pipeParts = role.split('|').map(function (t) { return t.trim(); });
            if (pipeParts.length > 1) {
              const last = pipeParts[pipeParts.length - 1];
              const firstTitles = pipeParts.slice(0, -1).join(' | ');
              const lastLower = last.toLowerCase();
              const kw = DECISION_KEYWORDS
                .filter(function (k) { return lastLower.indexOf(k) === 0; })
                .sort(function (a, b) { return b.length - a.length; })[0];
              if (kw && lastLower.length > kw.length + 1) {
                const kwOriginal = last.slice(0, kw.length).trim();
                title = firstTitles ? (firstTitles + ' | ' + kwOriginal) : kwOriginal;
                company = last.slice(kw.length).trim().replace(/^(at|of|the)\s+/i, '').trim();
              } else if (looksLikeCompany(last)) {
                company = last;
                title = firstTitles;
              } else {
                title = role;
              }
            } else {
              title = role;
            }
          }
        }
      }
    }
    name = cleanText(name) || heading;
    title = cleanText(title);
    company = cleanText(company);
    return { name: name, title: title, company: company };
  }

  /* ---------- ICP classification (local, rule-based) ---------- */
  const INDUSTRY_KEYWORDS = [
    'himalayan salt', 'pink salt', 'rock salt', 'salt manufacturing',
    'salt factory', 'food manufacturing', 'salt mine', 'salt exporter', 'salt'
  ];
  const LOCATION_KEYWORDS = [
    'quaidabad', 'khushab', 'warcha', 'jauharabad', 'pakistan', 'punjab', 'khewra'
  ];
  const EXPORT_KEYWORDS = [
    'export', 'exporter', 'export manager', 'international sales', 'international business',
    'global sales', 'international market', 'overseas', 'imports', 'exports', 'import'
  ];

  function classify(text) {
    const t = ' ' + String(text || '').toLowerCase() + ' ';
    const hasKw = function (list) {
      return list.some(function (k) { return t.indexOf(k) !== -1; });
    };
    const decision_maker = hasKw(DECISION_KEYWORDS);
    const industry_match = hasKw(INDUSTRY_KEYWORDS);
    const location_match = hasKw(LOCATION_KEYWORDS);
    const export_related = hasKw(EXPORT_KEYWORDS);
    let lead_score = 0;
    if (decision_maker) lead_score += 4;
    if (industry_match) lead_score += 3;
    if (location_match) lead_score += 2;
    if (export_related) lead_score += 1;
    lead_score = Math.min(10, lead_score);
    return {
      decision_maker: decision_maker,
      industry_match: industry_match,
      location_match: location_match,
      export_related: export_related,
      lead_score: lead_score
    };
  }

  /* ---------- result collection ---------- */
  function collectResults() {
    const seen = new Set();
    const results = [];
    const anchors = document.querySelectorAll(LINKEDIN_ANCHOR_SELECTOR);
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      const url = normalizeLinkedInUrl(a.href);
      if (!url) continue;
      if (seen.has(url)) continue;

      const heading = getHeadingText(a);
      const parsed = parseHeading(heading);
      const description = getDescriptionText(a);
      const classified = classify(parsed.name + ' ' + parsed.title + ' ' + parsed.company + ' ' + description);

      seen.add(url);
      results.push({
        name: parsed.name,
        title: parsed.title,
        company: parsed.company,
        linkedin_url: url,
        description: description,
        decision_maker: classified.decision_maker,
        industry_match: classified.industry_match,
        location_match: classified.location_match,
        export_related: classified.export_related,
        lead_score: classified.lead_score
      });
    }
    return results;
  }

  /* ---------- extraction entry ---------- */
  function runExtraction() {
    if (extracted) return;
    extracted = true;

    if (document.readyState !== 'complete') {
      window.addEventListener('load', function () {
        setTimeout(runExtractionNow, SETTLE_DELAY_MS);
      });
      return;
    }
    setTimeout(runExtractionNow, SETTLE_DELAY_MS);
  }

  function runExtractionNow() {
    if (detectCaptcha()) {
      send({ type: 'PAGE_DATA', captcha: true, results: [], url: location.href });
      return;
    }
    if (detectConsent()) {
      send({ type: 'PAGE_DATA', consent: true, results: [], url: location.href });
      return;
    }
    const results = collectResults();
    const nextUrl = findNextUrl();
    send({ type: 'PAGE_DATA', results: results, nextUrl: nextUrl, url: location.href });
  }

  /* ---------- wait (delay) support ---------- */
  function doWait(seconds) {
    return new Promise(function (resolve) {
      let done = false;
      function finish() {
        if (done) return;
        done = true;
        clearTimeout(waitTimer);
        clearInterval(iv);
        resolve();
      }
      waitTimer = setTimeout(finish, (seconds || 5) * 1000);
      const iv = setInterval(function () { if (waitAbort) finish(); }, 200);
    });
  }

  /* ---------- messages from background ---------- */
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    if (msg.type === 'EXTRACT') {
      if (!extracted) runExtraction();
      try { sendResponse({ ok: true }); } catch (e) { /* ignore */ }
      return false;
    }
    if (msg.type === 'DO_WAIT') {
      waitAbort = false;
      doWait(msg.seconds).then(function () { send({ type: 'WAIT_DONE' }); });
      try { sendResponse({ ok: true }); } catch (e) { /* ignore */ }
      return false;
    }
    if (msg.type === 'ABORT_WAIT') {
      waitAbort = true;
      try { sendResponse({ ok: true }); } catch (e) { /* ignore */ }
      return false;
    }
    return false;
  });

  /* ---------- start ---------- */
  runExtraction();
})();
