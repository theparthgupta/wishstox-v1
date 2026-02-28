const Groq = require('groq-sdk');

let groqClient = null;

function getGroqClient() {
  if (!groqClient) {
    groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
  }
  return groqClient;
}

// Human-readable labels for event types
const EVENT_TYPE_LABELS = {
  quarterly_results: 'Quarterly Results',
  dividend: 'Dividend Announcement',
  merger_acquisition: 'Merger / Acquisition',
  management_change: 'Management Change',
  buyback: 'Share Buyback',
  fundraising: 'Capital Raise / IPO',
  regulatory: 'Regulatory Action',
  credit_rating: 'Credit Rating',
  order_win: 'Order Win',
  general: 'Market News',
};

/**
 * Build the prompt for a single news item.
 */
function buildPrompt(newsItem, matchResult) {
  const stockList = matchResult.stocks
    .map((s) => `${s.ticker} (${s.company}, ${s.impact} impact)`)
    .join(', ');

  const context = matchResult.ruleContexts
    ? `\nBackground context: ${matchResult.ruleContexts}`
    : '';

  const eventHint = matchResult.eventType && matchResult.eventType !== 'general'
    ? `\nEvent type: ${EVENT_TYPE_LABELS[matchResult.eventType] || matchResult.eventType}`
    : '';

  return `You are a concise Indian stock market analyst. Given a news headline and affected stocks, write:
1. One plain-English sentence (max 28 words) explaining WHY these stocks are affected by this specific event.
2. A signal: either "watch this" (if the news has meaningful medium-term implications) or "short-term noise" (if it is likely to be a 1-2 day move with no lasting impact).

Headline: "${newsItem.title}"
Affected stocks: ${stockList}${eventHint}${context}

Respond ONLY with valid JSON in this exact format (no markdown, no extra text):
{"explanation": "...", "signal": "watch this" or "short-term noise"}`;
}

/**
 * Call Groq API for a single news item. Returns { explanation, signal } or null on failure.
 */
async function generateCard(newsItem, matchResult) {
  if (!process.env.GROQ_API_KEY || process.env.GROQ_API_KEY === 'your_groq_api_key_here') {
    return null;
  }

  try {
    const client = getGroqClient();
    const prompt = buildPrompt(newsItem, matchResult);

    const completion = await client.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 180,   // was 120 — increased to prevent JSON truncation
    });

    const raw = completion.choices[0]?.message?.content?.trim() || '';

    // Extract JSON — use [\s\S]*? to handle multi-line model output
    const jsonMatch = raw.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) throw new Error(`No JSON in response: ${raw}`);

    const parsed = JSON.parse(jsonMatch[0]);

    if (!parsed.explanation || !parsed.signal) throw new Error('Missing fields in response');

    // Normalize signal to one of two valid values
    const signal =
      parsed.signal.toLowerCase().includes('watch') ? 'watch this' : 'short-term noise';

    return { explanation: parsed.explanation, signal };
  } catch (err) {
    console.warn(`[groqGenerator] Failed for "${newsItem.title}": ${err.message}`);
    return null;
  }
}

/**
 * One retry wrapper — waits 1 s then retries once on null/failure.
 * Covers transient Groq timeouts and rate-limit blips.
 */
async function generateCardWithRetry(newsItem, matchResult) {
  const first = await generateCard(newsItem, matchResult);
  if (first !== null) return first;
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return generateCard(newsItem, matchResult);
}

/**
 * Rule-based fallback when Groq is unavailable or fails after retry.
 * Signal is now calibrated by event type instead of always "watch this".
 */
function generateFallbackCard(newsItem, matchResult) {
  const context = matchResult.ruleContexts;
  const eventType = matchResult.eventType || 'general';

  // Event types that are structurally significant → watch this
  const watchEventTypes = new Set([
    'quarterly_results', 'merger_acquisition', 'management_change',
    'regulatory', 'credit_rating', 'buyback', 'fundraising', 'order_win',
  ]);

  let explanation;
  let signal = watchEventTypes.has(eventType) ? 'watch this' : 'short-term noise';

  if (context && context.length > 20) {
    explanation = context.split('.')[0].trim() + '.';
    // Sector rule context is substantive — always watch
    signal = 'watch this';
  } else if (matchResult.stocks.length > 0) {
    const directStocks = matchResult.stocks.filter((s) => s.matchType === 'direct');
    const indirectStocks = matchResult.stocks.filter((s) => s.matchType !== 'direct');

    if (directStocks.length > 0 && indirectStocks.length > 0) {
      const tickers = indirectStocks.map((s) => s.ticker).join(', ');
      explanation = `This news directly involves ${directStocks[0].company} and may indirectly affect ${tickers} through sector linkages.`;
    } else if (directStocks.length > 0) {
      explanation = `This development directly involves ${directStocks[0].company} — watch for guidance or management commentary.`;
    } else {
      const names = matchResult.stocks.slice(0, 2).map((s) => s.company).join(' and ');
      explanation = `Based on sector dynamics, ${names} may see trading impact from this news.`;
    }
  } else {
    explanation = 'Monitor this story for further company-specific developments.';
    signal = 'short-term noise';
  }

  return { explanation, signal };
}

/**
 * Generate cards for all matched news items. Returns array of card objects.
 */
async function generateCards(newsItems, matchResults) {
  // Run all with retry in parallel
  const results = await Promise.allSettled(
    newsItems.map((item, i) => generateCardWithRetry(item, matchResults[i]))
  );

  return newsItems.map((item, i) => {
    const matchResult = matchResults[i];
    let aiResult = null;

    if (results[i].status === 'fulfilled') {
      aiResult = results[i].value;
    }

    const { explanation, signal } = aiResult || generateFallbackCard(item, matchResult);

    return {
      headline: item.title,
      source: item.source,
      category: item.category || 'general',
      link: item.link,
      pubDate: item.pubDate,
      eventType: matchResult.eventType || 'general',
      stocks: matchResult.stocks.map((s) => ({
        ticker: s.ticker,
        company: s.company,
        impact: s.impact,
      })),
      explanation,
      signal,
      generatedAt: new Date().toISOString(),
    };
  });
}

module.exports = { generateCards };
