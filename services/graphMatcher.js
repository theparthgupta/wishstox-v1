const knowledgeGraph = require('../data/knowledge_graph.json');
const sectorRules = require('../data/sector_rules.json');

// Build a ticker → full company info lookup for later enrichment
const tickerMap = {};
for (const entry of knowledgeGraph) {
  tickerMap[entry.ticker] = entry;
}

/**
 * Normalize text for matching: lowercase, remove punctuation.
 */
function normalize(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
}

/**
 * Word-boundary aware match: keyword must appear as a full word (or phrase) in text.
 * Prevents "itc" matching inside "switch", "tcs" inside "contacts", etc.
 */
function wordMatch(normalizedText, keyword) {
  const kw = keyword.toLowerCase().trim();
  const regex = new RegExp(`(^|\\s)${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
  return regex.test(normalizedText);
}

/**
 * Detect what type of corporate event the headline represents.
 * Returns one of: quarterly_results | dividend | merger_acquisition |
 *   management_change | buyback | fundraising | regulatory | credit_rating | general
 */
function detectEventType(headline) {
  // Quarterly results / earnings
  if (/\bq[1-4]\s*(fy\d{2,4})?\s*results?\b|\bquarterly (earnings|results|profit|revenue)\b|\bnet profit (up|down|rises?|falls?|jumps?|drops?|surges?|declines?|grows?)\b|\b(q\d|fourth quarter|third quarter|second quarter|first quarter) results?\b|\bearnings? (beat|miss|exceed|surprise)\b|\b(revenue|profit|ebitda|pat|pbt)\s*(rises?|falls?|grows?|shrinks?|up|down)\s+\d/i.test(headline)) {
    return 'quarterly_results';
  }

  // Dividend
  if (/\b(dividend (declared|announced|recommended|approved|record date|payment)|interim dividend|final dividend|special dividend|dividend per share|rs\.?\s*\d+\.?\d*\s*dividend|dividend of rs)\b/i.test(headline)) {
    return 'dividend';
  }

  // Mergers & Acquisitions
  if (/\b(merger|acquisition|acquires?|takeover|buyout|buy out|stakes? (purchase|sale|bought|sold|acquired)|joint venture\b|jv with|strategic (alliance|investment|partnership)|demerger|amalgamation|open offer|mandatory open offer|consolidation with)\b/i.test(headline)) {
    return 'merger_acquisition';
  }

  // Management changes — detect role + action anywhere in headline (not necessarily adjacent)
  if (/\b(ceo|chief executive|managing director|md|cfo|chief financial officer|chairman|executive director)\b/i.test(headline) &&
      /\b(resigns?|quits?|appointed|steps? down|joins?|replaced|elevated|named|leaves?|exits?|sacked|terminated|new appointment)\b/i.test(headline)) {
    return 'management_change';
  }
  if (/\b(new (ceo|md|cfo|managing director)|management (change|reshuffle|overhaul)|leadership change|board reshuffle)\b/i.test(headline)) {
    return 'management_change';
  }

  // Share buyback
  if (/\b(buyback|share (buyback|repurchase)|buy-?back offer|repurchase offer)\b/i.test(headline)) {
    return 'buyback';
  }

  // Fundraising / Capital raise
  if (/\b(qip|rights issue|fpo|preferential allotment|fund.?raise[sd]?|raises? (rs|inr|\$|usd)\s*\d|fund raising|capital raise|ipo (plans?|files?|launched)|ncd|debentures (issue|offer)|external commercial borrowing|ecb)\b/i.test(headline)) {
    return 'fundraising';
  }

  // Regulatory action
  if (/\b(sebi (order|penalty|notice|bans?|action|fine|censure|warning|investigation|probe)|rbi (penalty|fine|notice|action|bans?|directive|corrective action)|nclt (approves?|orders?|ruling)|cci (approves?|clears?|blocks?|rejects?)|ed (raids?|arrested?|investigation|probe)|income tax (raid|notice|demand)|gst (demand|notice|evasion))\b/i.test(headline)) {
    return 'regulatory';
  }

  // Credit rating
  if (/\b(credit rating (upgraded?|downgraded?|affirmed?|revised|placed on watch)|rating (upgrade|downgrade|affirmed?)|crisil|icra|care ratings|india ratings|fitch (upgrades?|downgrades?)|moody.?s (upgrades?|downgrades?)|s&p (upgrades?|downgrades?)|outlook (stable|negative|positive|watch))\b/i.test(headline)) {
    return 'credit_rating';
  }

  // Order win / contract — also catches "bags Rs X crore order" where items aren't adjacent
  if (/\b(order win|bags? order|bags? (contract|project|tender)|wins? (contract|order|project|tender)|secures? (contract|order)|awarded? (order|contract|project)|gets? (order|contract)|letter of award)\b/i.test(headline)) {
    return 'order_win';
  }
  if (/\bbags?\b/i.test(headline) && /\border\b/i.test(headline)) {
    return 'order_win';
  }

  return 'general';
}

/**
 * Direct match: find companies explicitly mentioned in the headline.
 * Returns array of { ticker, company, group, sector, matchType: 'direct' }
 */
function directMatch(headline) {
  const norm = normalize(headline);
  const hits = [];
  const seenTickers = new Set();

  for (const entry of knowledgeGraph) {
    if (seenTickers.has(entry.ticker)) continue;
    for (const keyword of entry.keywords) {
      if (wordMatch(norm, keyword)) {
        hits.push({
          ticker: entry.ticker,
          company: entry.company,
          group: entry.group,
          sector: entry.sector,
          impact: 'neutral',
          matchType: 'direct',
        });
        seenTickers.add(entry.ticker);
        break;
      }
    }
  }

  return hits;
}

/**
 * Group cascade: if a conglomerate name is mentioned, flag sister companies as indirect.
 * E.g. "Tata" → all Tata companies; "Adani" → all Adani companies.
 */
function groupCascade(headline) {
  const norm = normalize(headline);
  const cascades = [
    { keyword: 'tata group', group: 'Tata' },
    { keyword: 'adani group', group: 'Adani' },
    { keyword: 'reliance group', group: 'Reliance' },
    { keyword: 'mahindra group', group: 'Mahindra' },
    { keyword: 'birla group', group: 'Birla' },
    { keyword: 'aditya birla', group: 'Birla' },
    { keyword: 'godrej group', group: 'Godrej' },
    { keyword: 'bajaj group', group: 'Bajaj' },
  ];

  const indirect = [];
  const seenTickers = new Set();

  for (const cascade of cascades) {
    if (norm.includes(cascade.keyword)) {
      const groupCompanies = knowledgeGraph.filter((e) => e.group === cascade.group);
      for (const entry of groupCompanies) {
        if (!seenTickers.has(entry.ticker)) {
          indirect.push({
            ticker: entry.ticker,
            company: entry.company,
            group: entry.group,
            sector: entry.sector,
            impact: 'neutral',
            matchType: 'group_cascade',
          });
          seenTickers.add(entry.ticker);
        }
      }
    }
  }

  return indirect;
}

/**
 * Sector rule match: find rules whose trigger keywords appear in the headline.
 * Returns array of matched stock objects plus the rule context.
 */
function sectorRuleMatch(headline) {
  const norm = normalize(headline);
  const matches = [];
  const seenTickers = new Set();
  const matchedRules = [];

  for (const rule of sectorRules) {
    let ruleTriggered = false;
    for (const kw of rule.trigger_keywords) {
      if (wordMatch(norm, normalize(kw))) {
        ruleTriggered = true;
        break;
      }
    }

    if (!ruleTriggered) continue;

    matchedRules.push({
      id: rule.id,
      context: rule.explanation_context,
    });

    for (const ticker of (rule.affected_tickers_negative || [])) {
      if (!seenTickers.has(ticker) && tickerMap[ticker]) {
        matches.push({
          ticker,
          company: tickerMap[ticker].company,
          group: tickerMap[ticker].group,
          sector: tickerMap[ticker].sector,
          impact: 'negative',
          matchType: 'sector_rule',
          ruleId: rule.id,
        });
        seenTickers.add(ticker);
      }
    }

    for (const ticker of (rule.affected_tickers_positive || [])) {
      if (!seenTickers.has(ticker) && tickerMap[ticker]) {
        matches.push({
          ticker,
          company: tickerMap[ticker].company,
          group: tickerMap[ticker].group,
          sector: tickerMap[ticker].sector,
          impact: 'positive',
          matchType: 'sector_rule',
          ruleId: rule.id,
        });
        seenTickers.add(ticker);
      }
    }
  }

  return { stocks: matches, matchedRules };
}

/**
 * Main function: match a headline to affected stocks.
 * Returns up to 5 stocks (prioritizing: direct > sector_rule > group_cascade)
 * plus context snippets for the AI prompt.
 */
function matchHeadline(headline) {
  const direct = directMatch(headline);
  const { stocks: ruleStocks, matchedRules } = sectorRuleMatch(headline);
  const cascade = groupCascade(headline);
  const eventType = detectEventType(headline);

  // Collect all, deduplicate by ticker, limit to 5
  const seen = new Set();
  const combined = [];

  for (const stock of [...direct, ...ruleStocks, ...cascade]) {
    if (!seen.has(stock.ticker) && combined.length < 5) {
      seen.add(stock.ticker);
      combined.push(stock);
    }
  }

  // Build context string for Groq prompt
  const ruleContexts = matchedRules.map((r) => r.context).join(' ');

  return {
    stocks: combined,
    ruleContexts,
    matchedRuleIds: matchedRules.map((r) => r.id),
    hasMatches: combined.length > 0,
    eventType,
  };
}

module.exports = { matchHeadline, tickerMap, detectEventType };
