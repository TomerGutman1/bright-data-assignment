// Centralized API error classification — used to decide graceful degradation.
// The goal: read any API error and decide whether to retry, skip, or fall back —
// never crash, always deliver the maximum value possible.

export type ApiErrorType = 'rate_limit' | 'quota_exhausted' | 'auth' | 'network' | 'unknown';

export interface ClassifiedError {
  type: ApiErrorType;
  // True if the whole API is unusable for the rest of the run (don't keep trying)
  fatal: boolean;
  message: string;
  retryAfterSec: number;
}

function getStatus(err: unknown): number {
  if (err != null && typeof err === 'object') {
    const e = err as { status?: number; statusCode?: number };
    return Number(e.status ?? e.statusCode) || 0;
  }
  return 0;
}

// Classify an Anthropic / fetch / generic error into an actionable category.
export function classifyApiError(err: unknown): ClassifiedError {
  const status = getStatus(err);
  const text = String(
    err != null && typeof err === 'object' && 'message' in err
      ? (err as { message: unknown }).message
      : err
  ).toLowerCase();

  // Monthly spend cap / quota fully consumed — fatal, won't recover this run
  if (
    status === 400 && (text.includes('usage limit') || text.includes('credit balance') || text.includes('quota'))
  ) {
    return { type: 'quota_exhausted', fatal: true, retryAfterSec: 0,
      message: 'API spending limit reached — no more calls possible on this key.' };
  }
  if (status === 402 || text.includes('insufficient') || text.includes('credit balance is too low')) {
    return { type: 'quota_exhausted', fatal: true, retryAfterSec: 0,
      message: 'API credit balance exhausted.' };
  }
  // Auth — fatal, the key is invalid/revoked. 401 always; 403 only if auth-related
  // (a bare 403 from a scraped site is a block, not an API-key failure).
  if (status === 401 || (status === 403 && text.includes('authentication'))) {
    return { type: 'auth', fatal: true, retryAfterSec: 0,
      message: 'API key invalid or revoked.' };
  }
  // Rate limit — transient, recoverable after a wait
  if (status === 429 || text.includes('rate limit')) {
    let retryAfterSec = 0;
    if (err != null && typeof err === 'object' && 'headers' in err) {
      const h = (err as { headers?: { get?: (k: string) => string | null } }).headers;
      retryAfterSec = Number(h?.get?.('retry-after') ?? 0);
    }
    return { type: 'rate_limit', fatal: false, retryAfterSec,
      message: `Rate limited${retryAfterSec ? ` — resets in ~${Math.ceil(retryAfterSec / 60)} min` : ''}.` };
  }
  // Network / timeout
  if (text.includes('timeout') || text.includes('abort') || text.includes('econn') || text.includes('fetch failed')) {
    return { type: 'network', fatal: false, retryAfterSec: 0, message: 'Network error or timeout.' };
  }
  return { type: 'unknown', fatal: false, retryAfterSec: 0, message: String(text).slice(0, 120) };
}

// Shared run state so degradation decisions persist across targets.
export interface RunState {
  claudeExhausted: boolean;
  claudeReason: string | null;
}

export function newRunState(): RunState {
  return { claudeExhausted: false, claudeReason: null };
}
