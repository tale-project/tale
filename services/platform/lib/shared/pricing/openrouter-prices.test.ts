import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  readListedPrices,
  readOpenRouterPrices,
  readVendorPrice,
} from './openrouter-prices';
import type { PriceSnapshot } from './price-book';

const LIST = 'https://openrouter.ai/api/v1/models';
const NOW = new Date('2026-12-30T04:00:00.000Z');

/** Dollars per token, as OpenRouter writes them. */
const usd = (prompt: string, completion: string, rest = {}) => ({
  prompt,
  completion,
  ...rest,
});

/** Enough ordinary models for the list to read as a price list. */
const crowd = Array.from({ length: 60 }, (_, index) => ({
  id: `crowd/model-${index}`,
  pricing: usd('0.000001', '0.000002'),
}));
const KIMI = {
  id: 'moonshotai/kimi-k3',
  // The listed price is a small host's.
  pricing: usd('0.000000192', '0.0000159', {
    input_cache_read: '0.000000182',
  }),
};
/** Kimi K3's endpoints on 2026-12-29, shortened. */
const KIMI_ENDPOINTS = {
  data: {
    endpoints: [
      {
        tag: 'wafer',
        service_tier: null,
        pricing: usd('0.000000192', '0.0000159'),
      },
      {
        tag: 'moonshotai/priority',
        service_tier: 'priority',
        pricing: usd('0.000006', '0.00003'),
      },
      {
        tag: 'moonshotai',
        service_tier: null,
        pricing: usd('0.000003', '0.000015', {
          input_cache_read: '0.0000003',
          discount: 0,
        }),
      },
    ],
  },
};
const KIMI_PRICE = {
  pricing: {
    inputCentsPerMillion: 300,
    outputCentsPerMillion: 1500,
    cacheReadCentsPerMillion: 30,
  },
  vendorServed: true,
  listedPricing: {
    inputCentsPerMillion: 19.2,
    outputCentsPerMillion: 1590,
    cacheReadCentsPerMillion: 18.2,
  },
};

/** A transport over canned answers that records what was asked. */
function transport(answers: Record<string, unknown>) {
  const asked: string[] = [];
  return {
    asked,
    fetchJson: async (url: string) => {
      asked.push(url);
      if (url === `${LIST}?output_modalities=embeddings`) {
        return answers.embeddings ?? { data: [] };
      }
      if (url === LIST) return answers.models;
      const id = url.slice(LIST.length + 1, -'/endpoints'.length);
      if (id.startsWith('crowd/')) return { data: { endpoints: [] } };
      const answer = answers[id];
      if (answer === undefined) throw new Error('HTTP 503');
      return answer;
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('readListedPrices', () => {
  it('reads plain models with a price per token, and nothing else', () => {
    const prices = readListedPrices({
      data: [
        KIMI,
        { id: 'z-ai/glm-5.3:free', pricing: usd('0', '0') },
        { id: '~anthropic/claude-opus-latest', pricing: usd('0.1', '0.1') },
        // Routers list -1: what the model they pick costs.
        { id: 'openrouter/auto', pricing: usd('-1', '-1') },
        { id: 'black-forest/flux', pricing: { image: '0.04' } },
        { pricing: usd('1', '1') },
        null,
      ],
    });
    expect([...prices.keys()]).toEqual(['moonshotai/kimi-k3']);
  });

  it('carries the hour-long cache write and the long-prompt prices', () => {
    const prices = readListedPrices({
      data: [
        {
          id: 'anthropic/claude-haiku-5.5',
          pricing: usd('0.0000001', '0.0000005', {
            input_cache_read: '0.00000001',
            input_cache_write: '0.000000125',
            input_cache_write_1h: '0.0000002',
            overrides: [
              {
                min_prompt_tokens: 100000,
                prompt: '0.0000005',
                completion: '0.0000025',
                input_cache_read: '0.00000005',
                input_cache_write: '0.000000625',
                input_cache_write_1h: '0.000001',
              },
              // A price for the hours of the day is not carried.
              { utc_start: 100, utc_end: 1500, prompt: '0.000001' },
            ],
          }),
        },
      ],
    });
    expect(prices.get('anthropic/claude-haiku-5.5')).toEqual({
      inputCentsPerMillion: 10,
      outputCentsPerMillion: 50,
      cacheReadCentsPerMillion: 1,
      cacheWriteCentsPerMillion: 12.5,
      cacheWrite1hCentsPerMillion: 20,
      tiers: [
        {
          abovePromptTokens: 100_000,
          inputCentsPerMillion: 50,
          outputCentsPerMillion: 250,
          cacheReadCentsPerMillion: 5,
          cacheWriteCentsPerMillion: 62.5,
          cacheWrite1hCentsPerMillion: 100,
        },
      ],
    });
  });
});

describe('readVendorPrice', () => {
  it('takes the vendor’s ordinary endpoint, not another host’s or a dearer tier', () => {
    expect(readVendorPrice(KIMI_ENDPOINTS, 'moonshotai/kimi-k3')).toEqual({
      pricing: KIMI_PRICE.pricing,
    });
  });

  it('knows the vendors OpenRouter names differently, and the shortest tag', () => {
    const endpoints = {
      data: {
        endpoints: [
          { tag: 'xai/zdr', pricing: usd('0.000009', '0.000009') },
          { tag: 'xai', pricing: usd('0.000002', '0.000006') },
        ],
      },
    };
    expect(readVendorPrice(endpoints, 'x-ai/grok-4.5')?.pricing).toEqual({
      inputCentsPerMillion: 200,
      outputCentsPerMillion: 600,
    });
  });

  it('gives the vendor’s own price beside one OpenRouter discounts', () => {
    const endpoints = {
      data: {
        endpoints: [
          {
            tag: 'google-ai-studio',
            service_tier: null,
            pricing: usd('0.00000075', '0.00000375', {
              discount: 0.5,
              overrides: [{ min_prompt_tokens: 200000, prompt: '0.0000015' }],
            }),
          },
        ],
      },
    };
    expect(readVendorPrice(endpoints, 'google/gemini-3.6-flash')).toEqual({
      pricing: {
        inputCentsPerMillion: 75,
        outputCentsPerMillion: 375,
        tiers: [{ abovePromptTokens: 200_000, inputCentsPerMillion: 150 }],
      },
      vendorPricing: {
        inputCentsPerMillion: 150,
        outputCentsPerMillion: 750,
        tiers: [{ abovePromptTokens: 200_000, inputCentsPerMillion: 300 }],
      },
    });
  });

  it('answers nothing when the vendor does not serve the model there', () => {
    const endpoints = {
      data: { endpoints: [{ tag: 'relace/fp4', pricing: usd('1', '1') }] },
    };
    expect(
      readVendorPrice(endpoints, 'deepseek/deepseek-v4-pro'),
    ).toBeUndefined();
    expect(readVendorPrice({ data: null }, 'a/b')).toBeUndefined();
  });
});

describe('readOpenRouterPrices', () => {
  const previous = (models: PriceSnapshot['models']): PriceSnapshot => ({
    source: 'openrouter',
    capturedAt: '2026-12-29T04:00:00.000Z',
    models: {
      ...Object.fromEntries(
        crowd.map((model) => [
          model.id,
          {
            pricing: {
              inputCentsPerMillion: 100,
              outputCentsPerMillion: 200,
            },
          },
        ]),
      ),
      ...models,
    },
  });

  it('asks for the vendor’s endpoint of every model the first time', async () => {
    const { fetchJson, asked } = transport({
      models: { data: [...crowd, KIMI] },
      embeddings: {
        data: [
          {
            id: 'openai/text-embedding-3-small',
            pricing: usd('0.00000002', '0'),
          },
        ],
      },
      'moonshotai/kimi-k3': KIMI_ENDPOINTS,
      'openai/text-embedding-3-small': { data: { endpoints: [] } },
    });
    const reading = await readOpenRouterPrices({ fetchJson, now: NOW });
    expect(asked).toHaveLength(2 + 62);
    expect(reading.unanswered).toEqual([]);
    expect(reading.snapshot.capturedAt).toBe('2026-12-30T04:00:00.000Z');
    expect(reading.snapshot.models['moonshotai/kimi-k3']).toEqual(KIMI_PRICE);
    expect(reading.snapshot.models['openai/text-embedding-3-small']).toEqual({
      pricing: { inputCentsPerMillion: 2, outputCentsPerMillion: 0 },
    });
  });

  it('asks again only for a model whose listed price moved, or one it is told to', async () => {
    const { fetchJson, asked } = transport({
      models: {
        data: [
          ...crowd,
          KIMI,
          { id: 'x-ai/grok-4.5', pricing: usd('0.000003', '0.000006') },
          { id: 'openai/gpt-5.5', pricing: usd('0.000005', '0.00003') },
        ],
      },
      'x-ai/grok-4.5': {
        data: {
          endpoints: [{ tag: 'xai', pricing: usd('0.000003', '0.000006') }],
        },
      },
      'openai/gpt-5.5': {
        data: {
          endpoints: [{ tag: 'openai', pricing: usd('0.000005', '0.00003') }],
        },
      },
    });
    const grokBefore = {
      inputCentsPerMillion: 200,
      outputCentsPerMillion: 600,
    };
    const gpt = { inputCentsPerMillion: 500, outputCentsPerMillion: 3000 };
    const reading = await readOpenRouterPrices({
      fetchJson,
      now: NOW,
      previous: previous({
        'moonshotai/kimi-k3': { ...KIMI_PRICE, vendorServed: true },
        'x-ai/grok-4.5': { pricing: grokBefore, vendorServed: true },
        'openai/gpt-5.5': { pricing: gpt, vendorServed: true },
      }),
      askAgain: new Set(['openai/gpt-5.5']),
    });
    expect(asked.slice(2).toSorted()).toEqual([
      `${LIST}/openai/gpt-5.5/endpoints`,
      `${LIST}/x-ai/grok-4.5/endpoints`,
    ]);
    expect(reading.snapshot.models['moonshotai/kimi-k3']).toEqual(KIMI_PRICE);
    expect(reading.snapshot.models['x-ai/grok-4.5']).toEqual({
      pricing: { inputCentsPerMillion: 300, outputCentsPerMillion: 600 },
      vendorServed: true,
    });
  });

  it('keeps what it knew of a model that did not answer or is listed no more', async () => {
    const { fetchJson } = transport({
      models: {
        data: [
          ...crowd,
          KIMI,
          { id: 'new/model', pricing: usd('0.000001', '0.000001') },
        ],
      },
    });
    const retired = {
      pricing: { inputCentsPerMillion: 1, outputCentsPerMillion: 2 },
    };
    const kimiBefore = {
      pricing: { inputCentsPerMillion: 290, outputCentsPerMillion: 1400 },
      vendorServed: true as const,
    };
    const reading = await readOpenRouterPrices({
      fetchJson,
      now: NOW,
      previous: previous({
        'moonshotai/kimi-k3': kimiBefore,
        'old/retired': retired,
      }),
    });
    expect(reading.unanswered.toSorted()).toEqual([
      'moonshotai/kimi-k3',
      'new/model',
    ]);
    expect(reading.snapshot.models['moonshotai/kimi-k3']).toEqual(kimiBefore);
    expect(reading.snapshot.models['old/retired']).toEqual(retired);
    // A model never priced before takes the listed price until it answers.
    expect(reading.snapshot.models['new/model']).toEqual({
      pricing: { inputCentsPerMillion: 100, outputCentsPerMillion: 100 },
    });
  });

  it('refuses an answer that is no price list', async () => {
    for (const models of [{ data: [KIMI] }, { data: [] }, 'maintenance']) {
      await expect(
        readOpenRouterPrices({
          fetchJson: transport({ models }).fetchJson,
          now: NOW,
        }),
      ).rejects.toThrow(/priced models; keeping the prices there are/);
    }
  });
});
