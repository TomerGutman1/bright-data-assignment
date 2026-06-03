# Bright Data Home Assignment — Tomer Gutman

## What's Inside

| Path | What |
|------|------|
| `/part-1-agent/` | TypeScript CLI agent: live benchmark comparing raw HTTP vs Bright Data MCP tools on 3 bot-protected sites |
| `/part-2-competitor-memo.md` | Firecrawl competitive analysis + 90-day response plan for leadership |

## Part 1 — Quick Start

```bash
cd part-1-agent
cp .env.example .env        # Fill in ANTHROPIC_API_KEY and BRIGHTDATA_API_TOKEN
npm install
npm run demo
```

## Video Walkthrough

[Loom link — to be added after recording]

## Why I Built What I Built

The stress test exists because the most effective GTM artifact is one that makes the product's value undeniable rather than simply demonstrating that it works. Every other demo shows Bright Data *can* scrape a site. This one shows *why you need it* — by running the baseline comparison in the same execution, with timestamps, so the result is falsifiable rather than anecdotal. A reviewer who is skeptical can clone the repo and check the timestamps themselves.

The competitive memo targets Firecrawl specifically because it's the only competitor that competes in the exact decision moment that matters: when a developer opens a new AI agent project and decides which web access tool to put in their `requirements.txt`. That decision happens before the quality comparison. The 90-day bet addresses distribution, not quality — because quality isn't the problem.
