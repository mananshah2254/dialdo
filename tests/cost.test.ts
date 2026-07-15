import { describe, expect, it } from "vitest";
import { addUsage, estimateOpenAiCost } from "../src/cost.js";

describe("OpenAI cost estimation", () => {
  it("uses current GPT-5.4 nano token prices", () => {
    expect(estimateOpenAiCost("gpt-5.4-nano", 300_000, 50_000)).toBeCloseTo(0.1225, 6);
  });
  it("adds mixed-model usage without repricing earlier tokens", () => {
    const nano = addUsage(undefined, { inputTokens: 1000, outputTokens: 100 }, "gpt-5.4-nano");
    const mixed = addUsage(nano, { inputTokens: 1000, outputTokens: 100 }, "gpt-5.4-mini");
    expect(mixed?.estimatedUsd).toBeCloseTo(estimateOpenAiCost("gpt-5.4-nano", 1000, 100) + estimateOpenAiCost("gpt-5.4-mini", 1000, 100), 8);
  });
});
