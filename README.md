# Google LinkedIn Bulk Lead Finder

A complete, production-ready Chrome extension (Manifest V3) for **bulk Google → LinkedIn lead extraction**.

You enter multiple Google search queries (one per line). The extension automatically:

1. Opens Google in a single dedicated tab.
2. Runs query #1 on page 1.
3. Extracts publicly visible LinkedIn profile results.
4. Follows Google's real **Next** pagination link to page 2, 3, 4, … up to your configured maximum.
5. Moves on to query #2, #3, … until every query is finished.
6. Deduplicates profiles by normalized LinkedIn URL.
7. Stores everything locally (`chrome.storage.local`).
8. Lets you export everything as **CSV** or **JSON** at any time.

No backend. No database. No external API. No Node.js/Python/npm. Everything runs in your browser.

---

## 1. Installation

1. Download / copy this folder (`google-linkedin-bulk-finder`) anywhere on your computer.
2. Open Chrome and go to:

   ```
   chrome://extensions/
   ```

3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked**.
5. Select the project folder (`google-linkedin-bulk-finder`) and click **Select Folder**.
6. The extension icon appears in the toolbar. Click it to open the popup.

> The extension is loaded from the folder itself — do not delete or move the folder while it is installed, or the extension will break.

---

## 2. How to use

1. Click the extension icon.
2. Paste your queries into **Google Queries** — **one query per line**. Example:

   ```
   site:linkedin.com/in "Salt" "Quaidabad" "CEO"
   site:linkedin.com/in "Salt" "Quaidabad" "Founder"
   site:linkedin.com/in "Salt" "Quaidabad" "Owner"
   site:linkedin.com/in "Himalayan Salt" Pakistan "Export Manager"
   site:linkedin.com/in "Pink Salt" Pakistan "Managing Director"
   ```

3. Set **Pages per query** (1–20, default 5).
4. Set **Delay between pages** and **Delay between queries** (3–15 s).
5. Click **START**.
6. A dedicated Google tab will open and the automation runs automatically. You can watch it live in the popup, or close the popup — **the process keeps running in the background service worker**.

---

## 3. Entering bulk queries

- **One query per line.** Blank lines are ignored.
- Queries are executed strictly in order: query 1 fully (all pages), then query 2, etc.
- Your query batches are saved to **search history** automatically. Re-open a previous batch anytime with the **Load previous queries** dropdown.

---

## 4. How pagination works

For each query the extension walks the real Google result pages:

```
Query 1 → Page 1 → Page 2 → Page 3 → … → Page N
Query 2 → Page 1 → Page 2 → Page 3 → … → Page N
… and so on
```

- The **content script finds Google's actual "Next" pagination link** (`a#pnnext`, `aria-label="Next"`, text "Next", …) and sends that URL to the background controller.
- The controller verifies the URL belongs to Google and navigates to it.
- If no Next link is found, it falls back to Google's `start=` parameter (`start=10`, `start=20`, …).

Only **one** Google tab is used. Pages are processed **sequentially** — the extension never opens hundreds of tabs.

---

## 5. Export CSV

Click **Export CSV** in the popup. A file named:

```
linkedin_google_leads_YYYY-MM-DD.csv
```

is downloaded with the columns:

`Query, Page, Name, Title, Company, LinkedIn URL, Description, Decision Maker, Industry Match, Location Match, Export Related, Lead Score, Collected At`

Commas, quotes and newlines are escaped correctly. A UTF-8 BOM is included so Excel opens it correctly.

---

## 6. Export JSON

Click **Export JSON**. A file named:

```
linkedin_google_leads_YYYY-MM-DD.json
```

is downloaded with the full record set pretty-printed (2-space indentation).

Each record looks like:

```json
{
  "query": "site:linkedin.com/in \"Salt\" \"Quaidabad\" \"CEO\"",
  "page": 1,
  "name": "Muhammad Umer Waqas",
  "title": "CEO | Founder",
  "company": "Himalayan Foods",
  "linkedin_url": "https://www.linkedin.com/in/muhammad-umer-waqas-94b75865",
  "description": "CEO | Founder Himalayan Foods · HPCSALT is a multinational company established in 2010…",
  "source": "Google",
  "collected_at": "2026-08-15T10:00:00.000Z",
  "status": "new",
  "decision_maker": true,
  "industry_match": true,
  "location_match": true,
  "export_related": true,
  "lead_score": 10
}
```

---

## 7. Pause / Resume / Stop

- **PAUSE** — halts automation after the current safe operation (current page finishes, then no further navigation). Nothing is lost.
- **RESUME** — continues from the exact **current query and current page**. Never restarts from query 1.
- **STOP** — stops navigation and timers, **preserves all collected data and the current position**. Press **RESUME** later to continue from where you stopped.

> You can close the popup at any time. The automation state and results live in `chrome.storage.local` and are saved after every single step, so a crash or a closed popup never loses data.

---

## 8. CAPTCHA behavior

Google occasionally shows a verification / "unusual traffic" page. The content script detects:

- `unusual traffic` / `Our systems have detected unusual traffic`
- `I'm not a robot` / reCAPTCHA widgets
- `/sorry/` blocked pages and other verification markers

When detected the extension **stops automatically and safely** — it never tries to bypass or repeatedly refresh the CAPTCHA. The popup shows:

> Google verification/CAPTCHA detected. Automation paused for safety.

To continue: solve the CAPTCHA in the open tab manually, then press **RESUME**.

---

## 9. Data extraction details

- Only **publicly visible Google search results** are processed — no private LinkedIn data, passwords, cookies or tokens.
- Only `/in/` profile paths are collected. `/company/`, `/jobs/`, `/posts/`, `/school/` are ignored.
- LinkedIn country subdomains (`pk.linkedin.com`, `uk.linkedin.com`, …) are normalized to `https://www.linkedin.com/in/<handle>` (query params and trailing slash removed).
- Deduplication is based on that normalized URL.
- Name / title / company are parsed with heuristics (`Name - Title | Title at Company`). If a clean split is impossible, the full title becomes the **name** and **title** stays empty. The extension never invents information.
- Lead scoring is rule-based and local:

  | Signal | Points |
  |---|---|
  | Decision maker keyword | +4 |
  | Salt / food industry keyword | +3 |
  | Pakistan / location keyword | +2 |
  | Export-related keyword | +1 |

  Maximum score = **10**.

---

## 10. Troubleshooting

| Problem | Fix |
|---|---|
| Popup shows an error when pressing START | Make sure you typed at least one query. Check `chrome://extensions` that the extension is enabled and reloaded. |
| Nothing happens after START | The Google tab may not have loaded. Click **STOP**, then **START** again. Check the **Status** and **Current URL** fields. |
| "Page load timeout - skipped" | A page failed to load. The extension records an error and moves to the next page automatically. |
| CAPTCHA detected | Solve the CAPTCHA in the open tab, then press **RESUME**. The extension will not bypass it. |
| No LinkedIn profiles found | The query may genuinely have no results, or Google's layout changed. Try fewer/different quoted terms. |
| Popup closed, is it still running? | Yes — the background service worker controls the automation. Reopen the popup to watch progress. |
| Results not appearing | Results are saved to storage only after a page is fully extracted. Check the table preview and counters. |
| Browser says "extension error" | Re-install: remove it at `chrome://extensions/` and **Load unpacked** again. |

---

## 11. Reloading after code changes

After editing any file:

1. Go to `chrome://extensions/`.
2. Find **Google LinkedIn Bulk Lead Finder**.
3. Click the **reload** (circular arrow) icon on the card.
4. Reopen the popup if needed.

If you added/removed permissions or changed the manifest, click **Remove**, then **Load unpacked** again.

---

## 12. Permissions

| Permission | Why |
|---|---|
| `tabs` | Navigate the dedicated Google tab and react to page loads. |
| `storage` + `unlimitedStorage` | Save state and all collected results locally. |
| `alarms` | Watchdog timer so a stuck page never hangs the run. |
| `scripting` | Re-inject the content script if the tab misses it. |
| Host permissions for Google domains | Run the content script and navigate to Google search. |

No permission requests cookies, passwords, private data, or third-party domains beyond the selected Google search domain.
