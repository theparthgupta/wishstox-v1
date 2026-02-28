const express = require('express');
const router = express.Router();

/**
 * GET /api/briefs
 * Returns the all-days merged feed: { totalCards, updatedAt, cards[] }
 *
 * 202 is only returned when there are ZERO cards across ALL sources
 * (no archives AND no today's cards). After day 1, historical cards are
 * always available so users never see the "generating" spinner again.
 */
router.get('/briefs', async (req, res) => {
  try {
    const { runIncrementalRefresh, loadAllBriefs } = require('../server');
    const data = loadAllBriefs();

    if (!data || data.totalCards === 0) {
      // Truly empty — no archives, no today's cards. Kick off refresh.
      runIncrementalRefresh().catch((e) =>
        console.error('[api] On-demand refresh failed:', e.message)
      );
      return res.status(202).json({
        status: 'generating',
        message: 'First-time generation in progress. Refresh in ~30 seconds.',
        cards: [],
        totalCards: 0,
      });
    }

    res.json(data); // { totalCards, updatedAt, cards[] }
  } catch (err) {
    console.error('[api] /briefs error:', err.message);
    res.status(500).json({ error: 'Failed to load briefs.' });
  }
});

/**
 * POST /api/refresh
 * Manually trigger a news refresh. Protected by x-refresh-secret header.
 */
router.post('/refresh', async (req, res) => {
  const secret = req.headers['x-refresh-secret'];
  if (!process.env.REFRESH_SECRET || secret !== process.env.REFRESH_SECRET) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  res.json({ status: 'refresh_started', message: 'Refresh triggered. Check /api/briefs in ~30s.' });

  try {
    const { runIncrementalRefresh } = require('../server');
    await runIncrementalRefresh();
  } catch (err) {
    console.error('[api] Manual refresh failed:', err.message);
  }
});

/**
 * GET /api/health
 */
router.get('/health', (req, res) => {
  const { loadBriefs, loadAllBriefs } = require('../server');
  const today = loadBriefs();
  const all   = loadAllBriefs();

  res.json({
    status: 'ok',
    lastRefresh: today ? (today.updatedAt || today.generatedAt || null) : null,
    cardCount:   today ? (today.cards || []).length : 0, // today only
    totalCards:  all  ? all.totalCards : 0,              // all days
    timezone:    process.env.TZ || 'not set',
    serverTime:  new Date().toISOString(),
  });
});

module.exports = router;
