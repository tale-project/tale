import type { ModelPricing } from '@tale/shared/schemas/providers';
import { describe, expect, it } from 'vitest';

import {
  addTokenCounts,
  callCostCents,
  sumCallCostCents,
  summedTokenCostCents,
  tokenCostCents,
} from './token-cost';

const price = (
  inputCentsPerMillion: number,
  outputCentsPerMillion: number,
  rest: Partial<ModelPricing> = {},
): ModelPricing => ({ inputCentsPerMillion, outputCentsPerMillion, ...rest });

/** Claude Opus 5.5 as OpenRouter lists it (2026-12-29). */
const OPUS = price(400, 2000, {
  cacheReadCentsPerMillion: 20,
  cacheWriteCentsPerMillion: 500,
  cacheWrite1hCentsPerMillion: 800,
});

describe('tokenCostCents', () => {
  it('prices input and output apart, in fractional cents', () => {
    expect(
      tokenCostCents({ inputTokens: 14200, outputTokens: 10 }, price(3, 15)),
    ).toBe(0.04275);
    expect(
      tokenCostCents(
        { inputTokens: 1000, outputTokens: 200 },
        price(300, 1500),
      ),
    ).toBe(0.6);
    // Rounded to a millionth of a cent, never binary noise.
    expect(
      tokenCostCents({ inputTokens: 26, outputTokens: 0 }, price(0.1, 0)),
    ).toBe(0.000003);
  });

  it('costs nothing without a price rather than a guessed rate', () => {
    expect(
      tokenCostCents({ inputTokens: 1000, outputTokens: 1000 }, undefined),
    ).toBe(0);
  });

  it('prices cache reads, writes and hour-long writes at their own rates', () => {
    // 1M of input: 300k plain, 600k read, 60k written for 5 minutes, 40k for
    // an hour; 10k out.
    expect(
      tokenCostCents(
        {
          inputTokens: 1_000_000,
          outputTokens: 10_000,
          cachedInputTokens: 600_000,
          cacheWriteInputTokens: 100_000,
          cacheWrite1hInputTokens: 40_000,
          reasoningTokens: 8_000,
        },
        OPUS,
      ),
      // 120 + 12 + 30 + 32 + 20
    ).toBe(214);
  });

  it('bills a cached share at the input rate when the vendor prices none', () => {
    const plain = price(30, 120);
    expect(
      tokenCostCents(
        {
          inputTokens: 1_000_000,
          outputTokens: 10_000,
          cachedInputTokens: 900_000,
          cacheWriteInputTokens: 50_000,
          cacheWrite1hInputTokens: 50_000,
        },
        plain,
      ),
    ).toBe(
      tokenCostCents({ inputTokens: 1_000_000, outputTokens: 10_000 }, plain),
    );
    // An hour-long write with no price of its own is an ordinary write.
    expect(
      tokenCostCents(
        {
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheWriteInputTokens: 1_000_000,
          cacheWrite1hInputTokens: 1_000_000,
        },
        price(400, 2000, { cacheWriteCentsPerMillion: 500 }),
      ),
    ).toBe(500);
  });

  it('never bills negative or more input than there was', () => {
    const cached = price(30, 120, { cacheReadCentsPerMillion: 0.6 });
    const call = { inputTokens: 1000, outputTokens: 0 };
    expect(tokenCostCents({ ...call, cachedInputTokens: 5000 }, cached)).toBe(
      0.0006,
    );
    expect(tokenCostCents({ ...call, cachedInputTokens: -5 }, cached)).toBe(
      0.03,
    );
    expect(
      tokenCostCents({ ...call, cachedInputTokens: Number.NaN }, cached),
    ).toBe(0.03);
    expect(
      tokenCostCents(
        { ...call, cachedInputTokens: 600, cacheWriteInputTokens: 5000 },
        OPUS,
      ),
      // 600 read at 20, 400 written at 500.
    ).toBe(0.212);
  });

  it('prices a long prompt at the longest tier it reaches', () => {
    // GPT-6.3 Astra: once the prompt exceeds 272,000 tokens, twice the input
    // and half as much again for output, for the whole call.
    const astra = price(800, 4000, {
      cacheReadCentsPerMillion: 40,
      tiers: [
        {
          abovePromptTokens: 272_000,
          inputCentsPerMillion: 1600,
          outputCentsPerMillion: 6000,
          cacheReadCentsPerMillion: 80,
        },
      ],
    });
    const short = { inputTokens: 272_000, outputTokens: 1000 };
    const long = { inputTokens: 272_001, outputTokens: 1000 };
    expect(tokenCostCents(short, astra)).toBe(221.6);
    expect(tokenCostCents(long, astra)).toBe(441.2016);
    // A cached token counts toward the length all the same.
    expect(tokenCostCents({ ...long, cachedInputTokens: 272_001 }, astra)).toBe(
      27.76008,
    );
  });

  it('keeps the base price of whatever a tier does not name', () => {
    const tiered = price(100, 500, {
      tiers: [
        { abovePromptTokens: 200_000, inputCentsPerMillion: 300 },
        { abovePromptTokens: 100_000, inputCentsPerMillion: 200 },
      ],
    });
    expect(
      tokenCostCents({ inputTokens: 150_000, outputTokens: 1000 }, tiered),
    ).toBe(30.5);
    // The longest tier reached wins, whatever order they are listed in.
    expect(
      tokenCostCents({ inputTokens: 300_000, outputTokens: 1000 }, tiered),
    ).toBe(90.5);
  });
});

describe('summedTokenCostCents', () => {
  it('applies no tier to a sum: twenty short prompts are not one long one', () => {
    const tiered = price(100, 500, {
      tiers: [{ abovePromptTokens: 200_000, inputCentsPerMillion: 200 }],
    });
    const sum = { inputTokens: 400_000, outputTokens: 0 };
    expect(tokenCostCents(sum, tiered)).toBe(80);
    expect(summedTokenCostCents(sum, tiered)).toBe(40);
    expect(summedTokenCostCents(sum, undefined)).toBe(0);
  });
});

describe('addTokenCounts', () => {
  it('adds every share, and leaves one neither side knows unknown', () => {
    expect(
      addTokenCounts(
        { inputTokens: 10, outputTokens: 5, cachedInputTokens: 4 },
        { inputTokens: 1, outputTokens: 2, reasoningTokens: 1 },
      ),
    ).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cachedInputTokens: 4,
      reasoningTokens: 1,
    });
  });
});

describe('callCostCents', () => {
  const call = { inputTokens: 1_000_000, outputTokens: 0 };

  const costAt = (
    provider: string,
    chargedUsd: number | undefined,
    pricing = price(300, 1500) as ReturnType<typeof price> | undefined,
  ) =>
    callCostCents(
      { ...call, ...(chargedUsd !== undefined ? { chargedUsd } : {}) },
      pricing,
      provider,
    );

  it('takes what OpenRouter charged over a price of ours', () => {
    expect(costAt('openrouter', 2.5)).toBe(250);
    expect(callCostCents({ ...call, chargedUsd: 2.5 }, undefined, 'x')).toBe(
      250,
    );
  });

  it('takes the price a provider has over what its reply reports, in whatever unit', () => {
    // 300 cents of tokens, reported as cents: a hundred times too much.
    expect(costAt('my-gateway', 300)).toBe(300);
    // One set to cost nothing costs nothing.
    expect(costAt('my-gateway', 2.5, price(0, 0))).toBe(0);
  });

  it('works the price out where none is reported', () => {
    expect(costAt('openrouter', undefined)).toBe(300);
    expect(callCostCents(call, undefined, 'my-gateway')).toBe(0);
  });

  it('believes a reported zero only where no price says otherwise', () => {
    // A gateway that knows no price for a model reports 0 for every call.
    expect(costAt('openrouter', 0)).toBe(300);
    expect(costAt('openrouter', 0, price(0, 0))).toBe(0);
    expect(callCostCents({ ...call, chargedUsd: 0 }, undefined, 'x')).toBe(0);
  });

  it('adds several calls up, each at its own price', () => {
    const tiered = price(100, 0, {
      tiers: [
        {
          abovePromptTokens: 200_000,
          inputCentsPerMillion: 200,
          outputCentsPerMillion: 0,
        },
      ],
    });
    // Two short prompts, one long one, and one OpenRouter said the price of.
    expect(
      sumCallCostCents(
        [
          { inputTokens: 150_000, outputTokens: 0 },
          { inputTokens: 150_000, outputTokens: 0 },
          { inputTokens: 300_000, outputTokens: 0 },
          { inputTokens: 300_000, outputTokens: 0, chargedUsd: 0.01 },
        ],
        tiered,
        'openrouter',
      ),
    ).toBe(15 + 15 + 60 + 1);
  });
});
