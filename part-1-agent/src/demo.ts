import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, writeFileSync } from 'fs';
import { startMcpServer, warmup, loadTools, shutdown } from './mcp-client.js';
import { runBaseline } from './baseline.js';
import { runBrightDataAgent } from './agent.js';
import { ANTHROPIC_API_KEY, MAX_USD, PORT } from './config.js';
import { startServer } from './server.js';
import { BudgetTracker } from './budget.js';
import { emit, bus } from './events.js';
import type { BaselineResult, BrightDataResult, ComparisonRow, TargetSite } from './tools.js';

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

// ─── Terminal subscriber — mirrors existing console output from the event bus ──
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

// ─── Terminal comparison table ────────────────────────────────────────────────
const COL = 74;

function cell(s: string, width: number): string {
  return s.slice(0, width).padEnd(width);
}

function printRow(
  idx: number,
  target: TargetSite,
  baseline: BaselineResult,
  bd: BrightDataResult
): void {
  const baselineStatus = baseline.error
    ? 'ERROR'
    : baseline.isBlocked
      ? `${baseline.status} (BLOCKED)`
      : `${baseline.status} (real content)`;

  const bdStatus =
    bd.error && !bd.success
      ? 'ERROR'
      : bd.success
        ? '200 (real content)'
        : '200 (no data)';

  const hdr = '─'.repeat(COL);
  const div = `├${'─'.repeat(22)}┬${'─'.repeat(22)}┬${'─'.repeat(COL - 46)}┤`;
  const bot = `└${'─'.repeat(22)}┴${'─'.repeat(22)}┴${'─'.repeat(COL - 46)}┘`;

  const row = (label: string, a: string, b: string) =>
    `│ ${cell(label, 20)} │ ${cell(a, 20)} │ ${cell(b, COL - 48)} │`;

  console.log(`\n┌${hdr}┐`);
  console.log(`│ Target #${idx + 1}: ${cell(target.name, COL - 13)} │`);
  console.log(`│ URL: ${cell(target.url, COL - 7)} │`);
  console.log(div);
  console.log(`│ ${cell('', 20)} │ ${cell('Raw HTTP', 20)} │ ${cell('Bright Data MCP', COL - 48)} │`);
  console.log(div);
  console.log(row('HTTP Status', baselineStatus, bdStatus));
  console.log(row('Data extracted', baseline.dataExtracted ? 'YES' : 'NO', bd.success ? `YES (${bd.dataExtracted.length} items)` : 'NO'));
  console.log(row('Blocked', baseline.isBlocked ? 'YES' : 'NO', bd.error && !bd.success ? 'ERROR' : 'NO'));
  console.log(row('Render retried', 'n/a', bd.renderRetried ? 'YES' : 'NO'));
  console.log(row('Latency', `${(baseline.latencyMs / 1000).toFixed(1)}s`, `${(bd.latencyMs / 1000).toFixed(1)}s`));
  console.log(row('Tools used', 'fetch()', bd.toolsUsed.slice(0, 2).join(', ') || 'none'));
  console.log(row('Started at', baseline.startedAt.slice(11, 23), bd.startedAt.slice(11, 23)));
  console.log(bot);
}

// ─── Final synthesis ──────────────────────────────────────────────────────────
async function synthesize(rows: ComparisonRow[], budget: BudgetTracker): Promise<void> {
  const anthropic = new Anthropic({
    apiKey: ANTHROPIC_API_KEY,
    defaultHeaders: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
  });
  const baselineWins = rows.filter(r => r.baseline.dataExtracted).length;
  const bdWins = rows.filter(r => r.brightData.success).length;
  const avgBase = rows.reduce((s, r) => s + r.baseline.latencyMs, 0) / rows.length;
  const avgBd = rows.reduce((s, r) => s + r.brightData.latencyMs, 0) / rows.length;

  const summary = rows.map(r => ({
    target: r.target,
    rawHttp: { blocked: r.baseline.isBlocked, dataExtracted: r.baseline.dataExtracted, latencyMs: r.baseline.latencyMs },
    brightData: { success: r.brightData.success, items: r.brightData.dataExtracted.length, latencyMs: r.brightData.latencyMs },
  }));

  const prompt = `Stress test results — raw HTTP vs Bright Data MCP tools:
${JSON.stringify(summary, null, 2)}

Raw HTTP success: ${baselineWins}/${rows.length}
Bright Data success: ${bdWins}/${rows.length}

Write a 3-sentence GTM insight starting with "Based on these results..." that explains what this means for a developer building a production data pipeline.`;

  const eq = '═'.repeat(COL + 2);
  console.log(`\n${eq}`);
  console.log('  BRIGHT DATA STRESS TEST — FINAL RESULTS');
  console.log(eq);
  console.log(`\n  Method           Success Rate   Avg Latency`);
  console.log(`  ${'─'.repeat(48)}`);
  console.log(`  Raw HTTP         ${baselineWins}/${rows.length} (${Math.round((baselineWins / rows.length) * 100)}%)          ${(avgBase / 1000).toFixed(1)}s`);
  console.log(`  Bright Data MCP  ${bdWins}/${rows.length} (${Math.round((bdWins / rows.length) * 100)}%)         ${(avgBd / 1000).toFixed(1)}s`);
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

  // Business impact: cost-per-data-point + projection
  const eq2 = '─'.repeat(COL + 2);
  console.log(`\n  BUSINESS IMPACT — COST PER DATA POINT`);
  console.log(`  ${eq2}`);
  const successRows = rows.filter(r => r.brightData.success && r.brightData.dataExtracted.length > 0);
  if (successRows.length > 0) {
    const totalCost = budget.total;
    const perTarget = totalCost / rows.length;
    console.log(`\n  Target                       Items    $/item     Projected (10k/day)`);
    console.log(`  ${'─'.repeat(68)}`);
    for (const r of successRows) {
      const items = r.brightData.dataExtracted.length;
      const cost = perTarget; // approximate per-target cost
      const perItem = cost / items;
      const dailyCost = perItem * 10_000;
      console.log(
        `  ${r.target.slice(0, 28).padEnd(28)} ${String(items).padStart(4)}    $${perItem.toFixed(4).padStart(7)}    $${dailyCost.toFixed(2)}/day`
      );
    }
    console.log(`\n  At scale: 10,000 data points costs ~$${(perTarget / (successRows[0]?.brightData.dataExtracted.length ?? 1) * 10_000).toFixed(2)}/day`);
    console.log(`  Break-even if data feeds one analyst, one price alert, or one sales signal.`);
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
      targets: rows.map(r => ({
        name: r.target,
        url: r.url,
        baseline: { blocked: r.baseline.isBlocked, dataExtracted: r.baseline.dataExtracted, latencyMs: r.baseline.latencyMs },
        brightData: { success: r.brightData.success, items: r.brightData.dataExtracted.length, latencyMs: r.brightData.latencyMs, toolsUsed: r.brightData.toolsUsed },
      })),
    };
    writeFileSync(`runs/run-${runId}.json`, JSON.stringify(artifact, null, 2));
    console.log(`  [run] Artifact saved → runs/run-${runId}.json`);
  } catch {
    // Non-critical — don't crash the demo if fs write fails
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const runId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const budget = new BudgetTracker(MAX_USD);
  attachTerminalLogger();
  startServer();

  console.log('\nBright Data Stress Test');
  console.log('═'.repeat(76));
  console.log(`Budget cap: $${MAX_USD.toFixed(2)}  |  Dashboard: http://localhost:${PORT}`);
  console.log('Targets: LinkedIn, Booking.com, G2 — all actively block raw HTTP scraping');
  console.log('─'.repeat(76) + '\n');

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
    console.log(`  [baseline] Running raw HTTP fetch...`);
    const baseline = await runBaseline(target.url, i);
    console.log(`  [baseline] ${baseline.isBlocked ? 'BLOCKED' : baseline.dataExtracted ? 'data extracted' : 'no data'} in ${baseline.latencyMs}ms`);

    let brightData: BrightDataResult;

    if (budget.isExhausted()) {
      console.log(`  [budget] Cap reached — skipping Bright Data agent for this target`);
      brightData = {
        url: target.url,
        method: 'bright_data',
        success: false,
        contentLength: 0,
        dataExtracted: [],
        toolsUsed: [],
        latencyMs: 0,
        startedAt: new Date().toISOString(),
        renderRetried: false,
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
      brightData,
      timeDeltaMs: new Date(brightData.startedAt).getTime() - new Date(baselineStart).getTime(),
    };
    rows.push(row);
    printRow(i, target, baseline, brightData);
  }

  await synthesize(rows, budget);

  const scoreRaw = rows.filter(r => r.baseline.dataExtracted).length;
  const scoreBd = rows.filter(r => r.brightData.success).length;

  emit({
    type: 'run:done',
    scoreRaw,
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
  // Server stays alive for review until Ctrl+C (handled in server.ts SIGINT)
}

main().catch(err => {
  console.error('[fatal]', err);
  process.exit(1);
});
