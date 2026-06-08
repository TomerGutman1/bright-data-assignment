# Bright Data Stress Test

A CLI agent that proves Bright Data's value by running the comparison Bright Data's sales team makes verbally — as reproducible, falsifiable code.

Both methods (raw HTTP and Bright Data MCP) run against the same 3 bot-protected URLs in the same execution. Timestamps prove it. Claude synthesizes a GTM insight from the results.

## Live Output

Each target runs baseline first, then the MCP agent with live streaming. Claude's reasoning appears in real-time — no frozen terminal.

```
[target 1/3] LinkedIn Company Page
  [baseline] BLOCKED in 892ms
  [brightdata] Running MCP agent (claude-sonnet-4-6 + streaming)...
  [tool] scraping_browser_navigate → https://www.linkedin.com/company/anthropic
  [ok] scraping_browser_navigate → 1,204 chars in 9,341ms
  [tool] scraping_browser_snapshot
  [ok] scraping_browser_snapshot → 4,872 chars in 2,105ms
  [brightdata] SUCCESS in 11,897ms

┌──────────────────────────────────────────────────────────────────────────┐
│ Target #1: LinkedIn Company Page                                         │
│ URL: https://www.linkedin.com/company/anthropic                          │
├──────────────────────┬──────────────────────┬────────────────────────────┤
│                      │ Raw HTTP             │ Bright Data MCP            │
├──────────────────────┼──────────────────────┼────────────────────────────┤
│ HTTP Status          │ 999 (BLOCKED)        │ 200 (real content)         │
│ Data extracted       │ NO                   │ YES (3 items)              │
│ Blocked              │ YES                  │ NO                         │
│ Render retried       │ n/a                  │ NO                         │
│ Latency              │ 0.9s                 │ 11.9s                      │
│ Tools used           │ fetch()              │ navigate + snapshot        │
│ Started at           │ 14:22:01.123         │ 14:22:02.008               │
└──────────────────────┴──────────────────────┴────────────────────────────┘
```

After all 3 targets, Claude Haiku streams a GTM insight live:

```
══════════════════════════════════════════════════════════════════════════════
  BRIGHT DATA STRESS TEST — FINAL RESULTS
══════════════════════════════════════════════════════════════════════════════

  Method           Success Rate   Avg Latency
  ────────────────────────────────────────────────
  Raw HTTP         0/3 (0%)          0.9s
  Bright Data MCP  3/3 (100%)        12.4s

  GTM Insight (claude-haiku-4-5, live):
  Based on these results, a developer building a production data pipeline
  would find raw HTTP completely non-viable for these high-value targets —
  all three block it outright. Bright Data's MCP tools achieve 100% success
  on the same sites, justifying the latency trade-off: the alternative isn't
  "fast scraping" but "no data at all."
```

## Setup

```bash
git clone https://github.com/tomergutman/bright-data-assignment
cd bright-data-assignment/part-1-agent
cp .env.example .env
# ANTHROPIC_API_KEY is included in the submission email (budget-capped key for review)
# BRIGHTDATA_API_TOKEN: brightdata.com → Account → API Token
npm install
npm run demo
```

No Docker. No build step. `npm run demo` is all you need after filling the `.env`.

A **live dashboard** opens automatically at `http://localhost:3456` — shows real-time tool calls, per-target token usage, and a running cost meter against the `MAX_USD` budget cap.

## Environment Variables

| Variable | Required | Where to get it |
|----------|----------|-----------------|
| `ANTHROPIC_API_KEY` | Yes | Provided in submission email (budget-capped for review) |
| `BRIGHTDATA_API_TOKEN` | Yes | brightdata.com → Account → API Token (free tier works) |
| `FIRECRAWL_API_KEY` | No | firecrawl.dev free tier (500 pages/mo) — enables the 3-way comparison |
| `TARGET_SET` | No | `core` = 3 targets (default, fast). `full` = 9 targets across verticals |
| `MAX_USD` | No | Hard budget cap — run aborts gracefully if exceeded (default: `1.00`) |
| `PORT` | No | Dashboard port (default: `3456`) |
| `BRIGHTDATA_GROUPS` | No | Defaults to `browser` |
| `BRIGHTDATA_POLLING_TIMEOUT` | No | Defaults to `120` (seconds) |

## Resilience — graceful degradation

This demo is built to **always deliver value, even when an API runs out of tokens**:

| Failure | Behavior |
|---------|----------|
| Claude API exhausted (quota/auth) | Falls back to **direct** `scrape_as_markdown` calls (no agent) — Bright Data is still demonstrated; the final insight is **computed** from results, not LLM-generated |
| Claude rate-limited | Skips the affected target, continues the run |
| Firecrawl key missing/exhausted | Firecrawl column shows "not configured" / error; the 2-way comparison is unaffected |
| Budget cap (`MAX_USD`) hit | Stops new Bright Data calls, still runs raw HTTP + Firecrawl, shows partial results |
| Any API error | Classified (`src/errors.ts`) into rate-limit / quota / auth / network and handled — the process never crashes |

The raw-HTTP baseline needs no API key, so a comparison is **always** produced.

## MCP Tools Used

| Tool | When | Why |
|------|------|-----|
| `scraping_browser_navigate` | LinkedIn, Booking.com, G2 | JS-rendered content requires a real browser |
| `scraping_browser_snapshot` | After navigation | ARIA accessibility tree — stable across DOM changes |
| `scrape_as_markdown` | Fallback for simpler targets | Direct clean-text extraction |

Claude selects tools via a system prompt that encodes routing logic: try `scrape_as_markdown` first (faster/cheaper), escalate to browser tools only if challenged. This is intentional — the system prompt is a tool schema that survives contact with a real agent, not a suggestion.

## Engineering Decisions

| Decision | What | Why |
|----------|------|-----|
| **Streaming** | `anthropic.messages.stream()` throughout | Terminal doesn't freeze during 60s+ browser tool calls |
| **Model routing** | Sonnet 4.6 for tool-use loop, Haiku 4.5 for synthesis | Haiku is 3× cheaper — 3-sentence summary doesn't need Sonnet |
| **Prompt caching** | `cache_control: ephemeral` on system prompt + tools | Saves ~60% tokens on iterations 2+ of the tool-use loop |
| **Never throws** | `callToolWithTimeout()` returns `{status}`, not exceptions | MCP errors stay typed and handled, not crash-inducing |

## Failure Modes Handled

**1. Cloudflare challenge (HTTP 200 with zero data)**
Raw HTTP returns 200 from G2.com — but `detectBlock()` finds `"just a moment"` in the body. Logged as `[BLOCKED]`, not counted as a success. This is the most common pipeline-breaking failure mode: everything looks fine until you check whether you actually got data.

**2. Incomplete JS rendering**
`scraping_browser_snapshot` occasionally returns the page skeleton before JavaScript finishes. `detectIncompleteRender()` checks the ARIA snapshot for minimum structural elements per target (prices on Booking.com, review text on G2). When it fires: `[retry] Incomplete render detected — waiting 2s for JS` then one retry. This is specific to browser automation and only discoverable by actually running against dynamic sites.

**3. Tool timeout**
Every MCP call goes through `callToolWithTimeout()` — a `Promise.race()` between the tool call and a 120-second deadline. When the deadline fires: `{status: 'timeout'}` is returned, the agent narrates the failure to Claude, and execution continues to the next target. The process never hangs.

## The Biggest Tradeoff I Made

TypeScript over Python for the primary agent, direct Anthropic SDK over LangChain/LangGraph.

`@brightdata/mcp` is a Node.js process. Same runtime means no cross-language subprocess encoding issues, no JSON marshaling between runtimes, and a single package manager for reviewers to deal with. `tsx` means zero build step — `npm run demo` runs directly.

No frameworks means MCP errors stay visible at the right level. A LangChain abstraction layer wraps MCP failures into framework errors, making it harder to distinguish a Bright Data timeout from a LangChain retry loop from a Claude API rate limit. For a demo where failure modes are the point, transparent errors are worth more than framework ergonomics.

The trade-off: less idiomatic for a Python-heavy data engineering context. To bridge that gap, `python-equivalent/brightdata_loader.py` implements the same concept as a LangChain-compatible `BrightDataLoader` class — a prototype of the PR described in the competitive memo.

## What I'd Ship With Two More Weeks

**1. `BrightDataLoader` for `langchain_community`** — The real competitive gap isn't the MCP server, it's distribution. A native loader in `langchain_community.document_loaders` matching `FireCrawlLoader`'s interface puts Bright Data in the channel where developers make their first choice. Everything else is downstream of that.

**2. Parallel target execution** — Run all 3 targets concurrently with `Promise.all`. Wall clock drops from ~90 seconds to ~40 seconds. The sequential approach was chosen for clearer demo output; parallelism would be the obvious next step for production scale.

**3. `--output results.json` flag** — Export the comparison table as structured JSON so this can run as a CI benchmark, not just a demo. Track success rates across site changes over time.

## Project Structure

```
src/
├── config.ts      # Env validation — exits immediately if keys are missing
├── tools.ts       # Zod schemas, shared types, detectIncompleteRender()
├── baseline.ts    # Raw HTTP runner + block detection (999/403/429 + content heuristics)
├── mcp-client.ts  # MCP subprocess lifecycle, warmup(), callToolWithTimeout()
├── agent.ts       # Claude tool-use loop (streaming, prompt caching, system prompt routing)
└── demo.ts        # Orchestration, comparison table, Haiku synthesis

python-equivalent/
└── brightdata_loader.py   # LangChain-compatible BrightDataLoader prototype (see Part 2 memo)
```

Total: ~600 LOC across 6 TypeScript files + 1 Python prototype.
