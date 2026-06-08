import type { BaselineResult } from './tools.js';
import { emit } from './events.js';

const BLOCK_PATTERNS = [
  'just a moment',
  'cloudflare',
  'access denied',
  'please verify you are a human',
  'unusual traffic from your computer',
  'robot or human',
  'checking your browser',
  'enable javascript and cookies to continue',
];

const REALISTIC_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  Connection: 'keep-alive',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
};

// HTTP 200 does not mean success — challenge pages return 200 with zero extractable data.
// This function catches the difference between a real response and a bot-detection wall.
export function detectBlock(body: string, status: number): boolean {
  if (status === 403 || status === 429 || status === 999) return true;
  const lower = body.toLowerCase();
  return BLOCK_PATTERNS.some(p => lower.includes(p));
}

export function extractDataSignal(url: string, body: string): boolean {
  const lower = body.toLowerCase();

  if (url.includes('amazon.com')) {
    // Amazon blocks scrapers with 503/CAPTCHA — real data has a price and title
    return (
      (lower.includes('$') || lower.includes('price')) &&
      lower.includes('add to cart')
    );
  }
  if (url.includes('linkedin.com')) {
    return (
      lower.includes('employees') ||
      lower.includes('followers') ||
      (lower.includes('company') && lower.includes('overview'))
    );
  }
  if (url.includes('booking.com')) {
    return /[€$£][\d,]+/.test(body) && lower.includes('hotel');
  }
  if (url.includes('g2.com')) {
    return lower.includes('out of 5') || (lower.includes('star') && lower.includes('review'));
  }
  return body.length > 10_000 && !detectBlock(body, 200);
}

export async function runBaseline(url: string, targetIndex = 0): Promise<BaselineResult> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  try {
    const res = await fetch(url, {
      headers: REALISTIC_HEADERS,
      signal: AbortSignal.timeout(15_000),
      redirect: 'follow',
    });
    const body = await res.text();
    const latencyMs = Math.round(performance.now() - t0);
    const isBlocked = detectBlock(body, res.status);
    const dataExtracted = !isBlocked && extractDataSignal(url, body);

    const result: BaselineResult = {
      url,
      method: 'raw_http',
      status: res.status,
      bodyLength: body.length,
      isBlocked,
      dataExtracted,
      latencyMs,
      startedAt,
      error: null,
    };
    emit({ type: 'baseline:done', index: targetIndex, blocked: isBlocked, dataExtracted, latencyMs, status: res.status });
    return result;
  } catch (err) {
    const result: BaselineResult = {
      url,
      method: 'raw_http',
      status: 0,
      bodyLength: 0,
      isBlocked: false,
      dataExtracted: false,
      latencyMs: Math.round(performance.now() - t0),
      startedAt,
      error: String(err),
    };
    emit({ type: 'baseline:done', index: targetIndex, blocked: false, dataExtracted: false, latencyMs: result.latencyMs, status: 0 });
    return result;
  }
}
