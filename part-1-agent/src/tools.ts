import { z } from 'zod';

// ─────────────────────────────────────────────────
// Baseline (raw HTTP) result
// ─────────────────────────────────────────────────
export const BaselineResultSchema = z.object({
  url: z.string(),
  method: z.literal('raw_http'),
  status: z.number(),
  bodyLength: z.number(),
  isBlocked: z.boolean(),
  dataExtracted: z.boolean(),
  latencyMs: z.number(),
  startedAt: z.string(),
  error: z.string().nullable(),
});
export type BaselineResult = z.infer<typeof BaselineResultSchema>;

// ─────────────────────────────────────────────────
// Bright Data MCP result
// ─────────────────────────────────────────────────
export const BrightDataResultSchema = z.object({
  url: z.string(),
  method: z.literal('bright_data'),
  success: z.boolean(),
  contentLength: z.number(),
  dataExtracted: z.array(z.string()),
  toolsUsed: z.array(z.string()),
  latencyMs: z.number(),
  startedAt: z.string(),
  renderRetried: z.boolean(),
  error: z.string().nullable(),
});
export type BrightDataResult = z.infer<typeof BrightDataResultSchema>;

// ─────────────────────────────────────────────────
// Firecrawl result
// ─────────────────────────────────────────────────
export const FirecrawlResultSchema = z.object({
  url: z.string(),
  method: z.literal('firecrawl'),
  success: z.boolean(),
  contentLength: z.number(),
  dataExtracted: z.boolean(),
  latencyMs: z.number(),
  startedAt: z.string(),
  creditCost: z.number(),
  error: z.string().nullable(),
});
export type FirecrawlResult = z.infer<typeof FirecrawlResultSchema>;

// ─────────────────────────────────────────────────
// One row per target site
// ─────────────────────────────────────────────────
export const ComparisonRowSchema = z.object({
  target: z.string(),
  url: z.string(),
  baseline: BaselineResultSchema,
  firecrawl: FirecrawlResultSchema,
  brightData: BrightDataResultSchema,
  timeDeltaMs: z.number(),
});
export type ComparisonRow = z.infer<typeof ComparisonRowSchema>;

// ─────────────────────────────────────────────────
// MCP tool call result — never throws
// ─────────────────────────────────────────────────
export interface ToolCallResult {
  status: 'success' | 'timeout' | 'error';
  tool: string;
  durationMs: number;
  content?: unknown;
  error?: string;
}

// ─────────────────────────────────────────────────
// Normalized error types
// ─────────────────────────────────────────────────
export interface NormalizedError {
  type: 'rate_limit' | 'timeout' | 'block_detected' | 'unknown';
  retryAfterMs: number;
  message: string;
}

export function parseToolError(result: unknown): NormalizedError {
  const msg = String(result).toLowerCase();
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('quota')) {
    return { type: 'rate_limit', retryAfterMs: 30_000, message: String(result) };
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return { type: 'timeout', retryAfterMs: 0, message: String(result) };
  }
  if (msg.includes('challenge') || msg.includes('cloudflare')) {
    return { type: 'block_detected', retryAfterMs: 0, message: String(result) };
  }
  return { type: 'unknown', retryAfterMs: 0, message: String(result) };
}

// ─────────────────────────────────────────────────
// Incomplete JS render detection
// Checks ARIA snapshot structural minimum per target site.
// Returns true when content appears to be pre-render skeleton.
// ─────────────────────────────────────────────────
export function detectIncompleteRender(ariaSnapshot: string, targetUrl: string): boolean {
  if (ariaSnapshot.length < 200) return true;

  const lower = ariaSnapshot.toLowerCase();

  if (targetUrl.includes('amazon.com')) {
    // Amazon product page — real render has price, title, and Add to Cart
    const hasContent = lower.includes('add to cart') || lower.includes('asin') || lower.includes('price');
    return !hasContent;
  }

  if (targetUrl.includes('linkedin.com')) {
    const hasInteractive = ['button', 'link', 'heading'].some(el => lower.includes(el));
    return !hasInteractive;
  }

  if (targetUrl.includes('booking.com')) {
    const hasPrice = lower.includes('€') || lower.includes('usd') || lower.includes('$');
    const hasNav = lower.includes('search') || lower.includes('filter') || lower.includes('hotel');
    return !(hasPrice || hasNav);
  }

  if (targetUrl.includes('g2.com')) {
    const hasContent =
      lower.includes('star') ||
      lower.includes('rating') ||
      lower.includes('review') ||
      lower.includes('out of');
    return !hasContent;
  }

  return ariaSnapshot.length < 500;
}

// ─────────────────────────────────────────────────
// Target site definition
// ─────────────────────────────────────────────────
export interface TargetSite {
  name: string;
  url: string;
  dataSignals: string[];
  expectedBlock: string;
  task: string;
}
