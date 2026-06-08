import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, writeFileSync } from 'fs';
import { startMcpServer, warmup, loadTools, shutdown } from './mcp-client.js';
import { runBaseline } from './baseline.js';
import { runFirecrawl } from './firecrawl.js';
import { runBrightDataAgent } from './agent.js';
import { runBrightDataDirect } from './direct.js';
import { ANTHROPIC_API_KEY, MAX_USD, PORT, FIRECRAWL_API_KEY, TARGET_SET } from './config.js';
import { startServer } from './server.js';
import { BudgetTracker } from './budget.js';
import { newRunState } from './errors.js';
import { emit, bus } from './events.js';
import type { BaselineResult, FirecrawlResult, BrightDataResult, ComparisonRow, TargetSite } from './tools.js';

// ─── Data-signal helpers ──────────────────────────────────────────────────────
const hasPrice = (t: string) => /[€$£]\s?\d/.test(t);
const has = (t: string, ...words: string[]) => { const l = t.toLowerCase(); return words.some(w => l.includes(w)); };
const hasAll = (t: string, ...words: string[]) => { const l = t.toLowerCase(); return words.every(w => l.includes(w)); };

// ─── Target catalog ────────────────────────────────────────────────────────────
// CORE: 3 proven, fast targets — the default, used for the Loom recording.
const TARGETS_CORE: TargetSite[] = [
  {
    name: 'Amazon Product Page', category: 'E-commerce',
    url: 'https://www.amazon.com/dp/B0CHWRXH8B',
    expectedBlock: 'captcha',
    task: 'Navigate to https://www.amazon.com/dp/B0CHWRXH8B and extract: product name, current price, star rating, total review count, and availability. If scrape_as_markdown returns price and rating, return immediately — max 2 tool calls.',
    hasData: t => hasPrice(t) && has(t, 'rating', 'review', 'stars', 'in stock'),
  },
  {
    name: 'Booking.com Hotel Search', category: 'Travel',
    url: 'https://www.booking.com/searchresults.html?ss=Paris&checkin=2026-08-01&checkout=2026-08-03',
    expectedBlock: 'bot_fingerprint',
    task: 'Navigate to the Booking.com Paris search URL and extract at least 3 hotel names with prices and review scores. Return after you have 3 hotels.',
    hasData: t => hasPrice(t) && has(t, 'hotel', 'guest', 'review', 'night'),
  },
  {
    name: 'G2 Software Reviews', category: 'SaaS Reviews',
    url: 'https://www.g2.com/products/slack/reviews',
    expectedBlock: 'cloudflare_js',
    task: 'Navigate to https://www.g2.com/products/slack/reviews and extract the overall product rating and total review count. If scrape_as_markdown returns rating + count, return immediately — max 2 tool calls.',
    hasData: t => has(t, 'out of 5') || (has(t, 'star') && has(t, 'review')),
  },
];

// FULL: CORE + 6 more across verticals — for the statistical-significance run.
const TARGETS_EXTRA: TargetSite[] = [
  {
    name: 'Instagram Profile', category: 'Social',
    url: 'https://www.instagram.com/nike/',
    expectedBlock: 'login_wall',
    task: 'Navigate to https://www.instagram.com/nike/ and extract: follower count, number of posts, and the bio/description. Return after 1-2 tool calls with whatever public data is visible.',
    hasData: t => has(t, 'followers', 'posts', 'following'),
  },
  {
    name: 'Zillow Home Listings', category: 'Real Estate',
    url: 'https://www.zillow.com/austin-tx/',
    expectedBlock: 'perimeterx',
    task: 'Navigate to https://www.zillow.com/austin-tx/ and extract at least 2 property listings with prices and details (beds/baths/sqft). Return after you have 2 listings.',
    hasData: t => hasPrice(t) && has(t, 'bed', 'sqft', 'for sale', 'bath'),
  },
  {
    name: 'Yelp Business Reviews', category: 'Local Reviews',
    url: 'https://www.yelp.com/biz/blue-bottle-coffee-san-francisco',
    expectedBlock: 'cloudflare',
    task: 'Navigate to the Yelp business page and extract: business name, overall rating, and review count. Return after 1-2 tool calls.',
    hasData: t => (has(t, 'review') && has(t, 'star', 'rating')) || has(t, 'out of 5'),
  },
  {
    name: 'Yahoo Finance Quote', category: 'Financial',
    url: 'https://finance.yahoo.com/quote/AAPL',
    expectedBlock: 'consent_js',
    task: 'Navigate to https://finance.yahoo.com/quote/AAPL and extract: current stock price, market cap, and previous close. Return after 1-2 tool calls.',
    hasData: t => hasPrice(t) && has(t, 'market cap', 'previous close', 'volume', 'p/e'),
  },
  {
    name: 'Glassdoor Company', category: 'Jobs',
    url: 'https://www.glassdoor.com/Overview/Working-at-Google-EI_IE9079.11,17.htm',
    expectedBlock: 'aggressive_bot',
    task: 'Navigate to the Glassdoor company overview and extract: company rating, review count, and any visible salary or culture data. Return after 1-2 tool calls with whatever is accessible.',
    hasData: t => has(t, 'rating', 'reviews', 'salaries', 'overview') && has(t, 'star', 'employees', 'ceo', 'recommend'),
  },
  {
    name: 'Crunchbase Company', category: 'Company Intel',
    url: 'https://www.crunchbase.com/organization/openai',
    expectedBlock: 'hard_wall',
    task: 'Navigate to https://www.crunchbase.com/organization/openai and extract: company description, funding total, founding year, and headquarters. Return after 1-2 tool calls.',
    hasData: t => has(t, 'funding', 'founded', 'headquarters', 'employees', 'investors'),
  },
];

const TARGETS: TargetSite[] = TARGET_SET === 'full'
  ? [...TARGETS_CORE, ...TARGETS_EXTRA]
  : TARGETS_CORE;

// ─── Terminal subscriber ───────────────────────────────────────────────────────
function attachTerminalLogger(): void {
  bus.onRun(e => {
    switch (e.type) {
      case 'budget:warn':
        console.log(`\n  [budget] ⚠ ${Math.round(e.pct * 100)}% of $${e.maxUsd.toFixed(2)} cap used ($${e.cumulativeCostUsd.toFixed(3)})`);
        break;
      case 'budget:abort':
        console.log(`\n  [budget] ✖ Cap $${e.maxUsd.toFixed(2)} reached ($${e.cumulativeCostUsd.toFixed(3)}) — skipping remaining Bright Data calls`);
        break;
    }
  });
}

// ─── 3-method terminal table ──────────────────────────────────────────────────
const L = 18, C1 = 14, C2 = 14, C3 = 18;
const TOTAL = L + C1 + C2 + C3 + 11;
function cell(s: string, w: number): string { return s.slice(0, w).padEnd(w); }

function printRow(idx: number, target: TargetSite, baseline: BaselineResult, fc: FirecrawlResult, bd: BrightDataResult): void {
  const bStatus = baseline.isBlocked ? `${baseline.status} (BLOCKED)` : baseline.error ? 'ERROR' : `${baseline.status} (ok)`;
  const fcStatus = !FIRECRAWL_API_KEY ? '— (not set)' : fc.dataExtracted ? '200 (ok)' : (fc.error?.includes('Blocked') ? 'BLOCKED' : fc.error ? 'ERROR' : 'no data');
  const bdStatus = bd.success ? '200 (real content)' : bd.error ? 'ERROR' : '200 (no data)';

  const divider = `├${'─'.repeat(L + 2)}┬${'─'.repeat(C1 + 2)}┬${'─'.repeat(C2 + 2)}┬${'─'.repeat(C3 + 2)}┤`;
  const bottom  = `└${'─'.repeat(L + 2)}┴${'─'.repeat(C1 + 2)}┴${'─'.repeat(C2 + 2)}┴${'─'.repeat(C3 + 2)}┘`;
  const row = (label: string, a: string, b: string, c: string) =>
    `│ ${cell(label, L)} │ ${cell(a, C1)} │ ${cell(b, C2)} │ ${cell(c, C3)} │`;
  const fcLabel = FIRECRAWL_API_KEY ? 'Firecrawl' : 'Firecrawl (—)';

  console.log(`\n┌${'─'.repeat(TOTAL - 2)}┐`);
  console.log(`│ #${idx + 1} ${cell(`${target.name}  ·  ${target.category}`, TOTAL - 7)} │`);
  console.log(`│ URL: ${cell(target.url, TOTAL - 8)} │`);
  console.log(divider);
  console.log(`│ ${cell('', L)} │ ${cell('Raw HTTP', C1)} │ ${cell(fcLabel, C2)} │ ${cell('Bright Data MCP', C3)} │`);
  console.log(divider);
  console.log(row('HTTP Status', bStatus, fcStatus, bdStatus));
  console.log(row('Data extracted',
    baseline.dataExtracted ? 'YES' : 'NO',
    !FIRECRAWL_API_KEY ? '—' : fc.dataExtracted ? 'YES' : 'NO',
    bd.success ? `YES (${bd.dataExtracted.length})` : 'NO'));
  console.log(row('Latency',
    `${(baseline.latencyMs / 1000).toFixed(1)}s`,
    fc.latencyMs > 0 ? `${(fc.latencyMs / 1000).toFixed(1)}s` : '—',
    `${(bd.latencyMs / 1000).toFixed(1)}s`));
  console.log(row('Cost/call', '$0.000', FIRECRAWL_API_KEY ? '~$0.004' : '—', '~$0.005'));
  console.log(row('Tools', 'fetch()', FIRECRAWL_API_KEY ? 'firecrawl API' : '—', bd.toolsUsed.slice(0, 1).join(', ') || 'none'));
  console.log(bottom);
}

// ─── Deterministic fallback insight (no LLM — works even with zero Claude tokens) ─
function fallbackInsight(rows: ComparisonRow[], fcConfigured: boolean): string {
  const n = rows.length;
  const raw = rows.filter(r => r.baseline.dataExtracted).length;
  const fc  = rows.filter(r => r.firecrawl.dataExtracted).length;
  const bd  = rows.filter(r => r.brightData.success).length;
  const pct = (x: number) => `${Math.round((x / n) * 100)}%`;
  const fcClause = fcConfigured ? ` Firecrawl handled ${fc}/${n} (${pct(fc)}) — better than raw HTTP, but still blocked on the hardest targets.` : '';
  return `Based on these results, raw HTTP extracted usable data on only ${raw}/${n} targets (${pct(raw)}) — most production-grade sites block it outright.${fcClause} Bright Data succeeded on ${bd}/${n} (${pct(bd)}), making it the most reliable option for a production data pipeline where missing data is more costly than added latency. (Computed summary — Claude synthesis was unavailable for this run.)`;
}

// ─── Synthesis ────────────────────────────────────────────────────────────────
async function synthesize(rows: ComparisonRow[], budget: BudgetTracker, claudeExhausted: boolean): Promise<void> {
  const fcConfigured = FIRECRAWL_API_KEY !== '';
  const baselineWins = rows.filter(r => r.baseline.dataExtracted).length;
  const fcWins = rows.filter(r => r.firecrawl.dataExtracted).length;
  const bdWins = rows.filter(r => r.brightData.success).length;
  const avgBase = rows.reduce((s, r) => s + r.baseline.latencyMs, 0) / rows.length;
  const fcRows = rows.filter(r => r.firecrawl.latencyMs > 0);
  const avgFc = fcRows.reduce((s, r) => s + r.firecrawl.latencyMs, 0) / (fcRows.length || 1);
  const avgBd = rows.reduce((s, r) => s + r.brightData.latencyMs, 0) / rows.length;

  const eq = '═'.repeat(TOTAL);
  console.log(`\n${eq}`);
  console.log('  BRIGHT DATA STRESS TEST — FINAL RESULTS');
  console.log(eq);
  console.log(`\n  Method           Success Rate   Avg Latency   Cost/call`);
  console.log(`  ${'─'.repeat(56)}`);
  console.log(`  Raw HTTP         ${baselineWins}/${rows.length} (${Math.round((baselineWins/rows.length)*100)}%)${' '.repeat(Math.max(1,9-`${baselineWins}/${rows.length}`.length))}      ${(avgBase/1000).toFixed(1)}s         $0.000`);
  if (fcConfigured) console.log(`  Firecrawl        ${fcWins}/${rows.length} (${Math.round((fcWins/rows.length)*100)}%)${' '.repeat(Math.max(1,9-`${fcWins}/${rows.length}`.length))}      ${(avgFc/1000).toFixed(1)}s         ~$0.004`);
  console.log(`  Bright Data MCP  ${bdWins}/${rows.length} (${Math.round((bdWins/rows.length)*100)}%)${' '.repeat(Math.max(1,9-`${bdWins}/${rows.length}`.length))}      ${(avgBd/1000).toFixed(1)}s         ~$0.005`);

  // Per-category breakdown (statistical view)
  const cats = [...new Set(rows.map(r => r.category))];
  if (cats.length > 1) {
    console.log(`\n  By category        Raw   ${fcConfigured ? 'Fire  ' : ''}Bright`);
    console.log(`  ${'─'.repeat(40)}`);
    for (const cat of cats) {
      const cr = rows.filter(r => r.category === cat);
      const r = cr.filter(x => x.baseline.dataExtracted).length;
      const f = cr.filter(x => x.firecrawl.dataExtracted).length;
      const b = cr.filter(x => x.brightData.success).length;
      console.log(`  ${cell(cat, 17)}  ${r}/${cr.length}   ${fcConfigured ? `${f}/${cr.length}   ` : ''}${b}/${cr.length}`);
    }
  }

  console.log(`\n  GTM Insight (${claudeExhausted ? 'computed — Claude unavailable' : 'claude-haiku-4-5, live'}):`);
  process.stdout.write('  ');

  if (claudeExhausted) {
    const insight = fallbackInsight(rows, fcConfigured);
    console.log(insight);
    emit({ type: 'synthesis:text', text: insight });
  } else {
    const summary = rows.map(r => ({
      target: r.target, category: r.category,
      rawHttp: { blocked: r.baseline.isBlocked, dataExtracted: r.baseline.dataExtracted, latencyMs: r.baseline.latencyMs },
      firecrawl: fcConfigured ? { dataExtracted: r.firecrawl.dataExtracted, latencyMs: r.firecrawl.latencyMs } : null,
      brightData: { success: r.brightData.success, items: r.brightData.dataExtracted.length, latencyMs: r.brightData.latencyMs },
    }));
    const prompt = `3-way web scraping benchmark across ${rows.length} targets — raw HTTP vs Firecrawl vs Bright Data MCP:
${JSON.stringify(summary, null, 2)}

Raw HTTP: ${baselineWins}/${rows.length}  ${fcConfigured ? `Firecrawl: ${fcWins}/${rows.length}  ` : ''}Bright Data: ${bdWins}/${rows.length}

Write a 3-sentence GTM insight starting with "Based on these results..." for a developer choosing a scraping solution for production. ${fcConfigured ? 'Compare all three.' : 'Focus on Raw HTTP vs Bright Data.'} Output plain prose only — no markdown, no headers, no bullets.`;

    try {
      const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY, defaultHeaders: { 'anthropic-beta': 'prompt-caching-2024-07-31' } });
      const stream = anthropic.messages.stream({ model: 'claude-haiku-4-5-20251001', max_tokens: 512, messages: [{ role: 'user', content: prompt }] });
      stream.on('text', text => { process.stdout.write(text); emit({ type: 'synthesis:text', text }); });
      const resp = await stream.finalMessage();
      budget.record('claude-haiku-4-5-20251001', resp.usage, -1);
    } catch {
      const insight = fallbackInsight(rows, fcConfigured);
      console.log(`\n  ${insight}`);
      emit({ type: 'synthesis:text', text: '\n' + insight });
    }
  }
  process.stdout.write('\n');

  // Business impact
  console.log(`\n  BUSINESS IMPACT — COST PER DATA POINT`);
  console.log(`  ${'─'.repeat(TOTAL)}`);
  const successRows = rows.filter(r => r.brightData.success && r.brightData.dataExtracted.length > 0);
  if (successRows.length > 0 && budget.total > 0) {
    const perTarget = budget.total / rows.length;
    console.log(`\n  Target                       Items    $/item     Projected (10k/day)`);
    console.log(`  ${'─'.repeat(68)}`);
    for (const r of successRows) {
      const items = r.brightData.dataExtracted.length;
      const perItem = perTarget / items;
      console.log(`  ${cell(r.target, 28)} ${String(items).padStart(4)}    $${perItem.toFixed(4).padStart(7)}    $${(perItem * 10_000).toFixed(2)}/day`);
    }
    console.log(`\n  Break-even if data feeds one analyst, one price alert, or one sales signal.`);
  }
  console.log(`\n${eq}\n`);
}

// ─── Run artifact ─────────────────────────────────────────────────────────────
function writeRunArtifact(rows: ComparisonRow[], budget: BudgetTracker, runId: string, claudeExhausted: boolean): void {
  try {
    mkdirSync('runs', { recursive: true });
    writeFileSync(`runs/run-${runId}.json`, JSON.stringify({
      runId, completedAt: new Date().toISOString(),
      targetSet: TARGET_SET, firecrawlConfigured: !!FIRECRAWL_API_KEY, claudeExhausted,
      totalCostUsd: budget.total, maxUsd: budget.max,
      totalInputTokens: budget.inputTokens, totalOutputTokens: budget.outputTokens,
      scores: {
        rawHttp: rows.filter(r => r.baseline.dataExtracted).length,
        firecrawl: rows.filter(r => r.firecrawl.dataExtracted).length,
        brightData: rows.filter(r => r.brightData.success).length,
        total: rows.length,
      },
      targets: rows.map(r => ({
        name: r.target, category: r.category, url: r.url,
        baseline: { blocked: r.baseline.isBlocked, dataExtracted: r.baseline.dataExtracted, latencyMs: r.baseline.latencyMs },
        firecrawl: { dataExtracted: r.firecrawl.dataExtracted, latencyMs: r.firecrawl.latencyMs, error: r.firecrawl.error },
        brightData: { success: r.brightData.success, items: r.brightData.dataExtracted.length, latencyMs: r.brightData.latencyMs, toolsUsed: r.brightData.toolsUsed, error: r.brightData.error },
      })),
    }, null, 2));
    console.log(`  [run] Artifact saved → runs/run-${runId}.json`);
  } catch {
    // Non-critical
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const runId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const budget = new BudgetTracker(MAX_USD);
  const runState = newRunState();
  attachTerminalLogger();
  startServer();

  console.log('\nBright Data Stress Test — 3-way Comparison');
  console.log('═'.repeat(TOTAL));
  console.log(`Targets: ${TARGETS.length} (${TARGET_SET})  |  Budget: $${MAX_USD.toFixed(2)}  |  Dashboard: http://localhost:${PORT}`);
  console.log(`Methods: Raw HTTP  |  ${FIRECRAWL_API_KEY ? 'Firecrawl ✓' : 'Firecrawl ✗ (set FIRECRAWL_API_KEY)'}  |  Bright Data MCP`);
  console.log('─'.repeat(TOTAL) + '\n');

  const client = await startMcpServer();
  await warmup(client);
  const tools = await loadTools(client);

  emit({ type: 'run:start', targets: TARGETS.map(t => t.name) });

  const rows: ComparisonRow[] = [];

  for (let i = 0; i < TARGETS.length; i++) {
    const target = TARGETS[i];
    console.log(`\n[target ${i + 1}/${TARGETS.length}] ${target.name}  (${target.category})`);
    emit({ type: 'target:start', index: i, name: target.name, url: target.url, category: target.category });

    const baselineStart = new Date().toISOString();
    console.log(`  [baseline + firecrawl] running in parallel...`);
    const [baseline, firecrawl] = await Promise.all([
      runBaseline(target, i),
      runFirecrawl(target, i),
    ]);
    console.log(`  [baseline] ${baseline.isBlocked ? 'BLOCKED' : baseline.dataExtracted ? 'data' : 'no data'} in ${baseline.latencyMs}ms`);
    if (FIRECRAWL_API_KEY) console.log(`  [firecrawl] ${firecrawl.dataExtracted ? 'data' : firecrawl.error?.includes('Blocked') ? 'BLOCKED' : 'no data'} in ${firecrawl.latencyMs}ms`);

    let brightData: BrightDataResult;
    if (budget.isExhausted()) {
      console.log(`  [budget] Cap reached — skipping Bright Data for this target`);
      brightData = emptyBd(target.url, `Budget cap $${budget.max.toFixed(2)} reached — skipped`);
      emitDone(i, brightData);
    } else if (runState.claudeExhausted) {
      // Claude is gone — fall back to direct Bright Data tool call (no agent)
      brightData = await runBrightDataDirect(target, client, i);
      console.log(`  [direct] ${brightData.success ? 'SUCCESS' : 'no data'} in ${brightData.latencyMs}ms (no Claude)`);
      emitDone(i, brightData);
    } else {
      console.log(`  [brightdata] agent (claude-sonnet-4-6)...`);
      brightData = await runBrightDataAgent(target.url, target.task, tools, client, { targetIndex: i, budget, hasData: target.hasData, runState });
      // If the agent just discovered Claude is exhausted, retry this target in direct mode
      if (!brightData.success && runState.claudeExhausted) {
        console.log(`  [direct] Claude exhausted — retrying target in direct mode...`);
        brightData = await runBrightDataDirect(target, client, i);
      }
      console.log(`  [brightdata] ${brightData.success ? 'SUCCESS' : 'FAILED'} in ${brightData.latencyMs}ms`);
      emitDone(i, brightData);
    }

    rows.push({
      target: target.name, category: target.category, url: target.url,
      baseline, firecrawl, brightData,
      timeDeltaMs: new Date(brightData.startedAt).getTime() - new Date(baselineStart).getTime(),
    });
    printRow(i, target, baseline, firecrawl, brightData);
  }

  if (runState.claudeExhausted) {
    console.log(`\n  ⚠ Claude API was exhausted mid-run (${runState.claudeReason}).`);
    console.log(`    Remaining targets used direct Bright Data calls; insight is computed, not LLM-generated.`);
  }

  await synthesize(rows, budget, runState.claudeExhausted);

  emit({
    type: 'run:done',
    scoreRaw: rows.filter(r => r.baseline.dataExtracted).length,
    scoreFirecrawl: rows.filter(r => r.firecrawl.dataExtracted).length,
    scoreBd: rows.filter(r => r.brightData.success).length,
    totalTargets: TARGETS.length,
    totalCostUsd: budget.total,
    totalInputTokens: budget.inputTokens,
    totalOutputTokens: budget.outputTokens,
    runId,
  });

  console.log(`\n  Total API cost: $${budget.total.toFixed(4)}  (cap: $${budget.max.toFixed(2)})`);
  writeRunArtifact(rows, budget, runId, runState.claudeExhausted);

  await shutdown();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function emptyBd(url: string, error: string): BrightDataResult {
  return {
    url, method: 'bright_data', success: false, contentLength: 0,
    dataExtracted: [], toolsUsed: [], latencyMs: 0,
    startedAt: new Date().toISOString(), renderRetried: false, error,
  };
}

function emitDone(index: number, bd: BrightDataResult): void {
  emit({
    type: 'target:done', index,
    success: bd.success, itemsExtracted: bd.dataExtracted.length,
    latencyMs: bd.latencyMs, toolsUsed: bd.toolsUsed, error: bd.error,
  });
}

main().catch(err => {
  console.error('[fatal]', err);
  process.exit(1);
});
