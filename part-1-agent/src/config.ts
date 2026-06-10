import 'dotenv/config';

function requireEnv(name: string, helpUrl: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`\n[error] Missing required environment variable: ${name}`);
    console.error(`  Get yours at: ${helpUrl}`);
    console.error(`  Copy .env.example to .env and fill in your keys.\n`);
    process.exit(1);
  }
  return value;
}

export const ANTHROPIC_API_KEY = requireEnv(
  'ANTHROPIC_API_KEY',
  'https://console.anthropic.com/settings/keys'
);

export const BRIGHTDATA_API_TOKEN = requireEnv(
  'BRIGHTDATA_API_TOKEN',
  'https://brightdata.com → Account → API Token (free tier: 5,000 req/month)'
);

export const POLLING_TIMEOUT = parseInt(process.env.BRIGHTDATA_POLLING_TIMEOUT ?? '120', 10);
export const GROUPS = process.env.BRIGHTDATA_GROUPS ?? 'browser';
export const MCP_LOG_LEVEL = 'error' as const;
export const MAX_USD = parseFloat(process.env.MAX_USD ?? '1.00');
export const PORT = parseInt(process.env.PORT ?? '3456', 10);
export const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY ?? '';
// Default = full 10-target set across verticals (statistical). 'core' = 3 fast
// targets for a quick/cheap run. Budget is capped by MAX_USD either way.
export const TARGET_SET = (process.env.TARGET_SET ?? 'full').toLowerCase();
// How many targets run at once. The real ceiling is the Anthropic rate limit on
// your key (tier 1 ≈ 30k input tokens/min → ~2-3 safe; tier 2 ≈ 450k → 8-10 fine).
// Above the safe ceiling, concurrent agents collide on the limit and targets
// fail with 429s (false failures, not real blocks).
// Default 1 (sequential): on a tier-1 key, 2 concurrent agents starve each other on
// the 30k-token/min limit and false-fail targets at the time budget. Override with env.
export const CONCURRENCY = Math.max(1, parseInt(process.env.CONCURRENCY ?? '1', 10));
// Optional cap on number of targets (0 = all). e.g. TARGET_LIMIT=8 for a shorter run.
export const TARGET_LIMIT = Math.max(0, parseInt(process.env.TARGET_LIMIT ?? '0', 10));
