const fs = require('fs');
const path = require('path');

const SEEN_DIR = path.join(__dirname, '..', 'data', 'seen');
const SEEN_FILE = path.join(SEEN_DIR, 'headlines.json');

if (!fs.existsSync(SEEN_DIR)) fs.mkdirSync(SEEN_DIR, { recursive: true });

/**
 * DJB2 hash — no crypto module needed.
 * Returns an 8-char hex string deterministic for the same input.
 */
function hashTitle(title) {
  let h = 5381;
  const norm = title.toLowerCase().replace(/\s+/g, ' ').trim();
  for (let i = 0; i < norm.length; i++) {
    h = ((h << 5) + h) ^ norm.charCodeAt(i);
    h = h >>> 0; // keep unsigned 32-bit
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Get today's date string in IST (Asia/Kolkata).
 */
function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // "YYYY-MM-DD"
}

let store = { date: '', hashes: {} };

/**
 * Load the seen store from disk.
 * Auto-resets if the stored date ≠ today IST (handles midnight rollover).
 */
function load() {
  try {
    if (fs.existsSync(SEEN_FILE)) {
      store = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
    }
  } catch (_) {
    store = { date: '', hashes: {} };
  }

  const today = todayIST();
  if (store.date !== today) {
    store = { date: today, hashes: {} };
    save();
    console.log('[seenStore] New day detected — store reset for', today);
  }

  return store;
}

/**
 * Check whether a headline has NOT been processed yet.
 */
function isNew(title) {
  return !store.hashes[hashTitle(title)];
}

/**
 * Mark a headline as seen (call save() after batch-marking).
 */
function markSeen(title) {
  store.hashes[hashTitle(title)] = new Date().toISOString();
}

/**
 * Persist the store to disk.
 */
function save() {
  fs.writeFileSync(SEEN_FILE, JSON.stringify(store, null, 2), 'utf8');
}

/**
 * Force reset (called by midnight cron).
 */
function reset() {
  store = { date: todayIST(), hashes: {} };
  save();
  console.log('[seenStore] Manual reset complete');
}

/**
 * How many headlines have been seen today.
 */
function seenCount() {
  return Object.keys(store.hashes).length;
}

// Load on require so the store is ready immediately
load();

module.exports = { load, isNew, markSeen, save, reset, hashTitle, seenCount };
