import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { BRIGHTDATA_API_TOKEN, GROUPS, POLLING_TIMEOUT, MCP_LOG_LEVEL } from './config.js';
import type { ToolCallResult } from './tools.js';

// What Bright Data does when scraping_browser_navigate bypasses a Cloudflare challenge:
// 1. Routes through residential IPs from a 400M+ pool — Cloudflare IP reputation scores drop.
// 2. Real Chromium with a realistic browser fingerprint (Canvas, WebGL, navigator properties).
// 3. CAPTCHA solving pipeline completes before the MCP tool returns.
// This infrastructure takes years to build. The MCP tool is the interface to it.

// Pinned: @modelcontextprotocol/sdk v1.9→v1.12 broke StdioClientTransport constructor.
// Do not change to a caret version without testing.

// Minimal allowlist — only tools the system prompt actually routes to.
// get_html removed: was the $1.8MB culprit. screenshot/scroll/click_ref unused in practice.
// Fewer schemas = smaller per-iteration tool payload.
const RELEVANT_TOOLS = new Set([
  'scrape_as_markdown',
  'scraping_browser_navigate',
  'scraping_browser_snapshot',
  'scraping_browser_wait', // needed for Cloudflare JS challenge resolution on G2/aggressive sites
]);

let clientInstance: Client | null = null;
let transportInstance: StdioClientTransport | null = null;

export async function startMcpServer(): Promise<Client> {
  console.log('[mcp] Starting Bright Data MCP server...');

  transportInstance = new StdioClientTransport({
    command: 'npx',
    args: ['-y', '@brightdata/mcp'],
    env: {
      ...process.env,
      API_TOKEN: BRIGHTDATA_API_TOKEN,
      GROUPS,
      POLLING_TIMEOUT: String(POLLING_TIMEOUT),
      BASE_TIMEOUT: '180',
      MCP_SDK_LOG_LEVEL: MCP_LOG_LEVEL,
    },
  });

  clientInstance = new Client(
    { name: 'brightdata-stress-test', version: '1.0.0' },
    { capabilities: {} }
  );

  const connectPromise = clientInstance.connect(transportInstance);
  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error('MCP server failed to start in 30s — check your network connection')),
      30_000
    )
  );

  await Promise.race([connectPromise, timeoutPromise]);
  console.log('[mcp] Connected successfully.');
  return clientInstance;
}

// Absorbs the 15-45s browser zone cold start before timed demo tasks begin.
export async function warmup(client: Client): Promise<void> {
  const t0 = performance.now();
  console.log('[warmup] Browser zone initializing (first call takes 15-45s on cold start)...');
  try {
    await client.callTool({
      name: 'scraping_browser_navigate',
      arguments: { url: 'https://example.com' },
    });
    console.log(`[warmup] Ready in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  } catch {
    console.log('[warmup] Warmup call skipped — continuing anyway');
  }
}

export async function loadTools(client: Client): Promise<Tool[]> {
  const response = await client.listTools();
  const tools = response.tools ?? [];
  const filtered = tools.filter(t => RELEVANT_TOOLS.has(t.name));
  console.log(`[mcp] Loaded ${filtered.length} tools (filtered from ${tools.length} available)`);
  return filtered;
}

// Wraps every MCP call with a timeout. Never throws — returns a structured ToolCallResult.
// Timeout surfaces as {status: 'timeout'}, not a crash or unhandled rejection.
export async function callToolWithTimeout(
  client: Client,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = 120_000
): Promise<ToolCallResult> {
  const t0 = performance.now();
  try {
    const callPromise = client.callTool({ name: toolName, arguments: args });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Tool call exceeded ${timeoutMs}ms`)),
        timeoutMs
      )
    );
    const result = await Promise.race([callPromise, timeoutPromise]);
    return {
      status: 'success',
      tool: toolName,
      durationMs: Math.round(performance.now() - t0),
      content: result.content,
    };
  } catch (err) {
    const msg = String(err);
    const isTimeout = msg.includes('exceeded') || msg.includes('timeout');
    return {
      status: isTimeout ? 'timeout' : 'error',
      tool: toolName,
      durationMs: Math.round(performance.now() - t0),
      error: msg,
    };
  }
}

export async function shutdown(): Promise<void> {
  try {
    if (clientInstance) await clientInstance.close();
  } catch {
    // ignore cleanup errors on exit
  }
}
