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
    [
      'a first price for cached input, at a tenth',
      price(100),
      price(100, { cacheReadCentsPerMillion: 10 }),
    ],
    [
      'a first price for long prompts, at double',
      price(100, { cacheReadCentsPerMillion: 10 }),
      price(100, {
        cacheReadCentsPerMillion: 10,
        tiers: [
          {
            abovePromptTokens: 200_000,
            inputCentsPerMillion: 200,
            outputCentsPerMillion: 750,
          },
        ],
      }),
    ],
    [
      'a discount, beside the price it is taken off',
      price(100),
      { ...price(40), vendorServed: true, vendorPricing: price(100).pricing },
    ],
    [
      "another host's price at the head of the list, at a fifteenth",
      { ...price(300), vendorServed: true },
      {
        ...price(300),
        vendorServed: true,
        listedPricing: price(20).pricing,
      },
    ],
    [
      "the vendor's back at the head of the list",
      {
        ...price(300),
        vendorServed: true,
        listedPricing: price(20).pricing,
      },
      { ...price(300), vendorServed: true },
    ],
    [
      'a listed price that goes from one host to the next, at a thirtieth',
      { ...price(100), vendorServed: true, listedPricing: price(60).pricing },
      { ...price(100), vendorServed: true, listedPricing: price(2).pricing },
    ],
    [
      "a listed price that is near the vendor's again",
      { ...price(300), vendorServed: true, listedPricing: price(20).pricing },
      { ...price(300), vendorServed: true, listedPricing: price(290).pricing },
    ],
    [
      'a host without cached input, which the vendor sells at a fiftieth',
      { ...price(100, { cacheReadCentsPerMillion: 2 }), vendorServed: true },
      {
        ...price(100, { cacheReadCentsPerMillion: 2 }),
        vendorServed: true,
        listedPricing: price(90).pricing,
      },
    ],
    [
      'a host as dear as the one before it',
      {
        ...price(100),
        vendorServed: true,
        listedPricing: price(2_000).pricing,
      },
      {
        ...price(100),
        vendorServed: true,
        listedPricing: price(2_100).pricing,
      },
    ],
  ] satisfies [string, BookedPrice, BookedPrice][])(
    'believes %s',
    (_what, before, read) => {
      const reading = list({ [M]: read });
      expect(withoutPriceJumps(reading, list({ [M]: before }))).toEqual({
        snapshot: reading,
        doubted: [],
      });
    },
  );

  it.each([
    [
      'output alone at a fiftieth',
      price(100),
      price(100, { outputCentsPerMillion: 10 }),
    ],
    [
      'a cache write that is charged as plain input again',
      price(100, {
        cacheWriteCentsPerMillion: 5,
        cacheWrite1hCentsPerMillion: 200,
      }),
      price(100, { cacheWrite1hCentsPerMillion: 200 }),
    ],
    [
      'cached input for nothing, where it had no price',
      price(100),
      price(100, { cacheReadCentsPerMillion: 0 }),
    ],
    [
      'long prompts for nothing, where they had no price',
      price(100),
      price(100, {
        tiers: [{ abovePromptTokens: 1, inputCentsPerMillion: 0 }],
      }),
    ],
    [
      "a vendor's own price a thousand times what the model cost",
      { ...price(100), vendorServed: true },
      {
        ...price(100),
        vendorServed: true,
        vendorPricing: price(100_000).pricing,
      },
    ],
    [
      'an hour-long cache write that is charged as an ordinary one again',
      price(100, {
        cacheWriteCentsPerMillion: 1_250,
        cacheWrite1hCentsPerMillion: 100,
      }),
      price(100, { cacheWriteCentsPerMillion: 1_250 }),
    ],
    [
      "a listed price a thousand times the vendor's",
      { ...price(100), vendorServed: true },
      {
        ...price(100),
        vendorServed: true,
        listedPricing: price(100_000).pricing,
      },
    ],
    [
      "a host's input at ten times the vendor's",
      { ...price(100), vendorServed: true, listedPricing: price(90).pricing },
      {
        ...price(100),
        vendorServed: true,
        listedPricing: { ...price(90).pricing, inputCentsPerMillion: 1_000 },
      },
    ],
    [
      "a host's output at ten times the vendor's",
      { ...price(100), vendorServed: true, listedPricing: price(90).pricing },
      {
        ...price(100),
        vendorServed: true,
        listedPricing: { ...price(90).pricing, outputCentsPerMillion: 5_000 },
      },
    ],
  ] satisfies [string, BookedPrice, BookedPrice][])(
    'doubts %s',
    (_what, before, read) => {
      const { snapshot, doubted } = withoutPriceJumps(
        list({ [M]: read }),
        list({ [M]: before }),
      );
      expect(doubted).toEqual([M]);
      expect(snapshot.models[M]).toEqual(before);
    },
  );

  // Without it a cached token is charged like any other.
  it.each([
    [100, 10],
    [0.7, 0.07],
    [280, 5.6],
  ])(
    'doubts a model that lost its price for cached input (%d, cached %d)',
    (input, cached) => {
      const before = price(input, { cacheReadCentsPerMillion: cached });
      const { snapshot, doubted } = withoutPriceJumps(
        list({ [M]: price(input) }),
        list({ [M]: before }),
      );
      expect(doubted).toEqual([M]);
      expect(snapshot.models[M]).toEqual(before);
    },
  );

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

  it('takes nothing of a list that lost its prices for cached input', () => {
    const cached = Object.fromEntries(
      Object.keys(list().models).map((id) => [
        id,
        price(100, { cacheReadCentsPerMillion: 10 }),
      ]),
    );
    expect(() => withoutPriceJumps(list(), list(cached))).toThrow(
      /moved 20 of 20 prices/,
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
