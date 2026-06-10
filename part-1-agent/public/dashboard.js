// ═══════════════════════════════════════════════════════════════════════
//  Bright Data Stress Test — Dashboard
// ═══════════════════════════════════════════════════════════════════════

// ─── State ───────────────────────────────────────────────────────────────────
const targets = [];
let maxUsd = 1.0;
let totalTargets = 3;
let scoresInitialized = false;
let runStartMs = null;
let elapsedTimer = null;
let firecrawlConfigured = null; // null = unknown, true/false set on first firecrawl:done

// ─── Decision Narrator state ────────────────────────────────────────────────
let narratorOn = (localStorage.getItem('narratorOn') ?? 'true') === 'true';
const narrated = new Set();        // dedupe keys — each decision fires once
const llmCountByTarget = {};       // count llm:usage per target (for pruning callout)

// ─── Tool metadata ────────────────────────────────────────────────────────────
const TOOL_META = {
  scraping_browser_navigate: { short: 'navigate',  cls: 'navigate', tip: 'Opens a real Chromium browser at the target URL through Bright Data\'s residential IP pool. Solves CAPTCHAs and bypasses fingerprinting before returning.' },
  scraping_browser_snapshot: { short: 'snapshot',  cls: 'snapshot', tip: 'Captures the ARIA accessibility tree — a structured representation of the rendered page. More stable than HTML for extraction since it reflects the final DOM state.' },
  scraping_browser_wait:     { short: 'wait',      cls: 'wait',     tip: 'Pauses execution to let JavaScript finish rendering — especially important after navigate on Cloudflare-protected pages where the JS challenge needs 2–5s to complete.' },
  scrape_as_markdown:        { short: 'scrape_md', cls: 'scrape',   tip: 'Direct markdown extraction without a browser session — faster and cheaper than navigate+snapshot. Falls back to browser if Cloudflare or bot detection is encountered.' },
};

function toolMeta(name) {
  return TOOL_META[name] || { short: name.replace('scraping_browser_', ''), cls: 'scrape', tip: 'Bright Data MCP tool call.' };
}

// ─── Tooltip system ────────────────────────────────────────────────────────────
const tooltipEl    = document.getElementById('tooltip');
const tooltipTitle = document.getElementById('tooltip-title');
const tooltipBody  = document.getElementById('tooltip-body');
let tooltipTimer = null;
let tooltipTarget = null;

function showTooltip(el, title, body) {
  tooltipTimer = setTimeout(() => {
    tooltipTitle.textContent = title || '';
    tooltipTitle.style.display = title ? 'block' : 'none';
    tooltipBody.textContent = body;

    const rect = el.getBoundingClientRect();
    const tw = 280;
    const th = tooltipEl.offsetHeight || 80;
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const above = spaceAbove > (th + 16) || spaceAbove > spaceBelow;

    tooltipEl.className = 'tooltip ' + (above ? 'arrow-down' : 'arrow-up');

    let left = rect.left + rect.width / 2 - tw / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - tw - 8));

    const top = above
      ? rect.top - th - 12
      : rect.bottom + 12;

    tooltipEl.style.left = left + 'px';
    tooltipEl.style.top  = top  + 'px';
    tooltipEl.style.width = tw + 'px';
    tooltipEl.setAttribute('aria-hidden', 'false');
    tooltipEl.classList.add('visible');
  }, 200);
}

function hideTooltip() {
  clearTimeout(tooltipTimer);
  tooltipEl.classList.remove('visible');
  tooltipEl.setAttribute('aria-hidden', 'true');
}

// Delegate tooltip to any [data-tip] element
document.addEventListener('mouseover', e => {
  const el = e.target.closest('[data-tip]');
  if (!el || el === tooltipTarget) return;
  tooltipTarget = el;
  showTooltip(el, el.dataset.tipTitle || null, el.dataset.tip);
});

document.addEventListener('mouseout', e => {
  const el = e.target.closest('[data-tip]');
  if (!el) return;
  tooltipTarget = null;
  hideTooltip();
});

// ─── Formatters ───────────────────────────────────────────────────────────────
function fmt(n)    { return n >= 1000 ? (n/1000).toFixed(1)+'k' : String(n); }
function fmtCost(n){ return '$'+n.toFixed(3); }
function fmtMs(ms) { return ms >= 1000 ? (ms/1000).toFixed(1)+'s' : ms+'ms'; }
function nowTime() { return new Date().toLocaleTimeString('en', { hour12: false, hour:'2-digit', minute:'2-digit', second:'2-digit' }); }

function fmtElapsed(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

// ─── Budget arc gauge ─────────────────────────────────────────────────────────
// 270° arc from 135° to 405°. Circle r=46, circumference ≈ 289.
const CIRC = 2 * Math.PI * 46;
const ARC_FRAC = 0.75; // 270° / 360°

function updateBudget(used, max) {
  const pct = Math.min(1, used / max);
  const drawn = CIRC * ARC_FRAC * pct;
  const offset = CIRC - drawn;
  const baseOffset = CIRC * (1 - ARC_FRAC); // gap at bottom

  const arc     = document.getElementById('gauge-arc');
  const arcGlow = document.getElementById('gauge-arc-glow');
  if (arc) {
    arc.style.strokeDashoffset     = (CIRC - drawn + baseOffset * (1 - pct)).toFixed(1);
    arcGlow.style.strokeDashoffset = (CIRC - drawn + baseOffset * (1 - pct)).toFixed(1);
    const cls = pct >= 0.8 ? 'danger' : pct >= 0.5 ? 'warn' : '';
    arc.className     = 'gauge-arc '     + cls;
    arcGlow.className = 'gauge-arc-glow '+ cls;
  }

  const costUsed = document.getElementById('cost-used');
  const budgetPct = document.getElementById('budget-pct');
  if (costUsed) costUsed.textContent = fmtCost(used);
  if (budgetPct) budgetPct.textContent = Math.round(pct * 100) + '%';

  maxUsd = max;
  document.getElementById('cost-max').textContent = fmtCost(max);
}

// ─── Elapsed timer ─────────────────────────────────────────────────────────────
function startElapsed() {
  runStartMs = Date.now();
  elapsedTimer = setInterval(() => {
    const el = document.getElementById('elapsed');
    if (el) el.textContent = fmtElapsed(Date.now() - runStartMs);
  }, 1000);
}

function stopElapsed() {
  clearInterval(elapsedTimer);
}

// ─── Score board ──────────────────────────────────────────────────────────────
function updateScores() {
  const rawWins = targets.filter(t => t && t.rawSuccess).length;
  const fcWins  = targets.filter(t => t && t.fcSuccess).length;
  const bdWins  = targets.filter(t => t && t.bdSuccess).length;

  const rawEl = document.getElementById('score-raw');
  const fcEl  = document.getElementById('score-fc');
  const bdEl  = document.getElementById('score-bd');
  const fcSide = document.querySelector('.score-side.fc');
  const bdSide = document.querySelector('.score-side.bd');

  // Neutral scoreboard — each method shown in its own brand color when it has wins.
  // No "winner" highlighting, no celebration: this is a stress test, not a pitch.
  if (rawEl) { rawEl.textContent = `${rawWins}/${totalTargets}`; rawEl.className = 'score-num' + (rawWins > 0 ? ' has-wins' : ''); }

  if (fcEl) {
    if (firecrawlConfigured === false) {
      fcEl.textContent = '—'; fcEl.className = 'score-num';
    } else {
      fcEl.textContent = `${fcWins}/${totalTargets}`;
      fcEl.className = 'score-num' + (fcWins > 0 ? ' has-wins' : '');
    }
  }

  if (bdEl) { bdEl.textContent = `${bdWins}/${totalTargets}`; bdEl.className = 'score-num' + (bdWins > 0 ? ' has-wins' : ''); }
}

// ─── Degraded-mode banner (Claude API exhausted) ──────────────────────────────
let degradedShown = false;
function showDegradedBanner() {
  if (degradedShown) return;
  degradedShown = true;
  let banner = document.getElementById('degraded-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'degraded-banner';
    banner.className = 'abort-banner';
    banner.style.display = 'block';
    banner.style.borderColor = 'var(--firecrawl)';
    banner.style.color = 'var(--firecrawl)';
    banner.style.background = 'var(--firecrawl-dim)';
    banner.textContent = '⚠ Claude API exhausted — falling back to direct Bright Data tool calls (no agent). The comparison continues; the insight is computed, not LLM-generated.';
    document.querySelector('main').prepend(banner);
  }
}

// ─── Decision Narrator ─────────────────────────────────────────────────────────
// Timed callouts that explain each engineering decision at the moment it happens.
// Pure presentation — driven by events already flowing. Each key fires once.
const narrQueue = [];
let narrTimer = null;

function narrate(key, title, body) {
  if (narrated.has(key)) return;
  narrated.add(key);
  addToTimeline(title, body);          // always collect into the openable panel
  if (!narratorOn) return;             // popups are optional; the panel always logs
  narrQueue.push({ title, body });
  pumpNarrator();
}

// ─── Timeline panel — persistent log of every decision insight ──────────────────
let timelineCount = 0;
function addToTimeline(title, body) {
  const list = document.getElementById('tp-list');
  if (!list) return;
  const empty = list.querySelector('.tp-empty');
  if (empty) empty.remove();
  timelineCount++;
  const e = document.createElement('div'); e.className = 'tp-entry';
  const num = document.createElement('div'); num.className = 'tpe-num'; num.textContent = `#${String(timelineCount).padStart(2, '0')} · ${nowTime()}`;
  const t = document.createElement('div'); t.className = 'tpe-title'; t.textContent = title;
  const b = document.createElement('div'); b.className = 'tpe-body'; b.textContent = body;
  e.appendChild(num); e.appendChild(t); e.appendChild(b);
  list.appendChild(e);
  const badge = document.getElementById('tp-count');
  if (badge) badge.textContent = String(timelineCount);
}

function setTimelinePanel(open) {
  const panel = document.getElementById('timeline-panel');
  const handle = document.getElementById('timeline-handle');
  if (!panel) return;
  panel.classList.toggle('open', open);
  panel.setAttribute('aria-hidden', String(!open));
  if (handle) handle.classList.toggle('hidden', open);
}

function initTimelinePanel() {
  const handle = document.getElementById('timeline-handle');
  const close = document.getElementById('tp-close');
  if (handle) handle.addEventListener('click', () => setTimelinePanel(true));
  if (close) close.addEventListener('click', () => setTimelinePanel(false));
  const list = document.getElementById('tp-list');
  if (list && !list.children.length) {
    const e = document.createElement('div'); e.className = 'tp-empty'; e.textContent = 'Insights will collect here as the run proceeds. Open this after the run to walk through them.';
    list.appendChild(e);
  }
}

// Show one card at a time with a min gap, so a replay/burst plays back watchably.
// In a live run, decisions are seconds apart, so this is effectively instant.
function pumpNarrator() {
  if (narrTimer) return;
  const step = () => {
    const item = narrQueue.shift();
    if (!item) { narrTimer = null; return; }
    renderNarrCard(item.title, item.body);
    narrTimer = setTimeout(step, 1400);
  };
  step();
}

function renderNarrCard(title, body) {
  const host = document.getElementById('narrator');
  if (!host) return;
  const card = document.createElement('div');
  card.className = 'narr-card';

  const head = document.createElement('div'); head.className = 'narr-head';
  const bulb = document.createElement('span'); bulb.className = 'narr-bulb'; bulb.textContent = '💡';
  const tag = document.createElement('span'); tag.className = 'narr-tag'; tag.textContent = 'Why this works';
  const close = document.createElement('button'); close.className = 'narr-close'; close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss');
  head.appendChild(bulb); head.appendChild(tag); head.appendChild(close);

  const t = document.createElement('div'); t.className = 'narr-title'; t.textContent = title;
  const b = document.createElement('div'); b.className = 'narr-body'; b.textContent = body;
  card.appendChild(head); card.appendChild(t); card.appendChild(b);
  host.appendChild(card);

  while (host.children.length > 4) host.removeChild(host.firstChild);

  // Manual dismiss — click the × or anywhere on the card (clears the auto-timer)
  const dismiss = () => {
    if (card._dismissed) return;
    card._dismissed = true;
    clearTimeout(card._timer);
    card.classList.add('hide');
    setTimeout(() => card.remove(), 350);
  };
  close.addEventListener('click', e => { e.stopPropagation(); dismiss(); });
  card.addEventListener('click', dismiss);

  requestAnimationFrame(() => card.classList.add('show'));
  card._timer = setTimeout(dismiss, 11000);
}

function resetNarrator() {
  narrated.clear();
  narrQueue.length = 0;
  if (narrTimer) { clearTimeout(narrTimer); narrTimer = null; }
  for (const k in llmCountByTarget) delete llmCountByTarget[k];
  const host = document.getElementById('narrator');
  if (host) host.innerHTML = '';
  // Clear the timeline panel for a fresh run
  timelineCount = 0;
  const list = document.getElementById('tp-list');
  if (list) list.innerHTML = '';
  const badge = document.getElementById('tp-count');
  if (badge) badge.textContent = '0';
}

// Fires when BOTH raw HTTP and Firecrawl are blocked on the same target — the
// moment that justifies enterprise infrastructure. Once per run (first such target).
function maybeNarrateBothBlocked(index) {
  const t = targets[index];
  if (!t || t.rawBlocked == null || t.fcBlocked == null) return;
  if (t.rawBlocked && t.fcBlocked) {
    narrate('bothblocked', 'Both raw HTTP and Firecrawl are blocked here',
      `${t.name} defeats a free fetch AND a paid scraping API. This is the case that justifies residential-IP + real-browser infrastructure — watch the Bright Data column.`);
  }
}

function initDecisionToggle() {
  const btn = document.getElementById('decisions-toggle');
  const state = document.getElementById('dt-state');
  if (!btn) return;
  const sync = () => {
    btn.classList.toggle('on', narratorOn);
    if (state) state.textContent = narratorOn ? 'ON' : 'OFF';
  };
  sync();
  btn.addEventListener('click', () => {
    narratorOn = !narratorOn;
    localStorage.setItem('narratorOn', String(narratorOn));
    sync();
    if (!narratorOn) document.getElementById('narrator').innerHTML = '';
  });
}

// ─── Final comparison matrix (visual, on run:done) ─────────────────────────────
function renderFinalComparison(e) {
  const sec = document.getElementById('final-compare');
  if (!sec) return;
  sec.style.display = 'block';
  const N = e.totalTargets;
  const fcOn = firecrawlConfigured !== false;

  // Hardest tier: sites that blocked BOTH raw HTTP and Firecrawl. How many did
  // Bright Data still reach? This is the honest stat that surfaces BD's real edge.
  const hardest = targets.filter(t => t && !t.rawSuccess && (fcOn ? !t.fcSuccess : true));
  const hardestWonByBd = hardest.filter(t => t.bdSuccess);
  const headline = document.getElementById('compare-headline');
  if (headline) {
    if (hardest.length > 0) {
      headline.innerHTML = '';
      const strong = document.createElement('span'); strong.className = 'ch-strong';
      strong.textContent = `${hardestWonByBd.length}/${hardest.length}`;
      headline.appendChild(document.createTextNode('On the '));
      const n = document.createElement('span'); n.className = 'ch-strong'; n.textContent = String(hardest.length);
      headline.appendChild(n);
      headline.appendChild(document.createTextNode(fcOn ? ' sites that blocked BOTH raw HTTP and Firecrawl, Bright Data got in on ' : ' sites that blocked raw HTTP, Bright Data got in on '));
      headline.appendChild(strong);
      headline.appendChild(document.createTextNode('.'));
      headline.style.display = 'block';
    } else {
      headline.style.display = 'none';
    }
  }

  // Success-rate bars — each method in its own brand color, no "winner" framing
  const methods = [
    { label: 'Raw HTTP',    score: e.scoreRaw,       color: 'var(--text-muted)' },
    ...(fcOn ? [{ label: 'Firecrawl', score: e.scoreFirecrawl, color: 'var(--firecrawl)' }] : []),
    { label: 'Bright Data', score: e.scoreBd,        color: 'var(--accent)' },
  ];
  const bars = document.getElementById('compare-bars');
  bars.innerHTML = '';
  methods.forEach(m => {
    const pct = N ? Math.round((m.score / N) * 100) : 0;
    const row = document.createElement('div'); row.className = 'cmp-bar-row';
    const lab = document.createElement('span'); lab.className = 'cmp-bar-label'; lab.textContent = m.label;
    const track = document.createElement('div'); track.className = 'cmp-bar-track';
    const fill = document.createElement('div'); fill.className = 'cmp-bar-fill'; fill.style.width = '0%'; fill.style.background = m.color;
    const val = document.createElement('span'); val.className = 'cmp-bar-val'; val.textContent = `${m.score}/${N} · ${pct}%`;
    track.appendChild(fill); row.appendChild(lab); row.appendChild(track); row.appendChild(val);
    bars.appendChild(row);
    requestAnimationFrame(() => { fill.style.width = pct + '%'; });
  });

  // Matrix: every target × every method. Latency averaged over SUCCESSES only —
  // a failure/timeout is not a "slow success", so its time isn't averaged in.
  const avg = (sel, ok) => { const v = targets.filter(t => t && ok(t)).map(sel); return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : 0; };
  const table = document.getElementById('compare-matrix');
  table.innerHTML = '';

  const thead = document.createElement('thead'); const hr = document.createElement('tr');
  ['Target', 'Raw HTTP', ...(fcOn ? ['Firecrawl'] : []), 'Bright Data'].forEach((h, i) => {
    const th = document.createElement('th'); th.textContent = h; if (i === 0) th.className = 'cmp-target-h'; hr.appendChild(th);
  });
  thead.appendChild(hr); table.appendChild(thead);

  const cell = (ok, ms) => {
    const td = document.createElement('td'); td.className = 'cmp-cell ' + (ok ? 'ok' : 'no');
    const mk = document.createElement('span'); mk.className = 'cmp-mark'; mk.textContent = ok ? '✓' : '✗'; td.appendChild(mk);
    if (ok && ms != null) { const l = document.createElement('span'); l.className = 'cmp-lat'; l.textContent = fmtMs(ms); td.appendChild(l); }
    return td;
  };
  const tbody = document.createElement('tbody');
  targets.forEach(t => {
    if (!t) return;
    const tr = document.createElement('tr');
    // Highlight rows only Bright Data cracked — its real differentiation, shown honestly
    const onlyBd = !t.rawSuccess && (fcOn ? !t.fcSuccess : true) && t.bdSuccess;
    if (onlyBd) tr.className = 'only-bd';
    const nameTd = document.createElement('td'); nameTd.className = 'cmp-target'; nameTd.textContent = t.name;
    if (onlyBd) {
      const badge = document.createElement('span'); badge.className = 'only-bd-badge'; badge.textContent = 'ONLY BRIGHT DATA';
      nameTd.appendChild(badge);
    }
    tr.appendChild(nameTd);
    tr.appendChild(cell(t.rawSuccess, t.rawLatencyMs));
    if (fcOn) tr.appendChild(cell(t.fcSuccess, t.fcLatencyMs));
    tr.appendChild(cell(t.bdSuccess, t.bdLatencyMs));
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);

  const tfoot = document.createElement('tfoot');
  const frow = (label, vals) => {
    const tr = document.createElement('tr');
    const td0 = document.createElement('td'); td0.className = 'cmp-foot-label'; td0.textContent = label; tr.appendChild(td0);
    vals.forEach(v => { const td = document.createElement('td'); td.className = 'cmp-foot'; td.textContent = v; tr.appendChild(td); });
    return tr;
  };
  const sec2s = ms => ms ? `${(ms / 1000).toFixed(1)}s` : '—';
  tfoot.appendChild(frow('Success', [`${e.scoreRaw}/${N}`, ...(fcOn ? [`${e.scoreFirecrawl}/${N}`] : []), `${e.scoreBd}/${N}`]));
  tfoot.appendChild(frow('Avg latency*', [sec2s(avg(t => t.rawLatencyMs, t => t.rawSuccess)), ...(fcOn ? [sec2s(avg(t => t.fcLatencyMs, t => t.fcSuccess))] : []), sec2s(avg(t => t.bdLatencyMs, t => t.bdSuccess))]));
  tfoot.appendChild(frow('Cost / call', ['$0.000', ...(fcOn ? ['~$0.004'] : []), '~$0.005']));
  table.appendChild(tfoot);
}

// ─── Animated counter ─────────────────────────────────────────────────────────
function animateCount(el, from, to, suffix, duration = 800) {
  const start = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - start) / duration);
    const ease = 1 - Math.pow(1 - t, 3);
    const val = from + (to - from) * ease;
    el.textContent = (val >= 1000 ? (val/1000).toFixed(1)+'k' : Math.round(val).toString()) + suffix;
    if (t < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

// ─── Target card ──────────────────────────────────────────────────────────────
function initTarget(index, name, url, category) {
  const host = (() => { try { return new URL(url).hostname; } catch { return url; } })();
  const card = document.createElement('div');
  card.className = 'target-card';
  card.id = `target-${index}`;

  card.innerHTML = `
    <div class="target-header">
      <span class="target-idx">${String(index + 1).padStart(2, '0')}</span>
      <span class="target-name">${name}</span>
      ${category ? `<span class="cat-chip" data-tip-title="Category" data-tip="Vertical this target represents. Spanning categories (e-commerce, travel, social, financial, real estate, jobs) shows Bright Data's coverage isn't cherry-picked to one kind of site.">${category}</span>` : ''}
      <span class="target-url-chip"
            data-tip-title="Target URL"
            data-tip="All three methods hit this exact URL in the same run. Timestamps in the terminal confirm simultaneity — this is not sequential testing with stale caches."
            title="${url}">${host}</span>
      <span class="pill pending" id="pill-${index}">pending</span>
    </div>

    <div class="target-body">
      <!-- Col 1: Raw HTTP -->
      <div class="col-side raw-side">
        <div class="col-label">
          Raw HTTP
          <span class="col-label-badge"
                data-tip-title="Raw fetch()"
                data-tip="A plain HTTPS request with realistic browser headers. No proxies, no CAPTCHA solving, no fingerprinting workarounds. Free — but most bot-protected sites block it outright.">
            fetch()
          </span>
        </div>
        <div id="baseline-${index}" class="baseline-stats">
          <span style="color:var(--text-dim);font-family:var(--font-mono);font-size:11px">waiting…</span>
        </div>
      </div>

      <!-- Col 2: Firecrawl -->
      <div class="col-side fc-side">
        <div class="col-label">
          Firecrawl
          <span class="col-label-badge"
                data-tip-title="Firecrawl API"
                data-tip="Open-source scraping API (github.com/mendableai/firecrawl, 40K+ stars). Built-in proxies, headless browser, and markdown extraction. Free tier: 500 pages/month. ~$0.004/page pay-as-you-go. Direct Bright Data competitor.">
            API
          </span>
        </div>
        <div id="firecrawl-${index}" class="baseline-stats">
          <span style="color:var(--text-dim);font-family:var(--font-mono);font-size:11px">waiting…</span>
        </div>
      </div>

      <!-- Col 3: Bright Data -->
      <div class="col-side bd-side">
        <div class="col-label">
          Bright Data MCP
          <span class="col-label-badge"
                data-tip-title="MCP Tool Calls"
                data-tip="Model Context Protocol — Claude calls Bright Data's scraping tools as structured function calls. Routes through 400M+ residential IPs with real Chromium and automatic CAPTCHA solving.">
            claude-sonnet-4-6
          </span>
        </div>
        <div class="timeline" id="timeline-${index}"></div>
        <div class="bd-outcome" id="outcome-${index}"></div>
        <div class="token-stats" id="tokens-${index}" style="display:none"></div>
      </div>
    </div>

    <div class="target-footer">
      <div class="latency-compare" id="latency-compare-${index}" style="display:none"
           data-tip-title="Latency Comparison (√-scale)"
           data-tip="Bars use square-root scale so both values are visible. Raw HTTP is often 100x faster — on a linear scale the raw bar would be invisible. The point isn't the bars — it's that Bright Data gets data and raw HTTP doesn't.">
        <div class="lc-row">
          <span class="lc-label"
                data-tip-title="Raw HTTP Latency"
                data-tip="Time from fetch() call to response body complete. Raw HTTP is fast when it works — but it usually doesn't on bot-protected sites.">
            Raw HTTP
          </span>
          <div class="lc-track"><div class="lc-fill raw-fill" id="lc-raw-${index}" style="width:0%"></div></div>
          <span class="lc-val" id="lc-raw-val-${index}">—</span>
        </div>
        <div class="lc-row">
          <span class="lc-label"
                data-tip-title="Bright Data Latency"
                data-tip="Time from first MCP tool call to final JSON result. Includes browser cold-start, CAPTCHA solving, and data extraction. Higher latency than raw HTTP, but actually gets the data.">
            Bright Data
          </span>
          <div class="lc-track"><div class="lc-fill bd-fill" id="lc-bd-${index}" style="width:0%"></div></div>
          <span class="lc-val" id="lc-bd-val-${index}">—</span>
        </div>
      </div>

      <details class="reasoning-details">
        <summary>Agent reasoning <span class="reasoning-count" id="reasoning-count-${index}"></span></summary>
        <div class="reasoning-body" id="reasoning-${index}"></div>
      </details>
    </div>`;

  document.getElementById('targets').appendChild(card);
  targets[index] = {
    name, url,
    toolCalls: {},
    reasoning: '',
    inputTokens: 0, outputTokens: 0, cacheRead: 0, costUsd: 0,
    rawSuccess: false, fcSuccess: false, bdSuccess: false,
    rawLatencyMs: null, fcLatencyMs: null, bdLatencyMs: null,
  };
}

function setPill(index, status) {
  const pill = document.getElementById(`pill-${index}`);
  if (!pill) return;
  pill.className = 'pill ' + status;
  pill.textContent = { pending:'pending', running:'running', success:'success', fail:'failed', aborted:'aborted' }[status] ?? status;
  const card = document.getElementById(`target-${index}`);
  if (card) card.className = 'target-card'
    + (status === 'running'  ? ' running'      : '')
    + (status === 'success'  ? ' done-success' : '')
    + ((status === 'fail' || status === 'aborted') ? ' done-fail' : '');
}

// ─── Latency comparison bars ──────────────────────────────────────────────────
function updateLatencyBars(index) {
  const t = targets[index];
  if (!t || t.rawLatencyMs === null || t.bdLatencyMs === null) return;
  const wrap = document.getElementById(`latency-compare-${index}`);
  if (!wrap) return;
  wrap.style.display = 'block';

  const rawMs = t.rawLatencyMs;
  const bdMs  = t.bdLatencyMs;
  const maxMs = Math.max(rawMs, bdMs, 1);

  // Use sqrt scale so the short bar is still visible
  const rawPct = (Math.sqrt(rawMs) / Math.sqrt(maxMs)) * 100;
  const bdPct  = 100;

  const rawFill  = document.getElementById(`lc-raw-${index}`);
  const bdFill   = document.getElementById(`lc-bd-${index}`);
  const rawVal   = document.getElementById(`lc-raw-val-${index}`);
  const bdVal    = document.getElementById(`lc-bd-val-${index}`);

  if (rawFill) rawFill.style.width = rawPct.toFixed(1) + '%';
  if (bdFill)  { bdFill.style.width = bdPct + '%'; if (t.bdSuccess) bdFill.classList.add('won'); }
  if (rawVal)  rawVal.textContent = fmtMs(rawMs);
  if (bdVal)   bdVal.textContent = fmtMs(bdMs);
}

// ─── Timeline ─────────────────────────────────────────────────────────────────
function addTimelineEntry(index, toolName, displayUrl, entryId) {
  const tl = document.getElementById(`timeline-${index}`);
  if (!tl) return;
  const meta = toolMeta(toolName);
  const entry = document.createElement('div');
  entry.className = `tl-entry ${meta.cls} pending`;
  entry.id = entryId;
  entry.dataset.tipTitle = toolName;
  entry.dataset.tip = meta.tip;

  // Build entry with textContent only — no innerHTML with user-derived data (XSS)
  const dot  = document.createElement('span'); dot.className = 'tl-dot';
  const time = document.createElement('span'); time.className = 'tl-time'; time.textContent = nowTime();
  const name = document.createElement('span'); name.className = 'tl-name'; name.textContent = meta.short;
  const chars = document.createElement('span'); chars.className = 'tl-chars'; chars.textContent = '–';
  const dur   = document.createElement('span'); dur.className = 'tl-dur';   dur.textContent = '–';

  entry.appendChild(dot);
  entry.appendChild(time);
  entry.appendChild(name);

  if (displayUrl) {
    const urlEl = document.createElement('span');
    urlEl.className = 'tl-url';
    urlEl.textContent = displayUrl.slice(0, 36); // textContent — safe
    entry.appendChild(urlEl);
  }

  entry.appendChild(chars);
  entry.appendChild(dur);

  tl.appendChild(entry);
  try { entry.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch { /* detached */ }
}

function updateTimelineEntry(entryId, toolName, status, chars, durationMs) {
  const entry = document.getElementById(entryId);
  if (!entry) return;
  const meta = toolMeta(toolName);
  entry.className = `tl-entry ${meta.cls} ${status}`;
  const charsEl = entry.querySelector('.tl-chars');
  const durEl   = entry.querySelector('.tl-dur');
  if (charsEl) charsEl.textContent = chars > 0 ? fmt(chars)+' ch' : '–';
  if (durEl)   durEl.textContent = fmtMs(durationMs);
}

// ─── Token stats ──────────────────────────────────────────────────────────────
function updateTokenStats(index) {
  const t = targets[index];
  if (!t) return;
  const el = document.getElementById(`tokens-${index}`);
  if (!el) return;
  el.style.display = 'flex';
  el.innerHTML = `
    <div class="tok-item"
         data-tip-title="Input Tokens"
         data-tip="Fresh input tokens sent to Claude — the most expensive tier. Each iteration re-sends the system prompt, tools, and conversation history. History pruning reduces this on iterations 2+.">
      <span class="tok-label">Input</span>
      <span class="tok-val">${fmt(t.inputTokens)}t</span>
    </div>
    <div class="tok-item"
         data-tip-title="Output Tokens"
         data-tip="Tokens generated by Claude — the reasoning, tool call decisions, and final JSON. Typically 5–10% of input volume.">
      <span class="tok-label">Output</span>
      <span class="tok-val">${fmt(t.outputTokens)}t</span>
    </div>
    <div class="tok-item"
         data-tip-title="Cache-Read Tokens"
         data-tip="Tokens served from Anthropic's prompt cache at $0.30/M — 10× cheaper than fresh input at $3.00/M. The system prompt and tool schemas are cached from iteration 2 onward.">
      <span class="tok-label">Cache-read</span>
      <span class="tok-val cache">${fmt(t.cacheRead)}t</span>
    </div>
    <div class="tok-item"
         data-tip-title="Target Cost"
         data-tip="Actual API cost for this target's agent loop — input + output + cache-read tokens, priced at Anthropic's current rates (Sonnet 4.6: $3/$15 per MTok in/out).">
      <span class="tok-label">Cost</span>
      <span class="tok-val cost">${fmtCost(t.costUsd)}</span>
    </div>`;
}

// ─── Event handler ────────────────────────────────────────────────────────────
function handleEvent(e) {
  switch (e.type) {

    case 'run:ready': {
      // Server warmed up — show the ▶ Start button so the recording can begin on cue
      const dot = document.getElementById('empty-dot');
      const text = document.getElementById('empty-text');
      const sub = document.getElementById('empty-sub');
      const btn = document.getElementById('start-btn');
      if (text) text.textContent = 'Ready.';
      if (sub) sub.textContent = 'Start your recording, then press Start.';
      if (dot) dot.style.animation = 'none';
      if (btn) btn.style.display = 'inline-block';
      const statusEl = document.getElementById('run-status');
      if (statusEl) { statusEl.textContent = 'Ready'; statusEl.style.color = 'var(--success)'; }
      break;
    }

    case 'run:start': {
      totalTargets = e.targets.length;
      resetNarrator(); // fresh narration per run, regardless of any replayed buffer
      startElapsed();
      const statusEl = document.getElementById('run-status');
      if (statusEl) { statusEl.textContent = 'Running'; statusEl.style.color = 'var(--accent)'; }
      document.getElementById('score-bar').style.display = 'flex';
      if (!scoresInitialized) {
        scoresInitialized = true;
        document.getElementById('score-raw').textContent = `0/${totalTargets}`;
        document.getElementById('score-bd').textContent  = `0/${totalTargets}`;
      }
      narrate('falsifiable', 'A stress test, not a highlight reel',
        'All three methods hit the same URLs in the same run — timestamps make it falsifiable. The goal is an honest picture, not a favorable one.');
      break;
    }

    case 'target:start': {
      const emptyState = document.getElementById('empty-state');
      if (emptyState) emptyState.remove();
      initTarget(e.index, e.name, e.url, e.category);
      setPill(e.index, 'running');
      narrate('parallel', 'Raw HTTP + Firecrawl run in parallel',
        'Both are fast network calls with no shared state, so they fire concurrently — the baselines add zero wall-clock to the run.');
      // Play-by-play: announce each target as it starts (one card per target)
      narrate(`probe:${e.index}`, `▶ Target ${e.index + 1}/${totalTargets}: ${e.name}`,
        `${e.category}. Three methods race for the same page — watch which can get in, how fast, and at what cost.`);
      break;
    }

    case 'firecrawl:done': {
      firecrawlConfigured = e.configured;
      const fcEl = document.getElementById(`firecrawl-${e.index}`);
      const t = targets[e.index];
      if (t) { t.fcSuccess = e.dataExtracted; t.fcLatencyMs = e.latencyMs; t.fcBlocked = e.blocked; }
      maybeNarrateBothBlocked(e.index);
      if (fcEl) {
        fcEl.innerHTML = '';
        if (!e.configured) {
          const row = document.createElement('div'); row.className = 'bstat';
          const key = document.createElement('span'); key.className = 'bstat-key'; key.textContent = 'Status';
          const val = document.createElement('span'); val.className = 'bstat-val muted';
          val.textContent = 'not configured';
          val.dataset.tipTitle = 'Firecrawl Not Configured';
          val.dataset.tip = 'Add FIRECRAWL_API_KEY to .env to enable the 3-way comparison. Free tier at firecrawl.dev — 500 pages/month.';
          row.appendChild(key); row.appendChild(val); fcEl.appendChild(row);
        } else {
          const stats = [
            { key: 'Status',    val: `${e.statusCode || ''}${e.blocked ? ' (BLOCKED)' : e.dataExtracted ? ' (ok)' : ' (no data)'}`, cls: e.blocked ? 'blocked' : e.dataExtracted ? 'success' : '',
              tipTitle: e.blocked ? 'Firecrawl Blocked' : 'Firecrawl Response',
              tip: e.blocked ? 'Firecrawl was blocked by the site\'s bot detection — its proxy pool didn\'t bypass this challenge.' : 'Firecrawl successfully retrieved the page.' },
            { key: 'Data',      val: e.dataExtracted ? 'YES' : 'NO', cls: e.dataExtracted ? 'success' : 'blocked',
              tipTitle: 'Data Extracted', tip: 'Whether meaningful, structured data was found in Firecrawl\'s response (prices, ratings, descriptions — not just raw HTML).' },
            { key: 'Latency',   val: e.latencyMs > 0 ? fmtMs(e.latencyMs) : '—', cls: 'muted',
              tipTitle: 'Firecrawl Latency', tip: 'Time from API request to full response. Firecrawl runs in parallel with raw HTTP, adding no wall-clock time to the overall run.' },
          ];
          stats.forEach(s => {
            const row = document.createElement('div'); row.className = 'bstat';
            const key = document.createElement('span'); key.className = 'bstat-key'; key.textContent = s.key;
            const val = document.createElement('span'); val.className = `bstat-val ${s.cls}`; val.textContent = s.val;
            val.dataset.tipTitle = s.tipTitle; val.dataset.tip = s.tip;
            row.appendChild(key); row.appendChild(val); fcEl.appendChild(row);
          });
        }
      }
      updateScores();
      if (t) updateLatencyBars(e.index);
      break;
    }

    case 'baseline:done': {
      const el = document.getElementById(`baseline-${e.index}`);
      if (!el) break;
      const t = targets[e.index];
      if (t) { t.rawSuccess = e.dataExtracted; t.rawLatencyMs = e.latencyMs; t.rawBlocked = e.blocked; }
      maybeNarrateBothBlocked(e.index);

      const statusTip = e.blocked
        ? 'The server returned a hard block. This is a bot-detection response — increasing retries or changing headers won\'t help without proxy rotation and browser-level fingerprinting.'
        : 'Server responded with real content — not all sites block raw HTTP. LinkedIn/Booking/G2 use different protection layers, so results vary.';

      const dataTip = e.dataExtracted
        ? 'Real, extractable data was found in the response body. Signal detection checks for domain-specific markers (prices, ratings, employee counts) — not just HTTP 200.'
        : 'Response body contained no extractable data signal. Either a block page, JavaScript-only content, or a redirect to a login wall.';

      // Build stats using DOM (no innerHTML for user data)
      el.innerHTML = '';
      const stats = [
        { key: 'HTTP',    val: `${e.status}${e.blocked ? ' (BLOCKED)' : ' (ok)'}`, cls: e.blocked ? 'blocked' : '', tipTitle: `HTTP ${e.status}`, tip: statusTip },
        { key: 'Data',    val: e.dataExtracted ? 'YES' : 'NO', cls: e.dataExtracted ? 'success' : 'blocked', tipTitle: 'Data Extracted', tip: dataTip },
        { key: 'Latency', val: fmtMs(e.latencyMs), cls: 'muted', tipTitle: 'Raw HTTP Latency', tip: 'Time from fetch() call to response body. Raw HTTP is fast — but getting a block page quickly isn\'t useful.' },
      ];
      stats.forEach(s => {
        const row = document.createElement('div');
        row.className = 'bstat';
        const key = document.createElement('span');
        key.className = 'bstat-key';
        key.textContent = s.key;
        const val = document.createElement('span');
        val.className = `bstat-val ${s.cls}`;
        val.textContent = s.val;
        val.dataset.tipTitle = s.tipTitle;
        val.dataset.tip = s.tip;
        row.appendChild(key);
        row.appendChild(val);
        el.appendChild(row);
      });

      updateScores();
      updateLatencyBars(e.index);
      break;
    }

    case 'tool:call': {
      if (!targets[e.index]) targets[e.index] = { toolCalls: {}, reasoning: '', inputTokens: 0, outputTokens: 0, cacheRead: 0, costUsd: 0 };
      const entryId = `tl-${e.index}-${e.toolName}-${Date.now()}`;
      targets[e.index].toolCalls[e.toolName + '_latest'] = entryId;
      addTimelineEntry(e.index, e.toolName, e.displayUrl, entryId);
      if (e.toolName === 'scrape_as_markdown') {
        narrate('cheap-first', 'Cheapest tool first',
          'The agent tries scrape_as_markdown before spinning up a browser — faster and cheaper. It only escalates to a full Chromium session if this gets blocked.');
      }
      if (e.toolName === 'scraping_browser_navigate') {
        narrate('escalate', 'Escalating to a real browser',
          'Markdown wasn\'t enough, so the agent opened a real Chromium session routed through residential IPs — automatic CAPTCHA solving and fingerprint evasion.');
      }
      break;
    }

    case 'tool:result': {
      const t = targets[e.index];
      const entryId = t && t.toolCalls[e.toolName + '_latest'];
      if (entryId) updateTimelineEntry(entryId, e.toolName, e.status, e.chars, e.durationMs);
      if (e.status === 'timeout' || e.status === 'error') {
        narrate('typed-failure', 'Failure handled, not crashed',
          'Every MCP call returns a typed result, never throws. A timeout or error is recorded and the run continues to the next step — no unhandled exceptions.');
      }
      break;
    }

    case 'agent:text': {
      // Detect fallback/direct mode and surface a prominent banner + callout
      if (e.text.includes('Claude API unavailable')) {
        showDegradedBanner();
        narrate('resilience', 'Claude ran out — and the run survived',
          'The Claude key hit its cap mid-run. Instead of crashing, the agent fell back to direct Bright Data calls and a computed verdict. Max value delivered, no exception.');
      }
      const t = targets[e.index];
      if (!t) break;
      t.reasoning += e.text;
      const el = document.getElementById(`reasoning-${e.index}`);
      if (el) { el.textContent = t.reasoning; el.scrollTop = el.scrollHeight; }
      const countEl = document.getElementById(`reasoning-count-${e.index}`);
      if (countEl) countEl.textContent = `(${t.reasoning.length} chars)`;
      break;
    }

    case 'llm:usage': {
      const t = e.index >= 0 ? targets[e.index] : null;
      if (t) {
        t.inputTokens  += e.inputTokens;
        t.outputTokens += e.outputTokens;
        t.cacheRead    += e.cacheReadTokens;
        t.costUsd      += e.costUsd;
        updateTokenStats(e.index);
      }
      updateBudget(e.cumulativeCostUsd, maxUsd);

      if (e.index >= 0) {
        if (e.cacheReadTokens > 0) {
          narrate('cache-hit', 'Prompt cache hit',
            'The system prompt and tool schemas are cached, so iterations 2+ reuse them at ~1/10th the input-token cost instead of re-sending them every turn.');
        }
        llmCountByTarget[e.index] = (llmCountByTarget[e.index] || 0) + 1;
        if (llmCountByTarget[e.index] >= 3) {
          narrate('pruning', 'History pruning is active',
            'On longer loops, old tool results and reasoning are stubbed before re-sending — so token cost stays flat instead of ballooning with each iteration.');
        }
      }
      break;
    }

    case 'budget:warn': {
      updateBudget(e.cumulativeCostUsd, e.maxUsd);
      const badge = document.getElementById('warn-badge');
      const chip  = document.getElementById('warn-chip');
      if (badge && chip) {
        badge.style.display = 'flex';
        chip.textContent = `⚠ ${Math.round(e.pct * 100)}% of cap used`;
      }
      break;
    }

    case 'budget:abort': {
      updateBudget(e.cumulativeCostUsd, e.maxUsd);
      let banner = document.getElementById('abort-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'abort-banner';
        banner.className = 'abort-banner';
        document.querySelector('main').prepend(banner);
      }
      banner.style.display = 'block';
      banner.textContent = `⚠ Budget cap ${fmtCost(e.maxUsd)} reached (${fmtCost(e.cumulativeCostUsd)} used) — remaining targets skipped. Partial results shown below.`;
      break;
    }

    case 'target:done': {
      setPill(e.index, e.success ? 'success' : 'fail');
      const t = targets[e.index];
      if (t) { t.bdSuccess = e.success; t.bdLatencyMs = e.latencyMs; }
      updateScores();
      updateLatencyBars(e.index);

      const outcomeEl = document.getElementById(`outcome-${e.index}`);
      if (outcomeEl) {
        outcomeEl.className = `bd-outcome ${e.success ? 'success-outcome' : 'fail-outcome'}`;
        outcomeEl.style.display = 'flex';
        outcomeEl.innerHTML = '';

        const icon = document.createElement('span');
        icon.className = 'outcome-icon ' + (e.success ? 's' : 'f');
        icon.textContent = e.success ? '✓' : '✗';

        const text = document.createElement('span');
        text.className = 'outcome-text' + (e.success ? '' : ' err');
        text.textContent = e.success
          ? `${e.itemsExtracted} item${e.itemsExtracted !== 1 ? 's' : ''} extracted · ${fmtMs(e.latencyMs)}`
          : (e.error ?? 'failed').slice(0, 100);

        outcomeEl.appendChild(icon);
        outcomeEl.appendChild(text);
      }

      // Play-by-play result card — the honest per-target scoreline across all 3 methods
      if (t) {
        const mark = ok => ok ? '✓' : '✗';
        const raw = mark(t.rawSuccess);
        const fc = firecrawlConfigured === false ? '—' : mark(t.fcSuccess);
        const bd = mark(e.success);
        const fastest = [
          { n: 'raw HTTP', ok: t.rawSuccess, ms: t.rawLatencyMs },
          { n: 'Firecrawl', ok: t.fcSuccess, ms: t.fcLatencyMs },
          { n: 'Bright Data', ok: e.success, ms: e.latencyMs },
        ].filter(m => m.ok && m.ms != null).sort((a, b) => a.ms - b.ms)[0];
        const tail = fastest ? ` Fastest that got in: ${fastest.n} (${fmtMs(fastest.ms)}).` : ' Nothing got clean data here.';
        narrate(`result:${e.index}`, `${t.name} — raw ${raw} · Firecrawl ${fc} · Bright Data ${bd}`,
          `Same URL, same run.${tail}`);
      }
      break;
    }

    case 'synthesis:text': {
      narrate('haiku', 'Verdict runs on Haiku, not Sonnet',
        'A 3-sentence summary doesn\'t need Sonnet\'s reasoning, so it\'s routed to Haiku — ~3× cheaper. Spend the capable model only where it earns its cost.');
      const card = document.getElementById('synthesis-card');
      card.style.display = 'block';
      const body = document.getElementById('synthesis-text');
      // Remove cursor if present, append text, re-add cursor
      const cursor = body.querySelector('.synthesis-cursor');
      if (cursor) cursor.remove();
      body.appendChild(document.createTextNode(e.text));
      const newCursor = document.createElement('span');
      newCursor.className = 'synthesis-cursor';
      body.appendChild(newCursor);
      break;
    }

    case 'run:done': {
      stopElapsed();
      const statusEl = document.getElementById('run-status');
      if (statusEl) { statusEl.textContent = 'Complete ✓'; statusEl.style.color = 'var(--success)'; }

      const dot = document.querySelector('.brand-dot');
      if (dot) dot.className = 'brand-dot done';

      const ring = document.querySelector('.brand-ring');
      if (ring) ring.style.animation = 'none';

      updateBudget(e.totalCostUsd, maxUsd);
      document.getElementById('score-raw').textContent = `${e.scoreRaw}/${e.totalTargets}`;
      if (firecrawlConfigured) document.getElementById('score-fc').textContent = `${e.scoreFirecrawl}/${e.totalTargets}`;
      document.getElementById('score-bd').textContent  = `${e.scoreBd}/${e.totalTargets}`;
      updateScores();
      renderFinalComparison(e);

      const cursor = document.querySelector('.synthesis-cursor');
      if (cursor) cursor.className = 'synthesis-cursor done';

      // Run summary — includes synthesis cost as a separate line item
      const totalsCard = document.getElementById('totals-card');
      totalsCard.style.display = 'block';
      const grid = document.getElementById('totals-grid');

      // Synthesis cost = total - sum of target costs
      const targetCostSum = targets.reduce((s, t) => s + (t ? t.costUsd : 0), 0);
      const synthesisCost = Math.max(0, e.totalCostUsd - targetCostSum);

      const cells = [
        { label: 'Total Cost', val: fmtCost(e.totalCostUsd), cls: 'cost-total',
          tipTitle: 'Total API Cost',
          tip: `Claude orchestration only (excludes Bright Data bandwidth). Target extraction: ${fmtCost(targetCostSum)} · verdict (Haiku): ${fmtCost(synthesisCost)}. Anthropic rates: Sonnet $3/$15 per MTok in/out, cache reads $0.30/MTok.` },
        { label: 'Input Tokens', val: fmt(e.totalInputTokens), cls: '',
          tipTitle: 'Total Input Tokens',
          tip: 'All tokens sent to Claude across every API call. History pruning stubs old tool results and reasoning to keep this low on iterations 2+.' },
        { label: 'Output Tokens', val: fmt(e.totalOutputTokens), cls: '',
          tipTitle: 'Total Output Tokens',
          tip: 'Tokens Claude generated — tool call decisions, reasoning, and final JSON results. Typically 5–10% of input volume.' },
        { label: 'Success Rate', val: `${e.scoreBd}/${e.totalTargets}`, cls: 'highlight',
          tipTitle: 'Bright Data MCP Success Rate',
          tip: 'Targets where Bright Data extracted real data. Raw HTTP for comparison — same URLs, same run.' },
      ];
      grid.innerHTML = '';
      cells.forEach(c => {
        const cell = document.createElement('div');
        cell.className = 'totals-cell';
        cell.dataset.tipTitle = c.tipTitle;
        cell.dataset.tip = c.tip;
        const labelEl = document.createElement('span'); labelEl.className = 't-label'; labelEl.textContent = c.label;
        const valEl   = document.createElement('span'); valEl.className = `t-val ${c.cls}`;   valEl.textContent = c.val;
        cell.appendChild(labelEl);
        cell.appendChild(valEl);
        grid.appendChild(cell);
      });

      narrate('read-straight', 'Read it straight',
        'No method wins on all three axes — success, latency, and cost are a triangle. The honest takeaway is which tradeoff fits which job, not which logo to cheer.');
      break;
    }
  }
}

// ─── SSE connection ───────────────────────────────────────────────────────────
function connect() {
  const es = new EventSource('/events');
  es.onopen = () => {
    const el = document.getElementById('run-status');
    if (el && el.textContent === 'Connecting…') {
      el.textContent = 'Connected';
      el.style.color = '';
    }
  };
  es.onmessage = msg => {
    try { handleEvent(JSON.parse(msg.data)); }
    catch (err) { console.error('Event parse error', err, msg.data); }
  };
  es.onerror = () => {
    const el = document.getElementById('run-status');
    if (el) { el.textContent = 'Reconnecting…'; el.style.color = 'var(--warn)'; }
    es.close();
    setTimeout(connect, 2000);
  };
}

// ▶ Start button — tells the agent process to begin the run (POST /start)
function initStartButton() {
  const btn = document.getElementById('start-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = 'Starting…';
    const text = document.getElementById('empty-text');
    if (text) text.textContent = 'Starting the run…';
    fetch('/start', { method: 'POST' }).catch(() => {
      btn.disabled = false; btn.textContent = '▶ Start run';
    });
  });
}

initDecisionToggle();
initTimelinePanel();
initStartButton();
connect();
