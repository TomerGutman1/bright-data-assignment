# Bright Data Stress Test

A CLI agent that **stress-tests** three web-scraping methods — raw HTTP, Firecrawl, and Bright Data MCP — against the same bot-protected URLs, in the same execution, and reports the results straight.

This is a benchmark, not a brochure. It is designed to be falsifiable: it reports failures, blocks, and latency as plainly as successes, and it names whichever method actually leads — even when that isn't Bright Data. The point is an honest picture of where each method works and where it breaks, not a favorable one.

![Live dashboard — final comparison matrix](docs/dashboard-comparison.png)

> The honest finding cuts both ways: on commodity sites a lighter tool like Firecrawl is faster and just as reliable — but **on the sites that block everything else, Bright Data is the only one that gets in** (highlighted above). A functional benchmark like this captures that tier; it does *not* capture Bright Data's deeper moat — concurrent scale, the most fortified targets, and compliance.

All methods run against the same URLs in the same run — timestamps prove it. Claude produces an impartial verdict from the results (and a deterministic computed verdict if the Claude key is exhausted).

## Live Output

Each target runs baseline first, then the MCP agent with live streaming. Claude's reasoning appears in real-time — no frozen terminal.

```
[target 3/3] G2 Software Reviews  (SaaS Reviews)
  [baseline + firecrawl] running in parallel...
  [baseline] BLOCKED in 62ms
  [firecrawl] BLOCKED in 6104ms
  [brightdata] agent (claude-sonnet-4-6)...
  [tool] scrape_as_markdown → https://www.g2.com/products/slack/reviews
  [ok] scrape_as_markdown → 24051 chars in 43916ms
  [brightdata] SUCCESS in 51881ms

┌─────────────────────────────────────────────────────────────────────────┐
│ #3 G2 Software Reviews  ·  SaaS Reviews                                 │
│ URL: https://www.g2.com/products/slack/reviews                          │
├────────────────────┬────────────────┬────────────────┬────────────────────┤
│                    │ Raw HTTP       │ Firecrawl      │ Bright Data MCP    │
├────────────────────┼────────────────┼────────────────┼────────────────────┤
│ HTTP Status        │ 403 (BLOCKED)  │ BLOCKED        │ 200 (real content) │
│ Data extracted     │ NO             │ NO             │ YES (5)            │
│ Latency            │ 0.1s           │ 6.1s           │ 51.9s              │
│ Cost/call          │ $0.000         │ ~$0.004        │ ~$0.005            │
│ Tools              │ fetch()        │ firecrawl API  │ scrape_as_markdown │
└────────────────────┴────────────────┴────────────────┴────────────────────┘
```

On G2, both raw HTTP and Firecrawl are blocked and only Bright Data gets through — but it pays 50s+ to do it. On easier targets (Amazon, Booking) Firecrawl matches Bright Data at a fraction of the latency. The table reports both realities.

After all targets, Claude Haiku streams an impartial verdict live (actual core-3 run):

```
══════════════════════════════════════════════════════════════════════════════
  BRIGHT DATA STRESS TEST — FINAL RESULTS
══════════════════════════════════════════════════════════════════════════════

  Method           Success Rate   Avg Latency   Cost/call
  ────────────────────────────────────────────────────────
  Raw HTTP         1/3 (33%)         0.6s          $0.000
  Firecrawl        2/3 (67%)         2.3s          ~$0.004
  Bright Data MCP  3/3 (100%)        61.6s         ~$0.005

  Stress-Test Verdict (claude-haiku-4-5, live):
  Based on these results, raw HTTP is fastest but fails on protected targets
  like G2, making it unreliable for production. Firecrawl is the pragmatic
  middle ground — sub-second latency and 2/3 success — but it too is blocked
  on the hardest target. Bright Data reached all 3, but at a 60s+ latency
  cost that makes it a batch-job tool, not a real-time one.
```

The verdict is non-deterministic and impartial — it names the actual leader by the numbers and calls out Bright Data's latency cost. It is not scripted to favor Bright Data.

## Setup

```bash
git clone https://github.com/TomerGutman1/bright-data-assignment
cd bright-data-assignment/part-1-agent
cp .env.example .env
# Add your own keys (all free tiers work):
#   ANTHROPIC_API_KEY     — console.anthropic.com/settings/keys
#   BRIGHTDATA_API_TOKEN  — brightdata.com → Account → API Token
#   FIRECRAWL_API_KEY     — firecrawl.dev (optional; enables the 3-way comparison)
npm install
npm run demo
```

No Docker. No build step. `npm run demo` is all you need after filling the `.env`.

A **live dashboard** opens automatically at `http://localhost:3456` — shows real-time tool calls, per-target token usage, and a running cost meter against the `MAX_USD` budget cap.

## Environment Variables

| Variable | Required | Where to get it |
|----------|----------|-----------------|
| `ANTHROPIC_API_KEY` | Yes | console.anthropic.com/settings/keys (your own) |
| `BRIGHTDATA_API_TOKEN` | Yes | brightdata.com → Account → API Token (free tier works) |
| `FIRECRAWL_API_KEY` | No | firecrawl.dev free tier (500 pages/mo) — enables the 3-way comparison |
| `TARGET_SET` | No | `full` = 10 targets across verticals (default). `core` = 3 fast targets |
| `CONCURRENCY` | No | Targets run at once (default `1`; raise only on a higher API tier) |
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
