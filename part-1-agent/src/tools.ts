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
  category: z.string(),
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

// Concatenate the text fields of an MCP tool-result content array.
export function extractText(content: unknown): string {
  if (!Array.isArray(content)) return String(content ?? '');
  return content
    .filter((c): c is { type: string; text: string } =>
      c != null && typeof c === 'object' && 'text' in c && typeof (c as { text: unknown }).text === 'string')
    .map(c => c.text)
    .join('\n');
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
// A snapshot is incomplete if it's a skeleton (< 200 chars) OR the target's
// own data-signal matcher finds nothing in it. Per-domain logic now lives in
// each TargetSite.hasData — no hardcoded switch here.
// ─────────────────────────────────────────────────
export function detectIncompleteRender(snapshot: string, hasData: (text: string) => boolean): boolean {
  if (snapshot.length < 200) return true;
  return !hasData(snapshot);
}

// ─────────────────────────────────────────────────
// Target site definition — self-describing.
// Adding a new domain is a single object: name, url, category, task, and a
// hasData() matcher that recognizes real extracted content for that site.
// ─────────────────────────────────────────────────
export interface TargetSite {
  name: string;
  url: string;
  category: string;
  expectedBlock: string;
  task: string;
  // Returns true when `text` (HTML body, markdown, or ARIA snapshot) contains
  // real, domain-specific data — not a block page or empty skeleton.
  hasData: (text: string) => boolean;
}
