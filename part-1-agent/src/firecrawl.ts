import { FIRECRAWL_API_KEY } from './config.js';
import { emit } from './events.js';
import { detectBlock } from './baseline.js';
import type { FirecrawlResult, TargetSite } from './tools.js';

const FIRECRAWL_URL = 'https://api.firecrawl.dev/v1/scrape';

// Not-configured stub — shown when key is missing, preserves 2-way comparison
function notConfigured(url: string, startedAt: string): FirecrawlResult {
  return {
    url,
    method: 'firecrawl',
    success: false,
    contentLength: 0,
    dataExtracted: false,
    latencyMs: 0,
    startedAt,
    creditCost: 0,
    error: 'FIRECRAWL_API_KEY not set — add to .env to enable 3-way comparison',
  };
}

export async function runFirecrawl(target: TargetSite, targetIndex: number): Promise<FirecrawlResult> {
  const url = target.url;
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  if (!FIRECRAWL_API_KEY) {
    const result = notConfigured(url, startedAt);
    emit({ type: 'firecrawl:done', index: targetIndex, blocked: false, dataExtracted: false, latencyMs: 0, statusCode: 0, configured: false });
    return result;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);

  try {
    const res = await fetch(FIRECRAWL_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${FIRECRAWL_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url, formats: ['markdown'] }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    const latencyMs = Math.round(performance.now() - t0);

    if (!res.ok) {
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      emit({ type: 'firecrawl:done', index: targetIndex, blocked: res.status === 429 || res.status === 403, dataExtracted: false, latencyMs, statusCode: res.status, configured: true });
      return {
        url, method: 'firecrawl', success: false, contentLength: 0,
        dataExtracted: false, latencyMs, startedAt, creditCost: 0,
        error: `Firecrawl API error ${res.status}: ${errText.slice(0, 120)}`,
      };
    }

    const json = await res.json() as { success?: boolean; data?: { markdown?: string; metadata?: { statusCode?: number } } };
    const markdown = json.data?.markdown ?? '';
    const statusCode = json.data?.metadata?.statusCode ?? 200;
    const isBlocked = detectBlock(markdown, statusCode);
    const hasData = !isBlocked && target.hasData(markdown);

    emit({ type: 'firecrawl:done', index: targetIndex, blocked: isBlocked, dataExtracted: hasData, latencyMs, statusCode, configured: true });

    return {
      url,
      method: 'firecrawl',
      success: hasData,
      contentLength: markdown.length,
      dataExtracted: hasData,
      latencyMs,
      startedAt,
      creditCost: 1,
      error: isBlocked ? `Blocked by site (status ${statusCode})` : null,
    };
  } catch (err) {
    clearTimeout(timeout);
    const latencyMs = Math.round(performance.now() - t0);
    const isTimeout = String(err).includes('abort') || String(err).includes('timeout');
    emit({ type: 'firecrawl:done', index: targetIndex, blocked: false, dataExtracted: false, latencyMs, statusCode: 0, configured: true });
    return {
      url, method: 'firecrawl', success: false, contentLength: 0,
      dataExtracted: false, latencyMs, startedAt, creditCost: 0,
      error: isTimeout ? 'Firecrawl timed out after 60s' : `Firecrawl error: ${String(err).slice(0, 100)}`,
    };
  }
}
