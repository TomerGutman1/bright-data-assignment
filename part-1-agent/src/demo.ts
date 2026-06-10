import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, writeFileSync } from 'fs';
import { startMcpServer, warmup, loadTools, shutdown } from './mcp-client.js';
import { runBaseline } from './baseline.js';
import { runFirecrawl } from './firecrawl.js';
import { runBrightDataAgent } from './agent.js';
import { runBrightDataDirect } from './direct.js';
import { ANTHROPIC_API_KEY, MAX_USD, PORT, FIRECRAWL_API_KEY, TARGET_SET, CONCURRENCY } from './config.js';
import { startServer, waitForStartSignal } from './server.js';
import { BudgetTracker } from './budget.js';
import { newRunState } from './errors.js';
import { emit, bus } from './events.js';
import { TARGETS } from './targets.js';
import type { BaselineResult, FirecrawlResult, BrightDataResult, ComparisonRow, TargetSite } from './tools.js';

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

// ─── Deterministic fallback verdict (no LLM — works even with zero Claude tokens) ─
// Neutral: reports the raw numbers and the honest tradeoff, names whichever method
// actually led, and does NOT advocate for any vendor.
function fallbackInsight(rows: ComparisonRow[], fcConfigured: boolean): string {
  const n = rows.length;
  const raw = rows.filter(r => r.baseline.dataExtracted).length;
  const fc  = rows.filter(r => r.firecrawl.dataExtracted).length;
  const bd  = rows.filter(r => r.brightData.success).length;
  const pct = (x: number) => `${Math.round((x / n) * 100)}%`;
  // Latency averaged over SUCCESSFUL extractions only — a timeout/failure isn't a
  // "slow success", so its time must not be averaged into the latency figure.
  const avgOk = (sel: (r: ComparisonRow) => number, ok: (r: ComparisonRow) => boolean) => {
    const v = rows.filter(ok).map(sel);
    return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length / 1000) : 0;
  };
  const rawAvg = avgOk(r => r.baseline.latencyMs, r => r.baseline.dataExtracted);
  const bdAvg = avgOk(r => r.brightData.latencyMs, r => r.brightData.success);

  // Name the actual leader by success count — even if it isn't Bright Data
  const board = [
    { name: 'Bright Data', score: bd },
    ...(fcConfigured ? [{ name: 'Firecrawl', score: fc }] : []),
    { name: 'raw HTTP', score: raw },
  ].sort((a, b) => b.score - a.score);
  const leader = board[0];

  const fcClause = fcConfigured ? ` Firecrawl: ${fc}/${n} (${pct(fc)}).` : '';
  // Hardest tier — sites that blocked both other methods, and how many Bright Data still reached
  const hard = rows.filter(r => !r.baseline.dataExtracted && (fcConfigured ? !r.firecrawl.dataExtracted : true));
  const hardBd = hard.filter(r => r.brightData.success).length;
  const hardClause = hard.length > 0
    ? ` On the ${hard.length} site(s) that blocked ${fcConfigured ? 'both raw HTTP and Firecrawl' : 'raw HTTP'}, Bright Data reached ${hardBd} — that is its real differentiation.`
    : '';
  return `Based on these results, raw HTTP extracted usable data on ${raw}/${n} targets (${pct(raw)}).${fcClause} Bright Data: ${bd}/${n} (${pct(bd)}). Highest overall success: ${leader.name} (${leader.score}/${n}).${hardClause} Tradeoff: raw HTTP averaged ~${rawAvg}s but failed on protected sites; Bright Data averaged ~${bdAvg}s on successes — the higher reach comes at a real latency cost, so the right choice depends on whether missing data or slow data hurts more for a given pipeline. (Computed summary — Claude synthesis was unavailable for this run.)`;
}

// ─── Synthesis ────────────────────────────────────────────────────────────────
async function synthesize(rows: ComparisonRow[], budget: BudgetTracker, claudeExhausted: boolean): Promise<void> {
  const fcConfigured = FIRECRAWL_API_KEY !== '';
  const baselineWins = rows.filter(r => r.baseline.dataExtracted).length;
  const fcWins = rows.filter(r => r.firecrawl.dataExtracted).length;
  const bdWins = rows.filter(r => r.brightData.success).length;
  // Latency over SUCCESSFUL extractions only — failures/timeouts are not "slow successes".
  const meanOk = (sel: (r: ComparisonRow) => number, ok: (r: ComparisonRow) => boolean) => {
    const v = rows.filter(ok).map(sel);
    return v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
  };
  const avgBase = meanOk(r => r.baseline.latencyMs, r => r.baseline.dataExtracted);
  const avgFc = meanOk(r => r.firecrawl.latencyMs, r => r.firecrawl.dataExtracted);
  const avgBd = meanOk(r => r.brightData.latencyMs, r => r.brightData.success);

  const eq = '═'.repeat(TOTAL);
  console.log(`\n${eq}`);
  console.log('  BRIGHT DATA STRESS TEST — FINAL RESULTS');
  console.log(eq);
  console.log(`\n  Method           Success Rate   Avg Latency*  Cost/call    (*successful extractions only)`);
  console.log(`  ${'─'.repeat(56)}`);
  console.log(`  Raw HTTP         ${baselineWins}/${rows.length} (${Math.round((baselineWins/rows.length)*100)}%)${' '.repeat(Math.max(1,9-`${baselineWins}/${rows.length}`.length))}      ${(avgBase/1000).toFixed(1)}s         $0.000`);
  if (fcConfigured) console.log(`  Firecrawl        ${fcWins}/${rows.length} (${Math.round((fcWins/rows.length)*100)}%)${' '.repeat(Math.max(1,9-`${fcWins}/${rows.length}`.length))}      ${(avgFc/1000).toFixed(1)}s         ~$0.004`);
  console.log(`  Bright Data MCP  ${bdWins}/${rows.length} (${Math.round((bdWins/rows.length)*100)}%)${' '.repeat(Math.max(1,9-`${bdWins}/${rows.length}`.length))}      ${(avgBd/1000).toFixed(1)}s         ~$0.005`);

  // Hardest-tier headline — the honest stat that shows where Bright Data is irreplaceable
  const hardest = rows.filter(r => !r.baseline.dataExtracted && (fcConfigured ? !r.firecrawl.dataExtracted : true));
  const hardestBd = hardest.filter(r => r.brightData.success).length;
  if (hardest.length > 0) {
    const both = fcConfigured ? 'both raw HTTP and Firecrawl' : 'raw HTTP';
    console.log(`\n  ⭐ On the ${hardest.length} site(s) that blocked ${both}, Bright Data got in on ${hardestBd}.`);
  }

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

  console.log(`\n  Stress-Test Verdict (${claudeExhausted ? 'computed — Claude unavailable' : 'claude-haiku-4-5, live'}):`);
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
Hardest tier — sites that blocked ${fcConfigured ? 'BOTH raw HTTP and Firecrawl' : 'raw HTTP'}: ${hardest.length}; Bright Data reached ${hardestBd} of them.

You are an impartial benchmark analyst, NOT a salesperson. Write a 3-sentence verdict starting with "Based on these results..." for a developer choosing a scraping tool. Be brutally honest: report failures and weaknesses as plainly as strengths, name the actual leader by the numbers even if it is not Bright Data, and say plainly if a faster or cheaper method wins for common cases. Call out Bright Data's latency cost explicitly. BUT also state the hardest-tier finding factually — how many sites that defeated both other methods Bright Data still reached — since that is its genuine differentiation. Do not advocate for any vendor; just report both truths. ${fcConfigured ? 'Compare all three.' : 'Compare Raw HTTP and Bright Data.'} Output plain prose only — no markdown, no headers, no bullets.`;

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

  // Cost accounting — honest about what is and isn't measured
  console.log(`\n  LLM COST PER EXTRACTED ITEM  (Claude agent only — Bright Data bandwidth billed separately, not measured here)`);
  console.log(`  ${'─'.repeat(TOTAL)}`);
  const successRows = rows.filter(r => r.brightData.success && r.brightData.dataExtracted.length > 0);
  if (successRows.length > 0 && budget.total > 0) {
    const perTarget = budget.total / rows.length;
    console.log(`\n  Target                       Items    $/item (Claude)`);
    console.log(`  ${'─'.repeat(50)}`);
    for (const r of successRows) {
      const items = r.brightData.dataExtracted.length;
      const perItem = perTarget / items;
      console.log(`  ${cell(r.target, 28)} ${String(items).padStart(4)}    $${perItem.toFixed(4)}`);
    }
    console.log(`\n  Note: this is only the Claude orchestration cost. It excludes Bright Data's per-request / bandwidth charges, which dominate real cost at scale.`);
  } else if (successRows.length > 0) {
    // Bright Data succeeded but no Claude cost was recorded (direct/fallback mode)
    console.log(`\n  (Cost-per-item unavailable — Bright Data ran in direct mode, no Claude tokens billed.)`);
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

  // Ready — wait for the dashboard's ▶ Start button so the recording can begin on cue.
  // AUTO_START=1 skips the wait (for quick/non-interactive runs). 5-min fallback so it never hangs.
  emit({ type: 'run:ready' });
  if (process.env.AUTO_START === '1') {
    console.log('\n  AUTO_START — beginning immediately.\n');
  } else {
    console.log(`\n  ▶ Ready. Press Start in the dashboard (http://localhost:${PORT}) to begin — start your recording first.\n`);
    await Promise.race([waitForStartSignal(), new Promise(r => setTimeout(r, 900_000))]); // 15-min safety fallback
  }

  emit({ type: 'run:start', targets: TARGETS.map(t => t.name) });

  const rows: ComparisonRow[] = [];

  // Run the full pipeline for one target (baseline + firecrawl + Bright Data).
  const runTarget = async (target: TargetSite, i: number): Promise<ComparisonRow> => {
    console.log(`\n[#${i + 1}/${TARGETS.length}] ${target.name} (${target.category}) — start`);
    emit({ type: 'target:start', index: i, name: target.name, url: target.url, category: target.category });

    const baselineStart = new Date().toISOString();
    const [baseline, firecrawl] = await Promise.all([
      runBaseline(target, i),
      runFirecrawl(target, i),
    ]);

    let brightData: BrightDataResult;
    if (budget.isExhausted()) {
      brightData = emptyBd(target.url, `Budget cap $${budget.max.toFixed(2)} reached — skipped`);
      emitDone(i, brightData);
    } else if (runState.claudeExhausted) {
      brightData = await runBrightDataDirect(target, client, i);
      emitDone(i, brightData);
    } else {
      brightData = await runBrightDataAgent(target.url, target.task, tools, client, { targetIndex: i, budget, hasData: target.hasData, runState });
      if (!brightData.success && runState.claudeExhausted) {
        brightData = await runBrightDataDirect(target, client, i);
      }
      emitDone(i, brightData);
    }

    console.log(`[#${i + 1}] ${target.name} — raw ${baseline.dataExtracted ? '✓' : '✗'} · fc ${firecrawl.dataExtracted ? '✓' : '✗'} · BD ${brightData.success ? '✓' : '✗'} (${brightData.latencyMs}ms)`);
    return {
      target: target.name, category: target.category, url: target.url,
      baseline, firecrawl, brightData,
      timeDeltaMs: new Date(brightData.startedAt).getTime() - new Date(baselineStart).getTime(),
    };
  };

  // Run targets CONCURRENCY at a time (env-configurable). Real ceiling is the
  // Anthropic rate limit on the key, not the code — see config.ts.
  for (let i = 0; i < TARGETS.length; i += CONCURRENCY) {
    const batch = TARGETS.slice(i, i + CONCURRENCY).map((t, j) => runTarget(t, i + j));
    const done = await Promise.all(batch);
    done.forEach((row, j) => { rows.push(row); printRow(i + j, TARGETS[i + j], row.baseline, row.firecrawl, row.brightData); });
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
