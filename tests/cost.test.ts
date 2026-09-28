import { describe, expect, it } from "vitest";
import { addUsage, estimateOpenAiCost } from "../src/cost.js";

describe("OpenAI cost estimation", () => {
  it("uses current GPT-5.6 Terra and Luna token prices", () => {
    expect(estimateOpenAiCost("gpt-5.6-terra", 300_000, 50_000)).toBeCloseTo(1.2, 6);
    expect(estimateOpenAiCost("gpt-5.6-luna", 300_000, 50_000)).toBeCloseTo(0.12, 6);
  });
  it("adds mixed-model usage without repricing earlier tokens", () => {
    const luna = addUsage(undefined, { inputTokens: 1000, outputTokens: 100 }, "gpt-5.6-luna");
    const mixed = addUsage(luna, { inputTokens: 1000, outputTokens: 100 }, "gpt-5.6-terra");
    expect(mixed?.estimatedUsd).toBeCloseTo(estimateOpenAiCost("gpt-5.6-luna", 1000, 100) + estimateOpenAiCost("gpt-5.6-terra", 1000, 100), 8);
  });
});
