const MODEL_PRICES_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gpt-5-nano": { input: 0.05, output: 0.40 },
  "gpt-5.4-nano": { input: 0.20, output: 1.25 },
  "gpt-5.4-mini": { input: 0.75, output: 4.50 },
  // Standard short-context rates checked September 8, 2026. Cache writes,
  // long-context premiums, speech and hosted tools are not included here.
  "gpt-5.6-luna": { input: 0.20, output: 1.20 },
  "gpt-5.6-terra": { input: 2.00, output: 12.00 },
  "gpt-5.6-sol": { input: 4.00, output: 20.00 },
  "gpt-6-astra": { input: 10.00, output: 50.00 }
};

export function estimateOpenAiCost(model: string, inputTokens: number, outputTokens: number) {
  const price = MODEL_PRICES_PER_MILLION[model];
  if (!price) return 0;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

export function addUsage(
  current: { inputTokens: number; outputTokens: number; estimatedUsd: number } | undefined,
  usage: { inputTokens: number; outputTokens: number } | undefined,
  model: string
) {
  if (!usage) return current;
  const inputTokens = (current?.inputTokens ?? 0) + usage.inputTokens;
  const outputTokens = (current?.outputTokens ?? 0) + usage.outputTokens;
  const estimatedUsd = (current?.estimatedUsd ?? 0) + estimateOpenAiCost(model, usage.inputTokens, usage.outputTokens);
  return { inputTokens, outputTokens, estimatedUsd };
}
