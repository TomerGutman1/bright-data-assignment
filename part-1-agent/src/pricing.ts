export interface TokenUsageRaw {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

interface ModelPricing {
  inputPerM: number;
  outputPerM: number;
  cacheWritePerM: number;
  cacheReadPerM: number;
}

const PRICING: Record<string, ModelPricing> = {
  'claude-sonnet-4-6': { inputPerM: 3.0, outputPerM: 15.0, cacheWritePerM: 3.75, cacheReadPerM: 0.30 },
  'claude-haiku-4-5-20251001': { inputPerM: 1.0, outputPerM: 5.0, cacheWritePerM: 1.25, cacheReadPerM: 0.10 },
};

export function costOf(model: string, usage: TokenUsageRaw): number {
  const p = PRICING[model] ?? PRICING['claude-sonnet-4-6'];
  const input = (usage.input_tokens / 1_000_000) * p.inputPerM;
  const output = (usage.output_tokens / 1_000_000) * p.outputPerM;
  const cacheWrite = ((usage.cache_creation_input_tokens ?? 0) / 1_000_000) * p.cacheWritePerM;
  const cacheRead = ((usage.cache_read_input_tokens ?? 0) / 1_000_000) * p.cacheReadPerM;
  return input + output + cacheWrite + cacheRead;
}
