import { describe, expect, it } from 'vitest';

import type { BookedPrice, PriceSnapshot } from './price-book';
import { withoutPriceJumps } from './price-jumps';

const price = (
  inputCentsPerMillion: number,
  more: Partial<BookedPrice['pricing']> = {},
): BookedPrice => ({
  pricing: {
    inputCentsPerMillion,
    outputCentsPerMillion: 5 * inputCentsPerMillion,
    ...more,
  },
});
/** Twenty models at 100 cents, and what `changed` says of some. */
const list = (changed: Record<string, BookedPrice> = {}): PriceSnapshot => ({
  source: 'openrouter',
  capturedAt: '2026-12-30T04:00:00.000Z',
  models: {
    ...Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`vendor/model-${i}`, price(100)]),
    ),
    ...changed,
  },
});
const M = 'vendor/model-3';

describe('withoutPriceJumps', () => {
  it('believes what vendors do: a cut to a fifth, a dearer model, a new one', () => {
    const reading = list({
      [M]: price(20),
      'vendor/model-4': price(300),
      'vendor/new': price(9_000),
    });
    expect(withoutPriceJumps(reading, list())).toEqual({
      snapshot: reading,
      doubted: [],
    });
  });

  it.each([
    ['at zero', price(0)],
    ['a thousand times as dear', price(100_000)],
    ['a hundredth of it', price(1)],
    [
      'with cached input for nothing',
      price(100, { cacheReadCentsPerMillion: 0 }),
    ],
    [
      'with a long-prompt price at zero',
      price(100, {
        tiers: [
          {
            abovePromptTokens: 200_000,
            inputCentsPerMillion: 0,
            outputCentsPerMillion: 0,
          },
        ],
      }),
    ],
  ])('keeps the price a model had where the one read is %s', (_what, read) => {
    const before = price(100, {
      cacheReadCentsPerMillion: 10,
      tiers: [
        {
          abovePromptTokens: 200_000,
          inputCentsPerMillion: 200,
          outputCentsPerMillion: 700,
        },
      ],
    });
    const { snapshot, doubted } = withoutPriceJumps(
      list({ [M]: read }),
      list({ [M]: before }),
    );
    expect(doubted).toEqual([M]);
    expect(snapshot.models[M]).toEqual(before);
    expect(snapshot.models['vendor/model-4']).toEqual(price(100));
  });

  it('believes any price of a model that was free', () => {
    const reading = list({ [M]: price(500) });
    expect(withoutPriceJumps(reading, list({ [M]: price(0) })).doubted).toEqual(
      [],
    );
  });

  it('believes a doubted price once a version of Tale ships it', () => {
    const reading = list({ [M]: price(2) });
    expect(withoutPriceJumps(reading, list()).doubted).toEqual([M]);
    expect(withoutPriceJumps(reading, list(), list({ [M]: price(2) }))).toEqual(
      { snapshot: reading, doubted: [] },
    );
  });

  it('takes nothing of a list in another unit', () => {
    const cheap = Object.fromEntries(
      Object.keys(list().models).map((id) => [id, price(0.1)]),
    );
    expect(() => withoutPriceJumps(list(cheap), list())).toThrow(
      /moved 20 of 20 prices/,
    );
  });
});
