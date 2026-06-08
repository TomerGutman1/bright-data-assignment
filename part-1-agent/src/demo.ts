import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, writeFileSync } from 'fs';
import { startMcpServer, warmup, loadTools, shutdown } from './mcp-client.js';
import { runBaseline } from './baseline.js';
import { runFirecrawl } from './firecrawl.js';
import { runBrightDataAgent } from './agent.js';
import { ANTHROPIC_API_KEY, MAX_USD, PORT, FIRECRAWL_API_KEY } from './config.js';
import { startServer } from './server.js';
import { BudgetTracker } from './budget.js';
import { emit, bus } from './events.js';
import type { BaselineResult, FirecrawlResult, BrightDataResult, ComparisonRow, TargetSite } from './tools.js';

const TARGETS: TargetSite[] = [
  {
    name: 'Amazon Product Page',
    url: 'https://www.amazon.com/dp/B0CHWRXH8B',
    dataSignals: ['product name', 'price', 'rating', 'review count'],
    expectedBlock: 'cloudflare_captcha',
    task: 'Navigate to https://www.amazon.com/dp/B0CHWRXH8B and extract: product name, current price, star rating, total review count, and availability status. If scrape_as_markdown returns the price and rating, return immediately as a success — do not make more than 2 tool calls.',
  },
  {
    name: 'Booking.com Hotel Search',
    url: 'https://www.booking.com/searchresults.html?ss=Paris&checkin=2026-08-01&checkout=2026-08-03',
    dataSignals: ['hotel names', 'prices', 'ratings'],
    expectedBlock: 'bot_fingerprint',
    task: 'Navigate to https://www.booking.com/searchresults.html?ss=Paris&checkin=2026-08-01&checkout=2026-08-03 and extract at least 3 hotel names with their prices and star ratings.',
  },
  {
    name: 'G2 Software Reviews',
    url: 'https://www.g2.com/products/slack/reviews',
    dataSignals: ['overall rating', 'review count', 'review text'],
    expectedBlock: 'cloudflare_js',
    task: 'Navigate to https://www.g2.com/products/slack/reviews and extract: the overall product rating, total review count, and any individual review snippets visible. If scrape_as_markdown returns data with the rating and review count, that is sufficient — return it immediately as a success without trying to get individual review text. Do not make more than 2 tool calls for this target.',
  },
];

// ─── Terminal subscriber ───────────────────────────────────────────────────────
function attachTerminalLogger(): void {
  bus.onRun(e => {
    switch (e.type) {
      case 'budget:warn':
        console.log(`\n  [budget] ⚠ ${Math.round(e.pct * 100)}% of $${e.maxUsd.toFixed(2)} cap used ($${e.cumulativeCostUsd.toFixed(3)})`);
        break;
      case 'budget:abort':
        console.log(`\n  [budget] ✖ Cap $${e.maxUsd.toFixed(2)} reached ($${e.cumulativeCostUsd.toFixed(3)}) — skipping remaining targets`);
        break;
    }
  });
}

// ─── 3-column terminal comparison table ───────────────────────────────────────
// Widths: label(18) | raw(14) | firecrawl(14) | bd(18) → total 75 chars
const L = 18, C1 = 14, C2 = 14, C3 = 18;
const TOTAL = L + C1 + C2 + C3 + 11; // 11 = separators + borders

function cell(s: string, w: number): string { return s.slice(0, w).padEnd(w); }

function printRow(
  idx: number,
  target: TargetSite,
  baseline: BaselineResult,
  fc: FirecrawlResult,
  bd: BrightDataResult
): void {
  const bStatus = baseline.isBlocked ? `${baseline.status} (BLOCKED)` : baseline.error ? 'ERROR' : `${baseline.status} (ok)`;
  const fcStatus = !fc.error || fc.dataExtracted ? (fc.contentLength > 0 ? '200 (ok)' : '—') : fc.error.includes('not set') ? '— (not set)' : fc.error.includes('Blocked') ? 'BLOCKED' : 'ERROR';
  const bdStatus = bd.success ? '200 (real content)' : bd.error ? 'ERROR' : '200 (no data)';

  const hdr = '─'.repeat(TOTAL - 2);
  const divider = `├${'─'.repeat(L + 2)}┬${'─'.repeat(C1 + 2)}┬${'─'.repeat(C2 + 2)}┬${'─'.repeat(C3 + 2)}┤`;
  const bottom  = `└${'─'.repeat(L + 2)}┴${'─'.repeat(C1 + 2)}┴${'─'.repeat(C2 + 2)}┴${'─'.repeat(C3 + 2)}┘`;
  const row = (label: string, a: string, b: string, c: string) =>
    `│ ${cell(label,L)} │ ${cell(a,C1)} │ ${cell(b,C2)} │ ${cell(c,C3)} │`;

  const fcLabel = FIRECRAWL_API_KEY ? 'Firecrawl' : 'Firecrawl (—)';

  console.log(`\n┌${hdr}┐`);
  console.log(`│ Target #${idx + 1}: ${cell(target.name, TOTAL - 14)} │`);
  console.log(`│ URL: ${cell(target.url, TOTAL - 8)} │`);
  console.log(divider);
  console.log(`│ ${cell('', L)} │ ${cell('Raw HTTP', C1)} │ ${cell(fcLabel, C2)} │ ${cell('Bright Data MCP', C3)} │`);
  console.log(divider);
  console.log(row('HTTP Status', bStatus, fcStatus, bdStatus));
  console.log(row('Data extracted',
    baseline.dataExtracted ? 'YES' : 'NO',
    fc.dataExtracted ? 'YES' : (fc.creditCost === 0 && !FIRECRAWL_API_KEY ? '—' : 'NO'),
    bd.success ? `YES (${bd.dataExtracted.length})` : 'NO'
  ));
  console.log(row('Blocked / Error',
    baseline.isBlocked ? 'YES' : 'NO',
    fc.error && !fc.dataExtracted && FIRECRAWL_API_KEY ? (fc.error.includes('Blocked') ? 'YES' : 'ERR') : 'NO',
    bd.error && !bd.success ? 'ERR' : 'NO'
  ));
  console.log(row('Latency',
    `${(baseline.latencyMs / 1000).toFixed(1)}s`,
    fc.latencyMs > 0 ? `${(fc.latencyMs / 1000).toFixed(1)}s` : '—',
    `${(bd.latencyMs / 1000).toFixed(1)}s`
  ));
  console.log(row('Cost/call', '$0.000', fc.creditCost > 0 ? '~$0.004' : '—', `$${(0).toFixed(3)}`));
  console.log(row('Tools', 'fetch()', FIRECRAWL_API_KEY ? 'firecrawl API' : '—', bd.toolsUsed.slice(0, 1).join(', ') || 'none'));
  console.log(bottom);
}

// ─── Final synthesis ──────────────────────────────────────────────────────────
async function synthesize(rows: ComparisonRow[], budget: BudgetTracker): Promise<void> {
  const anthropic = new Anthropic({
    apiKey: ANTHROPIC_API_KEY,
    defaultHeaders: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
  });
  const baselineWins = rows.filter(r => r.baseline.dataExtracted).length;
  const fcWins       = rows.filter(r => r.firecrawl.dataExtracted).length;
  const bdWins       = rows.filter(r => r.brightData.success).length;
  const avgBase      = rows.reduce((s, r) => s + r.baseline.latencyMs, 0) / rows.length;
  const avgFc        = rows.filter(r => r.firecrawl.latencyMs > 0).reduce((s, r) => s + r.firecrawl.latencyMs, 0) / (rows.filter(r => r.firecrawl.latencyMs > 0).length || 1);
  const avgBd        = rows.reduce((s, r) => s + r.brightData.latencyMs, 0) / rows.length;

  const fcConfigured = FIRECRAWL_API_KEY !== '';
  const summary = rows.map(r => ({
    target: r.target,
    rawHttp:   { blocked: r.baseline.isBlocked,    dataExtracted: r.baseline.dataExtracted,  latencyMs: r.baseline.latencyMs },
    firecrawl: fcConfigured ? { dataExtracted: r.firecrawl.dataExtracted, latencyMs: r.firecrawl.latencyMs, blocked: !r.firecrawl.dataExtracted && !!r.firecrawl.error } : null,
    brightData: { success: r.brightData.success, items: r.brightData.dataExtracted.length, latencyMs: r.brightData.latencyMs },
  }));

  const comparisonNote = fcConfigured
    ? `Firecrawl success: ${fcWins}/${rows.length}\n`
    : '';

  const prompt = `3-way stress test results — raw HTTP vs Firecrawl vs Bright Data MCP:
${JSON.stringify(summary, null, 2)}

Raw HTTP success: ${baselineWins}/${rows.length}
${comparisonNote}Bright Data MCP success: ${bdWins}/${rows.length}

Write a 3-sentence GTM insight starting with "Based on these results..." that explains what this means for a developer choosing a web scraping solution for a production data pipeline. ${fcConfigured ? 'Compare all three methods.' : 'Focus on Raw HTTP vs Bright Data.'} Output plain prose only — no markdown headers, no bullet points, no titles. Start immediately with "Based on these results".`;

  const eq = '═'.repeat(TOTAL);
  console.log(`\n${eq}`);
  console.log('  BRIGHT DATA STRESS TEST — FINAL RESULTS');
  console.log(eq);
  console.log(`\n  Method           Success Rate   Avg Latency   Cost/call`);
  console.log(`  ${'─'.repeat(56)}`);
  console.log(`  Raw HTTP         ${baselineWins}/${rows.length} (${Math.round((baselineWins/rows.length)*100)}%)          ${(avgBase/1000).toFixed(1)}s         $0.000`);
  if (fcConfigured) {
    console.log(`  Firecrawl        ${fcWins}/${rows.length} (${Math.round((fcWins/rows.length)*100)}%)          ${(avgFc/1000).toFixed(1)}s         ~$0.004`);
  }
  console.log(`  Bright Data MCP  ${bdWins}/${rows.length} (${Math.round((bdWins/rows.length)*100)}%)         ${(avgBd/1000).toFixed(1)}s         ~$0.005`);
  console.log(`\n  GTM Insight (claude-haiku-4-5, live):`);
  process.stdout.write('  ');

  try {
    const stream = anthropic.messages.stream({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 512,
      messages: [{ role: 'user', content: prompt }],
    });
    stream.on('text', text => {
      process.stdout.write(text);
      emit({ type: 'synthesis:text', text });
    });
    const resp = await stream.finalMessage();
    budget.record('claude-haiku-4-5-20251001', resp.usage, -1);
  } catch (err) {
    const msg = `(synthesis unavailable: ${String(err).slice(0, 80)})`;
    process.stdout.write(msg);
    emit({ type: 'synthesis:text', text: msg });
  }
  process.stdout.write('\n');

  // Business impact
  const eq2 = '─'.repeat(TOTAL);
  console.log(`\n  BUSINESS IMPACT — COST PER DATA POINT`);
  console.log(`  ${eq2}`);
  const successRows = rows.filter(r => r.brightData.success && r.brightData.dataExtracted.length > 0);
  if (successRows.length > 0) {
    const perTarget = budget.total / rows.length;
    console.log(`\n  Target                       Items    $/item     Projected (10k/day)`);
    console.log(`  ${'─'.repeat(68)}`);
    for (const r of successRows) {
      const items = r.brightData.dataExtracted.length;
      const perItem = perTarget / items;
      console.log(`  ${r.target.slice(0, 28).padEnd(28)} ${String(items).padStart(4)}    $${perItem.toFixed(4).padStart(7)}    $${(perItem * 10_000).toFixed(2)}/day`);
    }
    console.log(`\n  Break-even if data feeds one analyst, one price alert, or one sales signal.`);
  }
  console.log(`\n${eq}\n`);
}

// ─── Run artifact ─────────────────────────────────────────────────────────────
function writeRunArtifact(rows: ComparisonRow[], budget: BudgetTracker, runId: string): void {
  try {
    mkdirSync('runs', { recursive: true });
    const artifact = {
      runId,
      completedAt: new Date().toISOString(),
      totalCostUsd: budget.total,
      maxUsd: budget.max,
      totalInputTokens: budget.inputTokens,
      totalOutputTokens: budget.outputTokens,
      firecrawlConfigured: !!FIRECRAWL_API_KEY,
      targets: rows.map(r => ({
        name: r.target,
        url: r.url,
        baseline:  { blocked: r.baseline.isBlocked, dataExtracted: r.baseline.dataExtracted, latencyMs: r.baseline.latencyMs },
        firecrawl: { dataExtracted: r.firecrawl.dataExtracted, latencyMs: r.firecrawl.latencyMs, error: r.firecrawl.error },
        brightData: { success: r.brightData.success, items: r.brightData.dataExtracted.length, latencyMs: r.brightData.latencyMs, toolsUsed: r.brightData.toolsUsed },
      })),
    };
    writeFileSync(`runs/run-${runId}.json`, JSON.stringify(artifact, null, 2));
    console.log(`  [run] Artifact saved → runs/run-${runId}.json`);
  } catch {
    // Non-critical
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const runId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const budget = new BudgetTracker(MAX_USD);
  attachTerminalLogger();
  startServer();

  console.log('\nBright Data Stress Test — 3-way Comparison');
  console.log('═'.repeat(TOTAL));
  console.log(`Budget cap: $${MAX_USD.toFixed(2)}  |  Dashboard: http://localhost:${PORT}`);
  const fcNote = FIRECRAWL_API_KEY ? 'Firecrawl ✓' : 'Firecrawl ✗ (add FIRECRAWL_API_KEY to .env)';
  console.log(`Methods: Raw HTTP  |  ${fcNote}  |  Bright Data MCP`);
  console.log('─'.repeat(TOTAL) + '\n');

  const client = await startMcpServer();
  await warmup(client);
  const tools = await loadTools(client);

  emit({ type: 'run:start', targets: TARGETS.map(t => t.name) });

  const rows: ComparisonRow[] = [];

  for (let i = 0; i < TARGETS.length; i++) {
    const target = TARGETS[i];
    console.log(`\n[target ${i + 1}/${TARGETS.length}] ${target.name}`);
    console.log(`  URL: ${target.url}`);
    emit({ type: 'target:start', index: i, name: target.name, url: target.url });

    const baselineStart = new Date().toISOString();

    // Baseline + Firecrawl run in parallel (both are network calls with no shared state)
    console.log(`  [baseline + firecrawl] Running in parallel...`);
    const [baseline, firecrawl] = await Promise.all([
      runBaseline(target.url, i),
      runFirecrawl(target.url, i),
    ]);
    console.log(`  [baseline] ${baseline.isBlocked ? 'BLOCKED' : baseline.dataExtracted ? 'data extracted' : 'no data'} in ${baseline.latencyMs}ms`);
    if (FIRECRAWL_API_KEY) {
      console.log(`  [firecrawl] ${firecrawl.dataExtracted ? 'data extracted' : firecrawl.error?.includes('Blocked') ? 'BLOCKED' : 'no data'} in ${firecrawl.latencyMs}ms`);
    } else {
      console.log(`  [firecrawl] not configured (add FIRECRAWL_API_KEY to .env)`);
    }

    let brightData: BrightDataResult;

    if (budget.isExhausted()) {
      console.log(`  [budget] Cap reached — skipping Bright Data agent`);
      brightData = {
        url: target.url, method: 'bright_data', success: false, contentLength: 0,
        dataExtracted: [], toolsUsed: [], latencyMs: 0,
        startedAt: new Date().toISOString(), renderRetried: false,
        error: `Budget cap $${budget.max.toFixed(2)} reached — target skipped`,
      };
    } else {
      console.log(`  [brightdata] Running MCP agent (claude-sonnet-4-6 + streaming)...`);
      brightData = await runBrightDataAgent(target.url, target.task, tools, client, { targetIndex: i, budget });
      console.log(`  [brightdata] ${brightData.success ? 'SUCCESS' : 'FAILED'} in ${brightData.latencyMs}ms`);
    }

    emit({
      type: 'target:done',
      index: i,
      success: brightData.success,
      itemsExtracted: brightData.dataExtracted.length,
      latencyMs: brightData.latencyMs,
      toolsUsed: brightData.toolsUsed,
      error: brightData.error,
    });

    const row: ComparisonRow = {
      target: target.name,
      url: target.url,
      baseline,
      firecrawl,
      brightData,
      timeDeltaMs: new Date(brightData.startedAt).getTime() - new Date(baselineStart).getTime(),
    };
    rows.push(row);
    printRow(i, target, baseline, firecrawl, brightData);
  }

  await synthesize(rows, budget);

  const scoreRaw      = rows.filter(r => r.baseline.dataExtracted).length;
  const scoreFirecrawl = rows.filter(r => r.firecrawl.dataExtracted).length;
  const scoreBd       = rows.filter(r => r.brightData.success).length;

  emit({
    type: 'run:done',
    scoreRaw,
    scoreFirecrawl,
    scoreBd,
    totalTargets: TARGETS.length,
    totalCostUsd: budget.total,
    totalInputTokens: budget.inputTokens,
    totalOutputTokens: budget.outputTokens,
    runId,
  });

  console.log(`\n  Total API cost: $${budget.total.toFixed(4)}  (cap: $${budget.max.toFixed(2)})`);
  writeRunArtifact(rows, budget, runId);

  await shutdown();
}

main().catch(err => {
  console.error('[fatal]', err);
  process.exit(1);
});
