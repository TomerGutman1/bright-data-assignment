import Anthropic from '@anthropic-ai/sdk';
import { startMcpServer, warmup, loadTools, shutdown } from './mcp-client.js';
import { runBaseline } from './baseline.js';
import { runBrightDataAgent } from './agent.js';
import { ANTHROPIC_API_KEY } from './config.js';
import type { BaselineResult, BrightDataResult, ComparisonRow, TargetSite } from './tools.js';

const TARGETS: TargetSite[] = [
  {
    name: 'LinkedIn Company Page',
    url: 'https://www.linkedin.com/company/anthropic',
    dataSignals: ['employee count', 'company description', 'job listings'],
    expectedBlock: 'auth_wall',
    task: 'Navigate to https://www.linkedin.com/company/anthropic and extract: company description, employee count, and any visible job listing titles. LinkedIn may require authentication for full data — note if you encounter an auth wall. Extract whatever data is accessible.',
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
    task: 'Navigate to https://www.g2.com/products/slack/reviews and extract: the overall product rating, total review count, and text from at least 2 individual reviews.',
  },
];

// ─── Terminal formatting ───────────────────────────────────────────────────
// COL = inner content width; all box-drawing rows are exactly COL + 2 wide.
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

  // Each row is exactly COL + 2 chars wide.
  // Column widths: 20 | 20 | COL-48 (=26). Separators: ┬ between cols, spaces within.
  // Verify: 1+1+20+1+1+1+20+1+1+1+26+1+1 = 76 = COL+2 ✓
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

// ─── Final synthesis ──────────────────────────────────────────────────────
// Uses claude-haiku-4-5 — a deliberate choice: synthesis is 3 sentences,
// Haiku is 3× cheaper than Sonnet and has lower latency. Model selection matters.
async function synthesize(rows: ComparisonRow[]): Promise<void> {
  const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
  const baselineWins = rows.filter(r => r.baseline.dataExtracted).length;
  const bdWins = rows.filter(r => r.brightData.success).length;
  const avgBase = rows.reduce((s, r) => s + r.baseline.latencyMs, 0) / rows.length;
  const avgBd = rows.reduce((s, r) => s + r.brightData.latencyMs, 0) / rows.length;

  const summary = rows.map(r => ({
    target: r.target,
    rawHttp: {
      blocked: r.baseline.isBlocked,
      dataExtracted: r.baseline.dataExtracted,
      latencyMs: r.baseline.latencyMs,
    },
    brightData: {
      success: r.brightData.success,
      items: r.brightData.dataExtracted.length,
      latencyMs: r.brightData.latencyMs,
      renderRetried: r.brightData.renderRetried,
    },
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
  console.log(
    `  Raw HTTP         ${baselineWins}/${rows.length} (${Math.round((baselineWins / rows.length) * 100)}%)          ${(avgBase / 1000).toFixed(1)}s`
  );
  console.log(
    `  Bright Data MCP  ${bdWins}/${rows.length} (${Math.round((bdWins / rows.length) * 100)}%)         ${(avgBd / 1000).toFixed(1)}s`
  );

  // Streaming synthesis — insight appears word-by-word, no frozen terminal.
  // Model: claude-haiku-4-5 (3-sentence task, Haiku is sufficient and 3× cheaper).
  console.log(`\n  GTM Insight (claude-haiku-4-5, live):`);
  process.stdout.write('  ');

  try {
    const stream = anthropic.messages.stream({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 512,
      messages: [{ role: 'user', content: prompt }],
    });
    stream.on('text', text => process.stdout.write(text));
    await stream.finalMessage();
  } catch (err) {
    // Synthesis failure should not crash after all scraping is done
    process.stdout.write(`(synthesis unavailable: ${String(err).slice(0, 80)})`);
  }

  process.stdout.write('\n');
  console.log(`\n${eq}\n`);
}

// ─── Main ─────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  console.log('\nBright Data Stress Test');
  console.log('═'.repeat(76));
  console.log('Estimated runtime: 8–15 minutes (browser zone cold start + 3 sequential targets)');
  console.log('Targets: LinkedIn, Booking.com, G2 — all actively block raw HTTP scraping');
  console.log('─'.repeat(76) + '\n');

  const client = await startMcpServer();
  await warmup(client);
  const tools = await loadTools(client);

  const rows: ComparisonRow[] = [];

  for (let i = 0; i < TARGETS.length; i++) {
    const target = TARGETS[i];
    console.log(`\n[target ${i + 1}/${TARGETS.length}] ${target.name}`);
    console.log(`  URL: ${target.url}`);

    const baselineStart = new Date().toISOString();
    console.log(`  [baseline] Running raw HTTP fetch...`);
    const baseline = await runBaseline(target.url);
    console.log(
      `  [baseline] ${baseline.isBlocked ? 'BLOCKED' : baseline.dataExtracted ? 'data extracted' : 'no data'} in ${baseline.latencyMs}ms`
    );

    console.log(`  [brightdata] Running MCP agent (claude-sonnet-4-6 + streaming)...`);
    const brightData = await runBrightDataAgent(target.url, target.task, tools, client);
    console.log(
      `  [brightdata] ${brightData.success ? 'SUCCESS' : 'FAILED'} in ${brightData.latencyMs}ms`
    );

    const row: ComparisonRow = {
      target: target.name,
      url: target.url,
      baseline,
      brightData,
      timeDeltaMs:
        new Date(brightData.startedAt).getTime() - new Date(baselineStart).getTime(),
    };
    rows.push(row);
    printRow(i, target, baseline, brightData);
  }

  await synthesize(rows);
  await shutdown();
}

main().catch(err => {
  console.error('[fatal]', err);
  process.exit(1);
});
