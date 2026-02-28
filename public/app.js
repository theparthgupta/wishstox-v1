(function () {
  'use strict';

  const cardsGrid = document.getElementById('cardsGrid');
  const emptyState = document.getElementById('emptyState');
  const errorState = document.getElementById('errorState');
  const errorMessage = document.getElementById('errorMessage');
  const lastUpdatedText = document.getElementById('lastUpdatedText');
  const dotEl = document.querySelector('.dot');
  const cardsMeta = document.getElementById('cardsMeta');

  let retryTimer = null;
  let pollTimer = null;
  let lastKnownCardCount = 0;

  // ── Event type labels + icons ────────────────────────────────────────────────
  const EVENT_META = {
    quarterly_results:  { label: 'Q Results',    icon: '📊' },
    dividend:           { label: 'Dividend',      icon: '💰' },
    merger_acquisition: { label: 'M&A',           icon: '🤝' },
    management_change:  { label: 'Mgmt Change',   icon: '👤' },
    buyback:            { label: 'Buyback',        icon: '🔄' },
    fundraising:        { label: 'Capital Raise',  icon: '📈' },
    regulatory:         { label: 'Regulatory',     icon: '⚖️' },
    credit_rating:      { label: 'Rating',         icon: '🏷️' },
    order_win:          { label: 'Order Win',      icon: '🏆' },
    general:            { label: '',               icon: ''   },
  };

  // ── Relative time helper ─────────────────────────────────────────────────────
  function relativeTime(isoString) {
    if (!isoString) return 'unknown time';
    const diff = Date.now() - new Date(isoString).getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(minutes / 60);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    return new Date(isoString).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  }

  // ── Escape HTML ──────────────────────────────────────────────────────────────
  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── Render a single stock pill ───────────────────────────────────────────────
  function renderStockPill(stock) {
    const cls = stock.impact === 'positive'
      ? 'positive'
      : stock.impact === 'negative'
        ? 'negative'
        : '';
    const arrow = stock.impact === 'positive' ? '▲' : stock.impact === 'negative' ? '▼' : '';
    return `<span class="stock-pill ${cls}" title="${esc(stock.company)}">
      ${arrow ? `<span class="impact-arrow">${arrow}</span>` : ''}
      ${esc(stock.ticker)}
    </span>`;
  }

  // ── Render event-type badge (only shown for non-general events) ──────────────
  function renderEventBadge(eventType) {
    const meta = EVENT_META[eventType] || EVENT_META.general;
    if (!meta.label) return ''; // skip for 'general'
    return `<span class="event-badge event-${esc(eventType)}">${meta.icon} ${esc(meta.label)}</span>`;
  }

  // ── Render a single card ─────────────────────────────────────────────────────
  function renderCard(card) {
    const signalClass = card.signal === 'watch this' ? 'watch' : 'noise';
    const signalLabel = card.signal === 'watch this' ? '⚡ Watch This' : '· Short-term Noise';

    const stockPills = (card.stocks || []).map(renderStockPill).join('');
    const eventBadge = renderEventBadge(card.eventType || 'general');

    const headlineHtml = card.link
      ? `<a href="${esc(card.link)}" target="_blank" rel="noopener noreferrer">${esc(card.headline)}</a>`
      : esc(card.headline);

    const pubAge = card.pubDate ? relativeTime(card.pubDate) : '';

    return `
      <article class="card">
        <div class="card-meta">
          <span class="card-source">${esc(card.source || 'News')}</span>
          ${pubAge ? `<span>·</span><span>${esc(pubAge)}</span>` : ''}
          ${eventBadge}
        </div>
        <h2 class="card-headline">${headlineHtml}</h2>
        <div class="stocks-row">${stockPills}</div>
        <p class="card-explanation">${esc(card.explanation || '')}</p>
        <span class="signal-badge ${signalClass}">${signalLabel}</span>
      </article>
    `;
  }

  // ── Show / hide states ───────────────────────────────────────────────────────
  function showCards(data, silent) {
    clearTimeout(retryTimer);

    emptyState.style.display = 'none';
    errorState.style.display = 'none';

    const refreshTime = data.updatedAt;
    if (refreshTime) {
      lastUpdatedText.textContent = `Updated ${relativeTime(refreshTime)}`;
      dotEl.classList.add('live');
    }

    const cards = data.cards || [];

    if (cards.length === 0) {
      cardsGrid.innerHTML = '';
      cardsGrid.style.display = 'none';
      emptyState.style.display = 'block';
      return;
    }

    // On silent polls, only re-render if total card count changed (across all days)
    const totalCards = data.totalCards != null ? data.totalCards : cards.length;
    if (silent && totalCards === lastKnownCardCount) return;
    lastKnownCardCount = totalCards;

    cardsGrid.style.display = 'grid';
    cardsGrid.innerHTML = cards.map(renderCard).join('');

    cardsMeta.textContent = `${totalCards} brief${totalCards !== 1 ? 's' : ''} total`;
  }

  function showEmpty(isGenerating) {
    cardsGrid.innerHTML = '';
    cardsGrid.style.display = 'none';
    errorState.style.display = 'none';
    emptyState.style.display = 'block';
    lastUpdatedText.textContent = isGenerating ? 'Generating…' : 'No briefs yet';

    if (isGenerating) {
      retryTimer = setTimeout(() => loadBriefs(), 30000);
    }
  }

  function showError(msg) {
    cardsGrid.innerHTML = '';
    cardsGrid.style.display = 'none';
    emptyState.style.display = 'none';
    errorState.style.display = 'block';
    errorMessage.textContent = msg || 'Something went wrong.';
    lastUpdatedText.textContent = 'Error loading';
    dotEl.classList.remove('live');
  }

  // ── Silent background poll (no skeletons, no flicker) ────────────────────────
  async function silentPoll() {
    try {
      const res = await fetch('/api/briefs');
      if (!res.ok || res.status === 202) return; // not ready, skip quietly
      const data = await res.json();
      if (data.status === 'generating') return;
      showCards(data, true); // silent = true → only re-render if count changed
    } catch (_) {
      // silent poll failures are swallowed — don't disrupt existing UI
    }
  }

  // ── Main fetch (shows skeletons) ─────────────────────────────────────────────
  async function loadBriefs() {
    cardsGrid.style.display = 'grid';
    cardsGrid.innerHTML = `
      <div class="card skeleton"></div>
      <div class="card skeleton"></div>
      <div class="card skeleton"></div>
      <div class="card skeleton"></div>
    `;
    emptyState.style.display = 'none';
    errorState.style.display = 'none';
    lastUpdatedText.textContent = 'Loading…';

    try {
      const res = await fetch('/api/briefs');

      if (res.status === 202) {
        showEmpty(true);
        return;
      }

      if (!res.ok) {
        throw new Error(`Server responded with ${res.status}`);
      }

      const data = await res.json();

      if (data.status === 'generating') {
        showEmpty(true);
        return;
      }

      showCards(data, false);
    } catch (err) {
      showError(`Could not reach the server. ${err.message}`);
    }
  }

  // Expose for retry buttons
  window.loadBriefs = loadBriefs;

  // Initial load
  loadBriefs();

  // ── Auto-poll every 5 minutes (silent, no skeletons) ─────────────────────────
  // Keeps the page live without a manual refresh.
  // Matches the server's own 5-minute cron cycle.
  pollTimer = setInterval(silentPoll, 5 * 60 * 1000);

})();
