# Bright Data Home Assignment — Tomer Gutman

## What's Inside

| Path | What |
|------|------|
| `/part-1-agent/` | TypeScript CLI agent: live stress test of raw HTTP vs Firecrawl vs Bright Data MCP on bot-protected sites — reports results straight, including where Bright Data loses or is slow |
| `/part-2-competitor-memo.md` | Firecrawl competitive analysis + 90-day response plan for leadership |

## Part 1 — Quick Start

```bash
cd part-1-agent
cp .env.example .env        # add your own Anthropic + Bright Data keys (Firecrawl optional)
npm install
npm run demo                # opens a live dashboard at localhost:3456
```

## Video Walkthrough

▶ **[3-minute Loom walkthrough](https://www.loom.com/share/42e1c9b9ef124ce28f31e4a8ad261369)**

## Why I Built What I Built

I built a **stress test**, not a demo reel. A demo that only shows the product winning teaches a buyer nothing they can trust. This runs raw HTTP, Firecrawl, and Bright Data against the same URLs in the same execution, with timestamps, and reports the results straight — including the cases where Bright Data is slower than the alternatives or fails outright, and where a cheaper tool is the better call. A skeptical reviewer can clone the repo and check the timestamps themselves. The honesty is the point: it makes the *real* tradeoffs legible (success rate vs latency vs cost), which is what an actual buyer needs to make a decision.

The competitive memo targets Firecrawl specifically because it competes in the exact decision moment that matters: when a developer opens a new AI agent project and decides which web access tool to put in their `requirements.txt`. That decision happens before any quality comparison. The 90-day bet addresses distribution, not quality — because quality isn't where the gap is.
