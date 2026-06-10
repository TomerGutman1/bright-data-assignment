import { TARGET_SET, TARGET_LIMIT } from './config.js';
import type { TargetSite } from './tools.js';

// ─── Data-signal helpers ──────────────────────────────────────────────────────
// hasData matchers run against HTML body, markdown, OR ARIA snapshot — so they
// must recognize real content in any of those forms. detectBlock() already filters
// challenge pages upstream, so these only need to confirm domain-relevant data.
const hasPrice = (t: string) => /[€$£]\s?\d/.test(t);
const has = (t: string, ...words: string[]) => {
  const l = t.toLowerCase();
  return words.some(w => l.includes(w));
};

// ─── CORE: 3 proven, fast targets — the default, used for the Loom recording ───
export const TARGETS_CORE: TargetSite[] = [
  {
    name: 'Amazon Product Page', category: 'E-commerce',
    url: 'https://www.amazon.com/dp/B0CHWRXH8B',
    expectedBlock: 'captcha',
    task: 'Navigate to https://www.amazon.com/dp/B0CHWRXH8B and extract: product name, current price, star rating, total review count, and availability. If scrape_as_markdown returns price and rating, return immediately — max 2 tool calls.',
    hasData: t => hasPrice(t) && has(t, 'rating', 'review', 'stars', 'in stock'),
  },
  {
    name: 'Booking.com Hotel Search', category: 'Travel',
    url: 'https://www.booking.com/searchresults.html?ss=Paris&checkin=2026-08-01&checkout=2026-08-03',
    expectedBlock: 'bot_fingerprint',
    task: 'Call scrape_as_markdown ONCE on https://www.booking.com/searchresults.html?ss=Paris&checkin=2026-08-01&checkout=2026-08-03 and extract hotel names with prices and review scores from whatever it returns. The result contains hotel listings even if the layout looks unusual — parse prices ($/€ amounts) and nearby hotel names directly. Do NOT rewrite or change the URL, and do NOT call more than 2 tools. Return success as soon as you find 2+ hotels with prices.',
    hasData: t => hasPrice(t) && has(t, 'hotel', 'guest', 'review', 'night'),
  },
  {
    name: 'G2 Software Reviews', category: 'SaaS Reviews',
    url: 'https://www.g2.com/products/slack/reviews',
    expectedBlock: 'cloudflare_js',
    task: 'Navigate to https://www.g2.com/products/slack/reviews and extract the overall product rating and total review count. If scrape_as_markdown returns rating + count, return immediately — max 2 tool calls.',
    hasData: t => has(t, 'out of 5') || (has(t, 'star') && has(t, 'review')),
  },
];

// ─── EXTRA: 6 more across verticals — for the statistical-significance run ─────
// NOTE: hasData matchers for these are reasoned, not yet live-validated. Run with
// TARGET_SET=full to verify and tune against real responses before trusting them.
export const TARGETS_EXTRA: TargetSite[] = [
  {
    name: 'Instagram Profile', category: 'Social',
    url: 'https://www.instagram.com/nike/',
    expectedBlock: 'login_wall',
    task: 'Navigate to https://www.instagram.com/nike/ and extract: follower count, number of posts, and the bio/description. Return after 1-2 tool calls with whatever public data is visible.',
    hasData: t => has(t, 'followers') && has(t, 'posts', 'following'),
  },
  {
    name: 'Zillow Home Listings', category: 'Real Estate',
    url: 'https://www.zillow.com/austin-tx/',
    expectedBlock: 'perimeterx',
    task: 'Navigate to https://www.zillow.com/austin-tx/ and extract at least 2 property listings with prices and details (beds/baths/sqft). Return after you have 2 listings.',
    hasData: t => hasPrice(t) && has(t, 'bed', 'sqft', 'bath'),
  },
  {
    name: 'Yelp Business Reviews', category: 'Local Reviews',
    url: 'https://www.yelp.com/biz/blue-bottle-coffee-san-francisco',
    expectedBlock: 'cloudflare',
    task: 'Navigate to the Yelp business page and extract: business name, overall rating, and review count. Return after 1-2 tool calls.',
    hasData: t => has(t, 'review') && (has(t, 'out of 5') || has(t, 'star') || has(t, 'rating')),
  },
  {
    name: 'Yahoo Finance Quote', category: 'Financial',
    url: 'https://finance.yahoo.com/quote/AAPL',
    expectedBlock: 'consent_js',
    task: 'Navigate to https://finance.yahoo.com/quote/AAPL and extract: current stock price, market cap, and previous close. Return after 1-2 tool calls.',
    hasData: t => hasPrice(t) && has(t, 'market cap', 'previous close', 'volume', 'p/e'),
  },
  {
    name: 'Glassdoor Company', category: 'Jobs',
    url: 'https://www.glassdoor.com/Overview/Working-at-Google-EI_IE9079.11,17.htm',
    expectedBlock: 'aggressive_bot',
    task: 'Navigate to the Glassdoor company overview and extract: company rating, review count, and any visible salary or culture data. Return after 1-2 tool calls with whatever is accessible.',
    hasData: t => has(t, 'rating', 'reviews', 'salaries') && has(t, 'star', 'employees', 'ceo', 'recommend'),
  },
  {
    name: 'Crunchbase Company', category: 'Company Intel',
    url: 'https://www.crunchbase.com/organization/openai',
    expectedBlock: 'hard_wall',
    task: 'Navigate to https://www.crunchbase.com/organization/openai and extract: company description, funding total, founding year, and headquarters. Return after 1-2 tool calls.',
    hasData: t => has(t, 'funding', 'founded', 'headquarters', 'investors'),
  },
  {
    name: 'Indeed Job Search', category: 'Job Listings',
    url: 'https://www.indeed.com/jobs?q=software+engineer&l=Remote',
    expectedBlock: 'cloudflare',
    task: 'Navigate to https://www.indeed.com/jobs?q=software+engineer&l=Remote and extract at least 2 job listings with title, company, and (if shown) salary. Return after 1-2 tool calls.',
    hasData: t => has(t, 'apply', 'hiring') && has(t, 'job', 'engineer', 'full-time', 'salary'),
  },
];

// Selected set: 'core' = 3 fast targets, anything else (default) = the full 10
// across verticals. 10 targets ≈ $0.50 in Claude cost; the MAX_USD cap ($1)
// aborts gracefully before overspend.
const SELECTED: TargetSite[] =
  TARGET_SET === 'core' ? TARGETS_CORE : [...TARGETS_CORE, ...TARGETS_EXTRA];

// TARGET_LIMIT (e.g. 8) caps the count for a shorter run; 0 = all.
export const TARGETS: TargetSite[] =
  TARGET_LIMIT > 0 ? SELECTED.slice(0, TARGET_LIMIT) : SELECTED;
