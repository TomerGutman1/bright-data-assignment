import Anthropic from '@anthropic-ai/sdk';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ANTHROPIC_API_KEY } from './config.js';
import { callToolWithTimeout } from './mcp-client.js';
import { detectIncompleteRender, parseToolError, extractText } from './tools.js';
import type { BrightDataResult, ToolCallResult } from './tools.js';
import { emit } from './events.js';
import type { BudgetTracker } from './budget.js';
import { classifyApiError } from './errors.js';
import type { RunState } from './errors.js';

// Prompt caching: cache_control on tools and system prompt saves ~60% tokens on iterations 2+
const anthropic = new Anthropic({
  apiKey: ANTHROPIC_API_KEY,
  defaultHeaders: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
});

// System prompt guides tool routing — only the 4 tools in the allowlist are available.
// get_html is intentionally absent: it returns raw HTML (up to MB) which floods the context window.
const SYSTEM_PROMPT = `You are a production web scraping agent with access to Bright Data's browser infrastructure.

Tool selection:
- Try scrape_as_markdown first — it's faster and cheaper.
- If it returns a bot-challenge page (Cloudflare, "just a moment", body < 500 chars), escalate to: scraping_browser_navigate → scraping_browser_wait (3000ms) → scraping_browser_snapshot. The browser pool routes through 400M+ residential IPs and solves CAPTCHAs — but the resolution takes a few seconds.
- After navigating, ALWAYS call scraping_browser_wait with at least 3000ms before the first snapshot on JS-heavy sites (G2, review sites, search results). This lets Cloudflare/JS challenges complete.
- If a snapshot is still a skeleton (< 200 chars), wait again (scraping_browser_wait 5000ms) and snapshot once more. Up to 3 snapshot attempts are allowed.
- Never call scraping_browser_get_html — it returns raw HTML that can be millions of bytes.

Return ONLY a JSON object after completing the task — no prose, no explanation.`;

type CacheableTool = Anthropic.Messages.Tool & { cache_control?: { type: 'ephemeral' } };

// MCP Tool → Anthropic tool format, last tool marked for caching
function buildCachedTools(mcpTools: Tool[]): CacheableTool[] {
  const tools: CacheableTool[] = mcpTools.map(t => ({
    name: t.name,
    description: t.description ?? '',
    input_schema: t.inputSchema as Anthropic.Messages.Tool['input_schema'],
  }));
  if (tools.length > 0) {
    tools[tools.length - 1].cache_control = { type: 'ephemeral' };
  }
  return tools;
}

const CACHED_SYSTEM = [
  { type: 'text' as const, text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } },
];

// A1: Prune old tool-result messages to stubs so they aren't re-sent at full size.
// Only the most recent tool-result user message keeps its full content.
// Claude's reasoning (assistant turns) is preserved verbatim — quality is unaffected.
// A1: Sliding-window history pruning — two-pass:
//   Pass 1: stub tool_result content in old user turns (only latest kept full)
//   Pass 2: stub text reasoning in old assistant turns (keep last 2 intact)
// Tool_use blocks in assistant turns are always preserved — the API requires
// each tool_result's tool_use_id to match a tool_use in the preceding assistant turn.
function pruneHistory(messages: Anthropic.Messages.MessageParam[]): Anthropic.Messages.MessageParam[] {
  // Collect indices of user messages that contain tool_result blocks
  const toolResultIndices: number[] = [];
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'assistant') {
      assistantIndices.push(i);
    } else if (
      msg.role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.some(
        c =>
          typeof c === 'object' &&
          c !== null &&
          'type' in c &&
          (c as unknown as Record<string, unknown>).type === 'tool_result'
      )
    ) {
      toolResultIndices.push(i);
    }
  }

  const toolResultsToStub = new Set(
    toolResultIndices.length > 1 ? toolResultIndices.slice(0, -1) : []
  );
  // Keep the last 2 assistant turns intact; stub text in earlier ones
  const assistantToStub = new Set(
    assistantIndices.length > 2 ? assistantIndices.slice(0, -2) : []
  );

  if (toolResultsToStub.size === 0 && assistantToStub.size === 0) return messages;

  return messages.map((msg, i) => {
    // Stub old tool_result user messages
    if (toolResultsToStub.has(i) && Array.isArray(msg.content)) {
      return {
        ...msg,
        content: msg.content.map(block => {
          if (
            typeof block !== 'object' ||
            block === null ||
            !('type' in block) ||
            (block as unknown as Record<string, unknown>).type !== 'tool_result'
          ) {
            return block;
          }
          const b = block as Anthropic.Messages.ToolResultBlockParam;
          const origLen =
            typeof b.content === 'string'
              ? b.content.length
              : Array.isArray(b.content)
                ? b.content.reduce(
                    (s: number, c: unknown) =>
                      s +
                      (typeof c === 'object' && c !== null && 'text' in c
                        ? String((c as { text: unknown }).text).length
                        : 0),
                    0
                  )
                : 0;
          return {
            type: 'tool_result' as const,
            tool_use_id: b.tool_use_id,
            content: `[consumed — ${origLen} chars]`,
          };
        }),
      };
    }

    // Stub text reasoning AND tool_use inputs in old assistant turns.
    // ID + name are preserved so tool_result pairing still works.
    // Stubbing input: {} removes URL/args which can be hundreds of tokens each.
    if (assistantToStub.has(i) && Array.isArray(msg.content)) {
      return {
        ...msg,
        content: msg.content.map(block => {
          if (
            typeof block !== 'object' ||
            block === null ||
            !('type' in block)
          ) return block;
          const type = (block as unknown as Record<string, unknown>).type;
          if (type === 'text') {
            const origLen = String((block as { text: unknown }).text ?? '').length;
            return { type: 'text' as const, text: `[reasoning — ${origLen} chars]` };
          }
          if (type === 'tool_use') {
            const b = block as { type: string; id: string; name: string; input: unknown };
            return { type: 'tool_use' as const, id: b.id, name: b.name, input: {} };
          }
          return block;
        }),
      };
    }

    return msg;
  });
}

function parseFinalResult(
  content: Anthropic.Messages.ContentBlock[],
  url: string,
  startedAt: string,
  t0: number,
  toolsUsed: string[],
  renderRetried: boolean
): BrightDataResult {
  const textBlock = content.find((b): b is Anthropic.Messages.TextBlock => b.type === 'text');

  if (textBlock) {
    try {
      const jsonMatch = textBlock.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
        return {
          url,
          method: 'bright_data',
          success: Boolean(parsed.success),
          contentLength: typeof parsed.contentLength === 'number' ? parsed.contentLength : 0,
          dataExtracted: Array.isArray(parsed.dataExtracted)
            ? parsed.dataExtracted.map(String)
            : [],
          toolsUsed:
            toolsUsed.length > 0
              ? toolsUsed
              : Array.isArray(parsed.toolsUsed)
                ? parsed.toolsUsed.map(String)
                : [],
          latencyMs: Math.round(performance.now() - t0),
          startedAt,
          renderRetried,
          error: typeof parsed.error === 'string' ? parsed.error : null,
        };
      }
    } catch {
      // fall through to narrative check
    }

    const lower = textBlock.text.toLowerCase();
    const success =
      lower.includes('success') || lower.includes('extracted') || lower.includes('found');
    return {
      url,
      method: 'bright_data',
      success,
      contentLength: textBlock.text.length,
      dataExtracted: success ? ['[see agent output above]'] : [],
      toolsUsed,
      latencyMs: Math.round(performance.now() - t0),
      startedAt,
      renderRetried,
      error: success ? null : textBlock.text.slice(0, 200),
    };
  }

  return {
    url,
    method: 'bright_data',
    success: false,
    contentLength: 0,
    dataExtracted: [],
    toolsUsed,
    latencyMs: Math.round(performance.now() - t0),
    startedAt,
    renderRetried,
    error: 'No text response from agent',
  };
}

export async function runBrightDataAgent(
  targetUrl: string,
  task: string,
  mcpTools: Tool[],
  client: Client,
  opts: { targetIndex: number; budget: BudgetTracker; hasData: (text: string) => boolean; runState: RunState }
): Promise<BrightDataResult> {
  const { targetIndex, budget, hasData, runState } = opts;
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const toolsUsed: string[] = [];
  let renderRetries = 0;
  const MAX_RENDER_RETRIES = 3;
  // Per-target time budget: each method gets up to this long. A flaky/slow target
  // is reported as a timeout rather than allowed to hang the whole run for minutes.
  const MAX_TARGET_MS = 120_000;
  const deadline = t0 + MAX_TARGET_MS;

  const cachedTools = buildCachedTools(mcpTools);
  const messages: Anthropic.Messages.MessageParam[] = [
    {
      role: 'user',
      content: `${task}

After completing the task (or determining you cannot), return a JSON object ONLY:
{
  "success": boolean,
  "dataExtracted": string[],
  "toolsUsed": string[],
  "blockedDetected": boolean,
  "renderRetried": boolean,
  "contentLength": number,
  "error": string | null
}`,
    },
  ];

  let iterations = 0;
  while (iterations < 10) {
    if (budget.isExhausted()) {
      budget.abort();
      return {
        url: targetUrl,
        method: 'bright_data',
        success: false,
        contentLength: 0,
        dataExtracted: [],
        toolsUsed,
        latencyMs: Math.round(performance.now() - t0),
        startedAt,
        renderRetried: renderRetries > 0,
        error: `Budget cap $${budget.max.toFixed(2)} reached — run aborted.`,
      };
    }

    // Per-target deadline: stop flailing on a slow/flaky target, report it honestly.
    if (performance.now() >= deadline) {
      console.log(`  [deadline] ${targetUrl.slice(0, 50)} exceeded ${MAX_TARGET_MS / 1000}s — marking timeout.`);
      return {
        url: targetUrl,
        method: 'bright_data',
        success: false,
        contentLength: 0,
        dataExtracted: [],
        toolsUsed,
        latencyMs: Math.round(performance.now() - t0),
        startedAt,
        renderRetried: renderRetries > 0,
        error: `Exceeded ${MAX_TARGET_MS / 1000}s per-target time budget — Bright Data did not return data in time.`,
      };
    }

    iterations++;
    const prunedMessages = pruneHistory(messages);

    let hadText = false;
    const stream = anthropic.messages.stream({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      system: CACHED_SYSTEM,
      tools: cachedTools,
      messages: prunedMessages,
    });
    stream.on('text', text => {
      process.stdout.write(text);
      emit({ type: 'agent:text', index: targetIndex, text });
      hadText = true;
    });

    let response: Anthropic.Messages.Message;
    try {
      response = await stream.finalMessage();
    } catch (err) {
      if (hadText) process.stdout.write('\n');
      const classified = classifyApiError(err);

      // Fatal Claude errors (quota/auth) — flag run state so demo.ts stops trying
      // the agent on remaining targets and falls back to direct mode + computed insight.
      if (classified.fatal) {
        runState.claudeExhausted = true;
        runState.claudeReason = classified.message;
        console.log(`  [claude] ${classified.message} — switching to fallback mode for remaining work.`);
        return {
          url: targetUrl, method: 'bright_data', success: false, contentLength: 0,
          dataExtracted: [], toolsUsed, latencyMs: Math.round(performance.now() - t0),
          startedAt, renderRetried: renderRetries > 0,
          error: `Claude API: ${classified.message}`,
        };
      }
      // Transient rate limit — skip this target, but don't give up on the run
      if (classified.type === 'rate_limit') {
        console.log(`  [rate-limit] ${classified.message} Skipping target.`);
        return {
          url: targetUrl, method: 'bright_data', success: false, contentLength: 0,
          dataExtracted: [], toolsUsed, latencyMs: Math.round(performance.now() - t0),
          startedAt, renderRetried: renderRetries > 0,
          error: `Rate limit — ${classified.message}`,
        };
      }
      // Unknown/network — surface but don't crash the whole run
      console.log(`  [error] Claude call failed: ${classified.message}`);
      return {
        url: targetUrl, method: 'bright_data', success: false, contentLength: 0,
        dataExtracted: [], toolsUsed, latencyMs: Math.round(performance.now() - t0),
        startedAt, renderRetried: renderRetries > 0,
        error: `Claude API error: ${classified.message}`,
      };
    }
    if (hadText) process.stdout.write('\n');

    // B3: capture and report usage every iteration
    budget.record('claude-sonnet-4-6', response.usage, targetIndex);

    if (response.stop_reason === 'end_turn') {
      return parseFinalResult(response.content, targetUrl, startedAt, t0, toolsUsed, renderRetries > 0);
    }

    if (response.stop_reason !== 'tool_use') break;

    const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];

    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;

      const toolName = block.name;
      const toolArgs = block.input as Record<string, unknown>;
      const displayUrl = toolArgs.url ? String(toolArgs.url).slice(0, 60) : '';
      console.log(`  [tool] ${toolName}${displayUrl ? ` → ${displayUrl}` : ''}`);
      emit({ type: 'tool:call', index: targetIndex, toolName, displayUrl });
      toolsUsed.push(toolName);

      // Cap each tool call by the time left in the per-target budget (so a call
      // started near the deadline can't overrun it by the full default timeout).
      const remainingMs = Math.max(5_000, Math.min(90_000, deadline - performance.now()));
      const result: ToolCallResult = await callToolWithTimeout(client, toolName, toolArgs, remainingMs);
      let toolOutput: string;
      let toolStatus: 'ok' | 'timeout' | 'error' | 'blocked' = 'ok';
      let truncated = false;

      if (result.status === 'timeout') {
        console.log(`  [timeout] ${toolName} exceeded 120s — marking and continuing`);
        toolOutput = `Tool call timed out after 120s. The site may be slow or actively blocking.`;
        toolStatus = 'timeout';
      } else if (result.status === 'error') {
        const normalized = parseToolError(result.error);
        console.log(`  [error] ${toolName}: ${normalized.type}`);
        toolStatus = 'error';
        if (normalized.type === 'rate_limit') {
          console.log(`  [retry] Rate limited — waiting 30s before retry...`);
          await new Promise(r => setTimeout(r, 30_000));
          const retry = await callToolWithTimeout(client, toolName, toolArgs);
          toolOutput =
            retry.status === 'success'
              ? extractText(retry.content)
              : `Error after retry: ${retry.error}`;
          if (retry.status === 'success') toolStatus = 'ok';
        } else {
          toolOutput = `Error: ${result.error}`;
        }
      } else {
        const text = extractText(result.content);

        if (
          toolName === 'scraping_browser_snapshot' &&
          detectIncompleteRender(text, hasData) &&
          renderRetries < MAX_RENDER_RETRIES
        ) {
          renderRetries++;
          const waitMs = renderRetries === 1 ? 3000 : 5000;
          console.log(`  [retry] Incomplete render (attempt ${renderRetries}/${MAX_RENDER_RETRIES}) — waiting ${waitMs / 1000}s for JS...`);
          await new Promise(r => setTimeout(r, waitMs));
          const retry = await callToolWithTimeout(client, 'scraping_browser_snapshot', toolArgs);
          toolOutput = retry.status === 'success' ? extractText(retry.content) : text;
        } else {
          toolOutput = text;
        }

        // A4: token-aware cap (~6K tokens = 24K chars)
        const MAX_CHARS = 24_000;
        truncated = toolOutput.length > MAX_CHARS;
        if (truncated) {
          toolOutput =
            toolOutput.slice(0, MAX_CHARS) +
            `\n[truncated — ${toolOutput.length} total chars, first ${MAX_CHARS} shown]`;
        }
      }

      // Single unified emit for all tool result paths (ok / retry-success / timeout / error)
      if (toolStatus === 'ok') {
        console.log(`  [ok] ${toolName} → ${toolOutput.length} chars in ${result.durationMs}ms`);
      }
      emit({
        type: 'tool:result',
        index: targetIndex,
        toolName,
        chars: toolStatus === 'ok' ? toolOutput.length : 0,
        truncated,
        durationMs: result.durationMs,
        status: toolStatus,
      });

      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: toolOutput,
      });
    }

    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: toolResults });
  }

  return {
    url: targetUrl,
    method: 'bright_data',
    success: false,
    contentLength: 0,
    dataExtracted: [],
    toolsUsed,
    latencyMs: Math.round(performance.now() - t0),
    startedAt,
    renderRetried: renderRetries > 0,
    error: 'Max iterations reached without final JSON response',
  };
}
