import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { callToolWithTimeout } from './mcp-client.js';
import { emit } from './events.js';
import type { BrightDataResult, TargetSite, ToolCallResult } from './tools.js';

// Extract concatenated text from an MCP tool result's content array.
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return String(content ?? '');
  return content
    .filter((c): c is { type: string; text: string } =>
      c != null && typeof c === 'object' && 'text' in c && typeof (c as { text: unknown }).text === 'string')
    .map(c => c.text)
    .join('\n');
}

// DIRECT MODE — runs Bright Data's scrape_as_markdown with NO Claude in the loop.
// Used as a fallback when the Claude API is exhausted: the intelligent agent can't
// run, but Bright Data's tools still work, so the comparison stays meaningful.
// Emits the same events as the agent so the dashboard renders identically.
export async function runBrightDataDirect(
  target: TargetSite,
  client: Client,
  targetIndex: number
): Promise<BrightDataResult> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const url = target.url;

  emit({ type: 'agent:text', index: targetIndex, text: '[Claude API unavailable — calling Bright Data scrape_as_markdown directly, no agent]' });
  console.log(`  [direct] scrape_as_markdown (no Claude) → ${url.slice(0, 60)}`);
  emit({ type: 'tool:call', index: targetIndex, toolName: 'scrape_as_markdown', displayUrl: url.slice(0, 60) });

  const result: ToolCallResult = await callToolWithTimeout(client, 'scrape_as_markdown', { url });

  if (result.status !== 'success') {
    emit({ type: 'tool:result', index: targetIndex, toolName: 'scrape_as_markdown', chars: 0, truncated: false, durationMs: result.durationMs, status: result.status === 'timeout' ? 'timeout' : 'error' });
    return {
      url, method: 'bright_data', success: false, contentLength: 0,
      dataExtracted: [], toolsUsed: ['scrape_as_markdown (direct)'],
      latencyMs: Math.round(performance.now() - t0), startedAt, renderRetried: false,
      error: `Direct mode ${result.status}: ${result.error ?? 'no content'}`,
    };
  }

  const text = extractText(result.content);
  const success = target.hasData(text);
  emit({ type: 'tool:result', index: targetIndex, toolName: 'scrape_as_markdown', chars: text.length, truncated: false, durationMs: result.durationMs, status: 'ok' });

  return {
    url,
    method: 'bright_data',
    success,
    contentLength: text.length,
    // Direct mode can't structure data the way Claude does — report a single signal item
    dataExtracted: success ? [`Page retrieved (${text.length} chars) — data signal present`] : [],
    toolsUsed: ['scrape_as_markdown (direct)'],
    latencyMs: Math.round(performance.now() - t0),
    startedAt,
    renderRetried: false,
    error: success ? null : 'Direct scrape returned no recognizable data signal',
  };
}
