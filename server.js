// Set timezone before anything else so node-cron fires at correct IST time
process.env.TZ = process.env.TZ || 'Asia/Kolkata';

require('dotenv').config();

const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const { fetchNews } = require('./services/newsFetcher');
const { matchHeadline } = require('./services/graphMatcher');
const { generateCards } = require('./services/groqGenerator');
const seenStore = require('./services/seenStore');

const BRIEFS_DIR  = path.join(__dirname, 'data', 'briefs');
const BRIEFS_FILE = path.join(BRIEFS_DIR, 'latest.json');
const BRIEFS_TMP  = path.join(BRIEFS_DIR, 'latest.tmp.json'); // atomic write staging

if (!fs.existsSync(BRIEFS_DIR)) fs.mkdirSync(BRIEFS_DIR, { recursive: true });

// ── In-memory caches ───────────────────────────────────────────────────────────
// briefsCache    — today's cards only (hot path for runIncrementalRefresh)
// allBriefsCache — merged all-days feed (invalidated on every saveBriefs call)
let briefsCache    = null;
let allBriefsCache = null;

// ── Helper: get today's IST date string ───────────────────────────────────────
// Uses en-CA locale because it returns YYYY-MM-DD format (ISO 8601).
function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

// ── Load briefs (cache-first, then disk) ──────────────────────────────────────
// Unchanged — still used internally by runIncrementalRefresh (hot path).
function loadBriefs() {
  // Return from memory if available and still today's date
  if (briefsCache && briefsCache.date === todayIST()) return briefsCache;

  if (!fs.existsSync(BRIEFS_FILE)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(BRIEFS_FILE, 'utf8'));
    if (!data.date || data.date !== todayIST()) return null; // stale or undated file
    briefsCache = data;
    return data;
  } catch (_) { return null; }
}

// ── Atomic save: write to .tmp then rename ────────────────────────────────────
// rename() is atomic on POSIX — prevents corrupt JSON if process dies mid-write.
function saveBriefs(data) {
  const json = JSON.stringify(data, null, 2);
  fs.writeFileSync(BRIEFS_TMP, json, 'utf8');
  fs.renameSync(BRIEFS_TMP, BRIEFS_FILE);
  briefsCache    = data; // update today's cache
  allBriefsCache = null; // invalidate merged cache — rebuilt lazily on next request
}

// ── Load all-days merged feed ─────────────────────────────────────────────────
// Merges today's cards (from briefsCache) with all archived YYYY-MM-DD.json files.
// Result is sorted newest generatedAt first and deduplicated by headline.
// allBriefsCache is invalidated on every saveBriefs() call so new cards appear
// within one request cycle without disk reads on every 5-min cron tick.
function loadAllBriefs() {
  if (allBriefsCache) return allBriefsCache; // hot path

  const allCards = [];
  const seenHeadlines = new Set();

  // 1. Today's cards first (already in briefsCache after loadBriefs)
  const today = loadBriefs();
  if (today && Array.isArray(today.cards)) {
    for (const card of today.cards) {
      if (!seenHeadlines.has(card.headline)) {
        seenHeadlines.add(card.headline);
        allCards.push(card);
      }
    }
  }

  // 2. Archive files: YYYY-MM-DD.json only (not latest.json, not *.tmp.json)
  const ARCHIVE_RE = /^\d{4}-\d{2}-\d{2}\.json$/;
  let archiveFiles = [];
  try {
    archiveFiles = fs.readdirSync(BRIEFS_DIR)
      .filter(name => ARCHIVE_RE.test(name))
      .sort()    // lexicographic = chronological for YYYY-MM-DD
      .reverse(); // newest date first
  } catch (_) {}

  for (const fname of archiveFiles) {
    try {
      const raw = fs.readFileSync(path.join(BRIEFS_DIR, fname), 'utf8');
      const archiveData = JSON.parse(raw);
      if (!Array.isArray(archiveData.cards)) continue;
      for (const card of archiveData.cards) {
        if (!seenHeadlines.has(card.headline)) {
          seenHeadlines.add(card.headline);
          allCards.push(card);
        }
      }
    } catch (_) {
      // Corrupt or unreadable archive — skip silently
    }
  }

  // 3. Sort all merged cards: newest generatedAt first
  allCards.sort((a, b) => {
    const ta = a.generatedAt ? new Date(a.generatedAt).getTime() : 0;
    const tb = b.generatedAt ? new Date(b.generatedAt).getTime() : 0;
    return tb - ta;
  });

  // 4. Build envelope
  allBriefsCache = {
    totalCards: allCards.length,
    updatedAt: allCards.length > 0 ? allCards[0].generatedAt : new Date().toISOString(),
    cards: allCards,
  };
  return allBriefsCache;
}

// ── Core: incremental refresh ─────────────────────────────────────────────────
let refreshRunning = false;
let refreshTimeoutId = null;

async function runIncrementalRefresh() {
  if (refreshRunning) {
    console.log('[refresh] Already running — skipping this tick');
    return;
  }
  refreshRunning = true;

  // Safety net: if refresh hangs for >10 min, force-release the lock
  refreshTimeoutId = setTimeout(() => {
    console.error('[refresh] Timeout — force-releasing lock after 10 minutes');
    refreshRunning = false;
  }, 10 * 60 * 1000);

  try {
    console.log('[refresh] Starting incremental refresh...');

    // 1. Fetch all news from all sources
    const allNews = await fetchNews();
    if (allNews.length === 0) {
      console.log('[refresh] No news fetched. Skipping.');
      return;
    }

    // 2. Filter to only unseen headlines
    const newNews = allNews.filter((item) => seenStore.isNew(item.title));
    console.log(`[refresh] ${newNews.length} new headlines (of ${allNews.length} total)`);

    // Mark ALL fetched headlines as seen (even unmatched — don't re-process)
    allNews.forEach((item) => seenStore.markSeen(item.title));
    seenStore.save();

    if (newNews.length === 0) {
      console.log('[refresh] Nothing new. Done.');
      return;
    }

    // 3. Match new headlines to stocks
    const matchResults = newNews.map((item) => matchHeadline(item.title));
    const matched = newNews
      .map((item, i) => ({ item, match: matchResults[i] }))
      .filter(({ match }) => match.hasMatches);

    console.log(`[refresh] ${matched.length} matched headlines`);
    if (matched.length === 0) return;

    // 4. Generate AI cards (Groq called only for new matched items, with retry)
    const newCards = await generateCards(
      matched.map((m) => m.item),
      matched.map((m) => m.match)
    );

    console.log(`[refresh] Generated ${newCards.length} new cards`);

    // 5. Append to today's briefs (atomic write)
    const existing = loadBriefs() || {
      date: todayIST(),
      generatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cardCount: 0,
      cards: [],
    };

    existing.cards = [...newCards, ...existing.cards]; // newest first
    existing.cardCount = existing.cards.length;
    existing.updatedAt = new Date().toISOString();
    saveBriefs(existing); // also nulls allBriefsCache

    console.log(`[refresh] Done. Total cards today: ${existing.cardCount}`);
  } catch (err) {
    console.error('[refresh] Error:', err.message);
  } finally {
    clearTimeout(refreshTimeoutId);
    refreshRunning = false;
  }
}

// ── Midnight reset ────────────────────────────────────────────────────────────
function resetDay() {
  console.log('[reset] Midnight IST — archiving today, resetting seen store and briefs');

  // Step 1: archive today's completed cards before wiping
  const existing = loadBriefs();
  if (existing && Array.isArray(existing.cards) && existing.cards.length > 0) {
    const archiveDate = existing.date; // "YYYY-MM-DD"
    const archivePath = path.join(BRIEFS_DIR, `${archiveDate}.json`);
    const archiveTmp  = path.join(BRIEFS_DIR, `${archiveDate}.tmp.json`);
    try {
      fs.writeFileSync(archiveTmp, JSON.stringify(existing, null, 2), 'utf8');
      fs.renameSync(archiveTmp, archivePath); // atomic — same-dir rename works on Windows too
      console.log(`[reset] Archived ${existing.cards.length} cards to ${archiveDate}.json`);
    } catch (err) {
      console.error('[reset] Archive write failed (non-fatal):', err.message);
    }
  } else {
    console.log('[reset] No cards to archive for today');
  }

  // Step 2: reset seen store + both caches
  seenStore.reset();
  briefsCache    = null;
  allBriefsCache = null;

  // Step 3: write fresh empty latest.json for the new day
  const fresh = {
    date: todayIST(),
    generatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    cardCount: 0,
    cards: [],
  };
  saveBriefs(fresh);
}

// ── Express App ────────────────────────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', require('./routes/api'));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Cron Jobs ──────────────────────────────────────────────────────────────────
cron.schedule('*/5 * * * *', () => {
  runIncrementalRefresh().catch((err) =>
    console.error('[cron-5min] Refresh failed:', err.message)
  );
}, { timezone: 'Asia/Kolkata' });

cron.schedule('0 0 * * *', () => {
  resetDay();
}, { timezone: 'Asia/Kolkata' });

// ── Startup ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[server] WishStox running on http://localhost:${PORT}`);
  console.log(`[server] Timezone: ${process.env.TZ}`);
  console.log(`[server] Refresh: every 5 minutes`);
  console.log(`[server] Seen store: ${seenStore.seenCount()} headlines already seen today`);

  const existing = loadBriefs();
  if (!existing) {
    console.log('[server] No briefs for today — running initial refresh...');
    runIncrementalRefresh().catch((err) =>
      console.error('[server] Startup refresh failed:', err.message)
    );
  } else {
    console.log(`[server] Briefs loaded: ${existing.cardCount} cards for today`);
  }
});

// Export for routes/api.js
module.exports = { runIncrementalRefresh, loadBriefs, loadAllBriefs };
