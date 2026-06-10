import { EventEmitter } from 'events';

export type RunEvent =
  | { type: 'run:ready' }
  | { type: 'run:start'; targets: string[] }
  | { type: 'target:start'; index: number; name: string; url: string; category: string }
  | { type: 'baseline:done'; index: number; blocked: boolean; dataExtracted: boolean; latencyMs: number; status: number }
  | { type: 'firecrawl:done'; index: number; blocked: boolean; dataExtracted: boolean; latencyMs: number; statusCode: number; configured: boolean }
  | { type: 'agent:text'; index: number; text: string }
  | { type: 'tool:call'; index: number; toolName: string; displayUrl: string }
  | { type: 'tool:result'; index: number; toolName: string; chars: number; truncated: boolean; durationMs: number; status: 'ok' | 'timeout' | 'error' | 'blocked' }
  | { type: 'llm:usage'; index: number; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; costUsd: number; cumulativeCostUsd: number }
  | { type: 'budget:warn'; pct: number; cumulativeCostUsd: number; maxUsd: number }
  | { type: 'budget:abort'; cumulativeCostUsd: number; maxUsd: number }
  | { type: 'target:done'; index: number; success: boolean; itemsExtracted: number; latencyMs: number; toolsUsed: string[]; error: string | null }
  | { type: 'synthesis:text'; text: string }
  | { type: 'run:done'; scoreRaw: number; scoreFirecrawl: number; scoreBd: number; totalTargets: number; totalCostUsd: number; totalInputTokens: number; totalOutputTokens: number; runId: string };

class RunEventBus extends EventEmitter {
  emitRun(event: RunEvent): void {
    this.emit('run', event);
  }
  onRun(listener: (event: RunEvent) => void): void {
    this.on('run', listener);
  }
}

export const bus = new RunEventBus();
bus.setMaxListeners(20);

export function emit(event: RunEvent): void {
  bus.emitRun(event);
}
