// ─── State ────────────────────────────────────────────────────────────────────
const targets = [];
let maxUsd = 1.0;
let totalTargets = 3;
let scoresInitialized = false; // guard: don't reset scores on reconnect mid-run

// ─── Formatters ───────────────────────────────────────────────────────────────
function fmt(n) { return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n); }
function fmtCost(n) { return '$' + n.toFixed(3); }
function fmtMs(ms) { return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms'; }
function nowTime() { return new Date().toLocaleTimeString('en', { hour12: false }); }

// ─── Budget bar ───────────────────────────────────────────────────────────────
function updateBudget(used, max) {
  const pct = Math.min(100, (used / max) * 100);
  document.getElementById('cost-used').textContent = fmtCost(used);
  document.getElementById('cost-max').textContent = fmtCost(max);
  document.getElementById('budget-pct').textContent = pct.toFixed(0) + '%';
  const fill = document.getElementById('budget-fill');
  fill.style.width = pct + '%';
  fill.className = 'budget-fill' + (pct >= 80 ? ' danger' : pct >= 50 ? ' warn' : '');
}

function flashBudgetWarn(pct) {
  const label = document.getElementById('budget-warn-label');
  if (label) {
    label.textContent = `⚠ ${Math.round(pct * 100)}% used`;
    label.style.color = pct >= 0.8 ? 'var(--error)' : 'var(--warn)';
    label.style.display = 'inline';
  }
}

// ─── Score bar ────────────────────────────────────────────────────────────────
function updateScores() {
  const rawWins = targets.filter(t => t && t.rawSuccess).length;
  const bdWins  = targets.filter(t => t && t.bdSuccess).length;
  document.getElementById('score-raw').textContent = `${rawWins}/${totalTargets}`;
  document.getElementById('score-bd').textContent  = `${bdWins}/${totalTargets}`;
}

// ─── Target card ──────────────────────────────────────────────────────────────
function initTarget(index, name, url) {
  const container = document.getElementById('targets');
  const card = document.createElement('div');
  card.className = 'target-card';
  card.id = `target-${index}`;
  card.innerHTML = `
    <div class="card-header">
      <span class="target-num">${index + 1}.</span>
      <span class="target-title">${name}</span>
      <span class="target-url" title="${url}">${url}</span>
      <span class="pill pending" id="pill-${index}">pending</span>
    </div>
    <div class="card-body">
      <div class="col" style="flex:1.2">
        <div class="col-title">Raw HTTP</div>
        <div class="baseline-result" id="baseline-${index}">
          <span style="color:var(--text-dim);font-size:11px">waiting…</span>
        </div>
      </div>
      <div class="col" style="flex:2">
        <div class="col-title">Bright Data MCP</div>
        <div class="timeline" id="timeline-${index}"></div>
        <div class="bd-outcome" id="outcome-${index}" style="display:none"></div>
        <div class="reasoning-wrap">
          <button class="reasoning-toggle" onclick="toggleReasoning(${index})">
            <span id="toggle-icon-${index}">▶</span> Agent reasoning
          </button>
          <div class="reasoning-text" id="reasoning-${index}"></div>
        </div>
        <div class="token-stats" id="tokens-${index}">
          <span style="color:var(--text-dim);font-size:11px">–</span>
        </div>
      </div>
    </div>`;
  container.appendChild(card);
  targets[index] = { name, url, toolCalls: {}, reasoning: '', inputTokens: 0, outputTokens: 0, cacheRead: 0, costUsd: 0, rawSuccess: false, bdSuccess: false };
}

function toggleReasoning(index) {
  const el = document.getElementById(`reasoning-${index}`);
  const icon = document.getElementById(`toggle-icon-${index}`);
  icon.textContent = el.classList.toggle('open') ? '▼' : '▶';
}

function setPill(index, status) {
  const pill = document.getElementById(`pill-${index}`);
  if (!pill) return;
  pill.className = 'pill ' + status;
  pill.textContent = { pending: 'pending', running: 'running', success: 'success', fail: 'failed', aborted: 'aborted' }[status] ?? status;
  const card = document.getElementById(`target-${index}`);
  if (card) card.className = 'target-card' +
    (status === 'running'  ? ' running'      : '') +
    (status === 'success'  ? ' done-success' : '') +
    (status === 'fail' || status === 'aborted' ? ' done-fail' : '');
}

// ─── Timeline ─────────────────────────────────────────────────────────────────
function addTimelineEntry(index, label, entryId) {
  const tl = document.getElementById(`timeline-${index}`);
  if (!tl) return;
  const entry = document.createElement('div');
  entry.className = 'tl-entry pending';
  entry.id = entryId;
  entry.innerHTML = `
    <span class="tl-time">${nowTime()}</span>
    <span class="tl-tool">${label}</span>
    <span class="tl-chars">–</span>
    <span class="tl-dur">–</span>`;
  tl.appendChild(entry);
  entry.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function updateTimelineEntry(entryId, status, chars, durationMs) {
  const entry = document.getElementById(entryId);
  if (!entry) return;
  entry.className = 'tl-entry ' + status;
  entry.querySelector('.tl-chars').textContent = chars > 0 ? fmt(chars) + ' ch' : '–';
  entry.querySelector('.tl-dur').textContent = fmtMs(durationMs);
}

// ─── Token stats ──────────────────────────────────────────────────────────────
function updateTokenStats(index) {
  const t = targets[index];
  if (!t) return;
  const el = document.getElementById(`tokens-${index}`);
  if (!el) return;
  el.innerHTML = `
    <div class="tok-item"><span class="tok-label">Input</span><span class="tok-val">${fmt(t.inputTokens)}t</span></div>
    <div class="tok-item"><span class="tok-label">Output</span><span class="tok-val">${fmt(t.outputTokens)}t</span></div>
    <div class="tok-item"><span class="tok-label">Cache-read</span><span class="tok-val">${fmt(t.cacheRead)}t</span></div>
    <div class="tok-item"><span class="tok-label">Cost</span><span class="tok-val cost">${fmtCost(t.costUsd)}</span></div>`;
}

// ─── Event handler ────────────────────────────────────────────────────────────
function handleEvent(e) {
  switch (e.type) {

    case 'run:start': {
      totalTargets = e.targets.length;
      document.getElementById('run-status').textContent = 'Running';
      document.getElementById('run-status').style.color = 'var(--accent)';
      document.getElementById('score-bar').style.display = 'flex';
      // Only initialize scores to 0 on a fresh run — skip on reconnect mid-run
      // so buffered target:done events replay correctly without a visible 0/3 flash
      if (!scoresInitialized) {
        scoresInitialized = true;
        document.getElementById('score-raw').textContent = `0/${totalTargets}`;
        document.getElementById('score-bd').textContent  = `0/${totalTargets}`;
      }
      break;
    }

    case 'target:start': {
      initTarget(e.index, e.name, e.url);
      setPill(e.index, 'running');
      break;
    }

    case 'baseline:done': {
      const el = document.getElementById(`baseline-${e.index}`);
      if (!el) break;
      const t = targets[e.index];
      if (t) t.rawSuccess = e.dataExtracted;
      el.innerHTML = `
        <div class="stat"><span class="stat-key">HTTP</span><span class="stat-val ${e.blocked ? 'blocked' : ''}">${e.status}${e.blocked ? ' (BLOCKED)' : ' (ok)'}</span></div>
        <div class="stat"><span class="stat-key">Data</span><span class="stat-val ${e.dataExtracted ? 'success' : 'blocked'}">${e.dataExtracted ? 'YES' : 'NO'}</span></div>
        <div class="stat"><span class="stat-key">Latency</span><span class="stat-val">${fmtMs(e.latencyMs)}</span></div>`;
      updateScores();
      break;
    }

    case 'tool:call': {
      if (!targets[e.index]) targets[e.index] = { toolCalls: {}, reasoning: '', inputTokens: 0, outputTokens: 0, cacheRead: 0, costUsd: 0 };
      const entryId = `tl-${e.index}-${e.toolName}-${Date.now()}`;
      targets[e.index].toolCalls[e.toolName + '_latest'] = entryId;
      const label = e.toolName + (e.displayUrl ? ' → ' + e.displayUrl.slice(0, 32) : '');
      addTimelineEntry(e.index, label, entryId);
      break;
    }

    case 'tool:result': {
      const t = targets[e.index];
      const entryId = t && t.toolCalls[e.toolName + '_latest'];
      if (entryId) updateTimelineEntry(entryId, e.status, e.chars, e.durationMs);
      break;
    }

    case 'agent:text': {
      const t = targets[e.index];
      if (!t) break;
      t.reasoning += e.text;
      const el = document.getElementById(`reasoning-${e.index}`);
      if (el) { el.textContent = t.reasoning; el.scrollTop = el.scrollHeight; }
      break;
    }

    case 'llm:usage': {
      // index:-1 is used for the synthesis Haiku call (not a target) — skip token stat update
      const t = e.index >= 0 ? targets[e.index] : null;
      if (t) {
        t.inputTokens += e.inputTokens;
        t.outputTokens += e.outputTokens;
        t.cacheRead += e.cacheReadTokens;
        t.costUsd += e.costUsd;
        updateTokenStats(e.index);
      }
      updateBudget(e.cumulativeCostUsd, maxUsd);
      break;
    }

    case 'budget:warn': {
      maxUsd = e.maxUsd;
      updateBudget(e.cumulativeCostUsd, e.maxUsd);
      flashBudgetWarn(e.pct);
      break;
    }

    case 'budget:abort': {
      maxUsd = e.maxUsd;
      updateBudget(e.cumulativeCostUsd, e.maxUsd);
      let banner = document.getElementById('abort-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'abort-banner';
        banner.className = 'abort-banner';
        document.querySelector('main').prepend(banner);
      }
      banner.style.display = 'block';
      banner.textContent = `⚠ Budget cap ${fmtCost(e.maxUsd)} reached ($${e.cumulativeCostUsd.toFixed(3)} used) — remaining targets skipped.`;
      break;
    }

    case 'target:done': {
      setPill(e.index, e.success ? 'success' : 'fail');
      const t = targets[e.index];
      if (t) t.bdSuccess = e.success;
      updateScores();

      // Show outcome summary in the BD column (use textContent to avoid XSS)
      const outcomeEl = document.getElementById(`outcome-${e.index}`);
      if (outcomeEl) {
        outcomeEl.style.display = 'flex';
        outcomeEl.innerHTML = '';
        const icon = document.createElement('span');
        icon.className = `outcome-icon ${e.success ? 'success' : 'fail'}`;
        icon.textContent = e.success ? '✓' : '✗';
        const text = document.createElement('span');
        text.className = `outcome-text${e.success ? '' : ' outcome-err'}`;
        text.textContent = e.success
          ? `${e.itemsExtracted} item${e.itemsExtracted !== 1 ? 's' : ''} extracted · ${fmtMs(e.latencyMs)}`
          : (e.error ?? 'failed').slice(0, 90);
        outcomeEl.appendChild(icon);
        outcomeEl.appendChild(text);
      }
      break;
    }

    case 'synthesis:text': {
      document.getElementById('synthesis-card').style.display = 'block';
      document.getElementById('synthesis-text').textContent += e.text;
      break;
    }

    case 'run:done': {
      document.getElementById('run-status').textContent = 'Complete';
      document.getElementById('run-status').style.color = 'var(--success)';
      const dot = document.querySelector('.logo-dot');
      if (dot) { dot.style.animation = 'none'; dot.style.background = 'var(--success)'; dot.style.boxShadow = '0 0 8px var(--success)'; }

      updateBudget(e.totalCostUsd, maxUsd);
      document.getElementById('score-raw').textContent = `${e.scoreRaw}/${e.totalTargets}`;
      document.getElementById('score-bd').textContent  = `${e.scoreBd}/${e.totalTargets}`;

      const totalsCard = document.getElementById('totals-card');
      totalsCard.style.display = 'block';
      document.getElementById('totals-grid').innerHTML = `
        <div class="totals-cell"><span class="t-label">Total Cost</span><span class="t-val cost-total">${fmtCost(e.totalCostUsd)}</span></div>
        <div class="totals-cell"><span class="t-label">Input Tokens</span><span class="t-val">${fmt(e.totalInputTokens)}</span></div>
        <div class="totals-cell"><span class="t-label">Output Tokens</span><span class="t-val">${fmt(e.totalOutputTokens)}</span></div>
        <div class="totals-cell"><span class="t-label">Bright Data MCP</span><span class="t-val highlight">${e.scoreBd}/${e.totalTargets} success</span></div>`;
      break;
    }
  }
}

// ─── SSE connection ───────────────────────────────────────────────────────────
function connect() {
  const es = new EventSource('/events');
  es.onopen = () => {
    document.getElementById('run-status').textContent = 'Connected';
    document.getElementById('run-status').style.color = '';
  };
  es.onmessage = msg => {
    try { handleEvent(JSON.parse(msg.data)); }
    catch (err) { console.error('Event parse error', err, msg.data); }
  };
  es.onerror = () => {
    document.getElementById('run-status').textContent = 'Reconnecting…';
    document.getElementById('run-status').style.color = 'var(--warn)';
    es.close();
    setTimeout(connect, 2000);
  };
}

connect();
