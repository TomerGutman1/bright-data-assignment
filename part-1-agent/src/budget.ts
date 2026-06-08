import { emit } from './events.js';
import { costOf } from './pricing.js';
import type { TokenUsageRaw } from './pricing.js';

export class BudgetTracker {
  private totalCostUsd = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private warnedAt50 = false;
  private warnedAt80 = false;

  constructor(private readonly maxUsd: number) {}

  record(model: string, usage: TokenUsageRaw, targetIndex: number): void {
    const costUsd = costOf(model, usage);
    this.totalCostUsd += costUsd;
    this.totalInputTokens += usage.input_tokens;
    this.totalOutputTokens += usage.output_tokens;

    emit({
      type: 'llm:usage',
      index: targetIndex,
      model,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
      costUsd,
      cumulativeCostUsd: this.totalCostUsd,
    });

    const pct = this.totalCostUsd / this.maxUsd;
    if (!this.warnedAt50 && pct >= 0.5) {
      this.warnedAt50 = true;
      emit({ type: 'budget:warn', pct: 0.5, cumulativeCostUsd: this.totalCostUsd, maxUsd: this.maxUsd });
    }
    if (!this.warnedAt80 && pct >= 0.8) {
      this.warnedAt80 = true;
      emit({ type: 'budget:warn', pct: 0.8, cumulativeCostUsd: this.totalCostUsd, maxUsd: this.maxUsd });
    }
  }

  isExhausted(): boolean {
    return this.totalCostUsd >= this.maxUsd;
  }

  abort(): void {
    emit({ type: 'budget:abort', cumulativeCostUsd: this.totalCostUsd, maxUsd: this.maxUsd });
  }

  get total(): number { return this.totalCostUsd; }
  get max(): number { return this.maxUsd; }
  get inputTokens(): number { return this.totalInputTokens; }
  get outputTokens(): number { return this.totalOutputTokens; }
}
