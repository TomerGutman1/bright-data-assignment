import Anthropic from '@anthropic-ai/sdk';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ANTHROPIC_API_KEY } from './config.js';
import { callToolWithTimeout } from './mcp-client.js';
import { detectIncompleteRender, parseToolError } from './tools.js';
import type { BrightDataResult, ToolCallResult } from './tools.js';

// Prompt caching: cache_control on tools and system prompt saves ~60% tokens on iterations 2+
const anthropic = new Anthropic({
  apiKey: ANTHROPIC_API_KEY,
  defaultHeaders: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
});

// System prompt guides tool routing — "designing tool schemas that survive real agents"
// is the exact skill the role requires. Claude shouldn't guess which tool to use.
const SYSTEM_PROMPT = `You are a production web scraping agent with access to Bright Data's browser infrastructure.

Tool selection:
- Try scrape_as_markdown first — it's faster and cheaper.
- If it returns a bot-challenge page (Cloudflare, "just a moment", body < 500 chars), escalate to scraping_browser_navigate + scraping_browser_snapshot. The browser pool routes through 400M+ residential IPs and solves CAPTCHAs automatically.
- After scraping_browser_navigate, always call scraping_browser_snapshot (ARIA tree) — more reliable than scraping_browser_get_html for structured extraction.
- If a snapshot looks like a pre-render skeleton (< 200 chars, no interactive elements), wait 2s and snapshot again before giving up.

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

// Cached system prompt block — same object every iteration → hits cache from iteration 2 onward
const CACHED_SYSTEM = [
  { type: 'text' as const, text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } },
];

function extractText(content: unknown): string {
  if (!Array.isArray(content)) return String(content ?? '');
  return content
    .filter(
      (c): c is { type: string; text: string } =>
        c != null && typeof c === 'object' && 'text' in c && typeof c.text === 'string'
    )
    .map(c => c.text)
    .join('\n');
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
      // JSON parse failed — infer success from narrative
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
  client: Client
): Promise<BrightDataResult> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const toolsUsed: string[] = [];
  let renderRetried = false;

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
    iterations++;

    // Stream text to terminal in real-time — no frozen screen during 60s+ tool calls
    let hadText = false;
    const stream = anthropic.messages.stream({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      system: CACHED_SYSTEM,
      tools: cachedTools,
      messages,
    });
    stream.on('text', text => {
      process.stdout.write(text);
      hadText = true;
    });

    const response = await stream.finalMessage();
    if (hadText) process.stdout.write('\n');

    if (response.stop_reason === 'end_turn') {
      return parseFinalResult(response.content, targetUrl, startedAt, t0, toolsUsed, renderRetried);
    }

    if (response.stop_reason !== 'tool_use') break;

    const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];

    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;

      const toolName = block.name;
      const toolArgs = block.input as Record<string, unknown>;
      const displayUrl = toolArgs.url ? ` → ${String(toolArgs.url).slice(0, 60)}` : '';
      console.log(`  [tool] ${toolName}${displayUrl}`);
      toolsUsed.push(toolName);

      const result: ToolCallResult = await callToolWithTimeout(client, toolName, toolArgs);
      let toolOutput: string;

      if (result.status === 'timeout') {
        console.log(`  [timeout] ${toolName} exceeded 120s — marking and continuing`);
        toolOutput = `Tool call timed out after 120s. The site may be slow or actively blocking this request.`;
      } else if (result.status === 'error') {
        const normalized = parseToolError(result.error);
        console.log(`  [error] ${toolName}: ${normalized.type}`);
        if (normalized.type === 'rate_limit') {
          console.log(`  [retry] Rate limited — waiting 30s before retry...`);
          await new Promise(r => setTimeout(r, 30_000));
          const retry = await callToolWithTimeout(client, toolName, toolArgs);
          toolOutput =
            retry.status === 'success'
              ? extractText(retry.content)
              : `Error after retry: ${retry.error}`;
        } else {
          toolOutput = `Error: ${result.error}`;
        }
      } else {
        const text = extractText(result.content);

        if (toolName === 'scraping_browser_get_html' || toolName === 'scrape_as_html') {
          const lower = text.toLowerCase();
          if (lower.includes('cloudflare') || lower.includes('just a moment')) {
            console.log(`  [blocked] Cloudflare challenge detected in HTML response`);
          }
        }

        if (
          toolName === 'scraping_browser_snapshot' &&
          detectIncompleteRender(text, targetUrl) &&
          !renderRetried
        ) {
          console.log(`  [retry] Incomplete render detected — waiting 2s for JS...`);
          renderRetried = true;
          await new Promise(r => setTimeout(r, 2000));
          const retry = await callToolWithTimeout(client, 'scraping_browser_snapshot', toolArgs);
          toolOutput = retry.status === 'success' ? extractText(retry.content) : text;
        } else {
          toolOutput = text;
        }

        console.log(`  [ok] ${toolName} → ${toolOutput.length} chars in ${result.durationMs}ms`);
      }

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
    renderRetried,
    error: 'Max iterations reached without final JSON response',
  };
}
