const RSSParser = require('rss-parser');

const parser = new RSSParser({
  timeout: 10000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; WishStox/2.0; +https://wishstox.in)',
    'Accept': 'application/rss+xml, application/xml, text/xml, */*',
  },
});

// ── RSS feed sources ───────────────────────────────────────────────────────────
const FEED_SOURCES = [
  // Business & Markets
  { name: 'Economic Times Markets',      url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms',       category: 'markets' },
  { name: 'Economic Times Economy',      url: 'https://economictimes.indiatimes.com/news/economy/rssfeeds/20309097.cms',    category: 'markets' },
  { name: 'Economic Times Companies',    url: 'https://economictimes.indiatimes.com/companies/rssfeeds/1286551815.cms',     category: 'corporate' },
  { name: 'ET Corporate Trends',         url: 'https://economictimes.indiatimes.com/news/company/corporate-trends/rssfeeds/13357270.cms', category: 'corporate' },
  { name: 'ET Earnings',                 url: 'https://economictimes.indiatimes.com/markets/earnings/rssfeeds/2146842.cms', category: 'corporate' },
  { name: 'Mint Markets',                url: 'https://www.livemint.com/rss/markets',                                       category: 'markets' },
  { name: 'Mint Companies',              url: 'https://www.livemint.com/rss/companies',                                     category: 'corporate' },
  { name: 'Mint Economy',                url: 'https://www.livemint.com/rss/economy',                                      category: 'markets' },
  { name: 'The Hindu Business',          url: 'https://www.thehindu.com/business/feeder/default.rss',                      category: 'markets' },
  { name: 'ET Startup',                  url: 'https://economictimes.indiatimes.com/tech/startups/rssfeeds/13357228.cms',   category: 'corporate' },
  { name: 'ET Tech',                     url: 'https://economictimes.indiatimes.com/tech/technology/rssfeeds/13357270.cms', category: 'corporate' },

  // General News (policy, politics, disasters, court rulings — all move stocks)
  { name: 'NDTV India',                 url: 'https://feeds.feedburner.com/ndtvnews-india-news',                          category: 'general' },
  { name: 'Times of India',             url: 'https://timesofindia.indiatimes.com/rssfeedstopstories.cms',                category: 'general' },
  { name: 'The Hindu National',         url: 'https://www.thehindu.com/news/national/feeder/default.rss',                 category: 'general' },
  { name: 'India Today',               url: 'https://www.indiatoday.in/rss/home',                                        category: 'general' },
];

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

// ── Drop-filter: US-only & entertainment noise ────────────────────────────────
// Only drop if clearly NOT India-relevant AND matches noise pattern
const DROP_PATTERNS = [
  /\bwall street\b.*\b(surges?|falls?|climbs?|tumbles?|rises?|slumps?)\b/i,
  /\bs&p 500\b.*\b(surges?|falls?|climbs?|rises?)\b/i,
  /\bdow jones\b.*\b(surges?|falls?|climbs?|rises?)\b/i,
  /\bnasdaq\b.*\b(climbs?|falls?|rises?|drops?)\b/i,
  /\bfederal reserve\b.*\bsays\b/i,
  /\banthrop[io]c\b.*\bai\b/i,
  /\bbollywood\b/i,
  /\bfilm review\b/i,
  /\bbox office collection\b/i,
  /\bipl auction\b/i,
  /\bworld cup cricket\b/i,
  /\bcelebrity\b/i,
  /\boscars?\b/i,
  /\bgrammy\b/i,
  /\bhoroscope\b/i,
  /\brecipe\b/i,
  /\bweather forecast\b/i,
  /\btravel guide\b/i,
  /\blifestyle\b/i,
];

function shouldDrop(title) {
  return DROP_PATTERNS.some((p) => p.test(title));
}

// ── HTML entity decode ─────────────────────────────────────────────────────────
function decodeTitle(raw) {
  return (raw || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

// ── Word-overlap dedup ─────────────────────────────────────────────────────────
function isDuplicate(title, existing) {
  const words = (t) => new Set(t.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
  const aWords = words(title);
  for (const ex of existing) {
    const bWords = words(ex.title);
    const intersection = [...aWords].filter((w) => bWords.has(w)).length;
    const smaller = Math.min(aWords.size, bWords.size);
    if (smaller > 0 && intersection / smaller > 0.6) return true;
  }
  return false;
}

// ── Single feed fetch ──────────────────────────────────────────────────────────
async function fetchFeed(source) {
  try {
    const feed = await parser.parseURL(source.url);
    const cutoff = Date.now() - TWELVE_HOURS_MS;
    return (feed.items || [])
      .filter((item) => new Date(item.pubDate || item.isoDate || 0).getTime() >= cutoff)
      .map((item) => ({
        title: decodeTitle(item.title),
        source: source.name,
        category: source.category,
        pubDate: item.pubDate || item.isoDate || new Date().toISOString(),
        link: item.link || item.guid || '',
      }))
      .filter((item) => item.title.length > 15 && !shouldDrop(item.title));
  } catch (err) {
    console.warn(`[newsFetcher] Failed: ${source.name} — ${err.message}`);
    return [];
  }
}

// ── Main: fetch all sources in parallel, deduplicate, sort ────────────────────
async function fetchNews() {
  const results = await Promise.allSettled(FEED_SOURCES.map(fetchFeed));
  const allItems = [];

  results.forEach((result, i) => {
    if (result.status !== 'fulfilled') return;
    const source = FEED_SOURCES[i];
    const items = result.value;
    let added = 0;
    for (const item of items) {
      if (!isDuplicate(item.title, allItems)) {
        allItems.push(item);
        added++;
      }
    }
    if (added > 0) console.log(`[newsFetcher] ${source.name}: +${added}`);
  });

  // Sort newest first; corporate-category items get a priority boost
  allItems.sort((a, b) => {
    const timeDiff = new Date(b.pubDate) - new Date(a.pubDate);
    // Within the same 30-minute bucket, corporate news floats up
    if (Math.abs(timeDiff) < 30 * 60 * 1000) {
      const aScore = a.category === 'corporate' ? 1 : 0;
      const bScore = b.category === 'corporate' ? 1 : 0;
      if (bScore !== aScore) return bScore - aScore;
    }
    return timeDiff;
  });

  console.log(`[newsFetcher] Total unique: ${allItems.length}`);
  return allItems;
}

module.exports = { fetchNews };
