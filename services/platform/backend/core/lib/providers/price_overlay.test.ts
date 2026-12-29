// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PriceSnapshot } from '../../../../lib/shared/pricing/price-book';
import { withPricing } from '../../../../scripts/update-model-prices';
import { loadPriceSnapshot, loadStaticCatalogs } from './load_system_config';
import {
  currentPriceBook,
  currentPriceSnapshot,
  setRefreshedPrices,
  shippedPriceOf,
  withCurrentPrices,
} from './price_overlay';

const refreshedAt = (
  capturedAt: string,
  inputCentsPerMillion: number,
): PriceSnapshot => ({
  source: 'openrouter',
  capturedAt,
  models: {
    'anthropic/claude-opus-5.5': {
      pricing: { inputCentsPerMillion, outputCentsPerMillion: 2000 },
      vendorServed: true,
    },
  },
});

afterEach(() => {
  setRefreshedPrices(undefined);
});

describe('the prices that ship', () => {
  const book = currentPriceBook();
  const catalogs = [...loadStaticCatalogs()];

  it('there is a snapshot, and it prices the vendors Tale ships', () => {
    expect(loadPriceSnapshot()).toBeDefined();
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
    for (const [provider, id] of [
      ['anthropic', 'claude-opus-5-5'],
      ['openai', 'gpt-5.5'],
      ['gemini', 'gemini-3.1-pro-preview'],
      ['deepseek', 'deepseek-flash'],
      // Models no shipped catalog lists: a device may run them on its own
      // sign-in, and they are priced all the same.
      ['anthropic', 'claude-opus-5-6[1m]'],
      ['anthropic', 'claude-haiku-5-5'],
    ] as const) {
      expect(book?.match(provider, id), `${provider}/${id}`).toBeDefined();
    }
  });

  it.each(catalogs)(
    'models/%s/models.yml carries the snapshot’s price wherever it has one (run `bun run prices:update`)',
    (_provider, entries) => {
      if (book === undefined) throw new Error('no price snapshot ships');
      const stale = entries.flatMap((entry) => {
        const pricing = shippedPriceOf(book, entry);
        return pricing !== undefined &&
          JSON.stringify(pricing) !== JSON.stringify(entry.pricing)
          ? [entry.id]
          : [];
      });
      expect(stale).toEqual([]);
    },
  );

  it.each(catalogs)(
    'every alias of models/%s/models.yml names a model the snapshot prices',
    (_provider, entries) => {
      const dangling = entries.flatMap((entry) =>
        entry.openRouterId !== undefined &&
        book?.get(entry.openRouterId) === undefined
          ? [`${entry.id} → ${entry.openRouterId}`]
          : [],
      );
      expect(dangling).toEqual([]);
    },
  );
});

describe('a deployment’s own reading', () => {
  const opus = () =>
    withCurrentPrices(loadStaticCatalogs().get('anthropic') ?? []).find(
      (entry) => entry.id === 'claude-opus-5-5',
    )?.pricing;

  it('reprices the vendor catalogs once it is newer than what ships', () => {
    expect(opus()?.inputCentsPerMillion).toBe(400);
    setRefreshedPrices(refreshedAt('2099-01-01T00:00:00.000Z', 390));
    expect(currentPriceSnapshot()?.origin).toBe('refreshed');
    expect(opus()).toEqual({
      inputCentsPerMillion: 390,
      outputCentsPerMillion: 2000,
    });
  });

  it('gives way to an image that ships newer prices', () => {
    setRefreshedPrices(refreshedAt('2020-01-01T00:00:00.000Z', 1));
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
    expect(opus()?.inputCentsPerMillion).toBe(400);
  });

  it('answers the same catalog while the prices stand, and leaves the shipped one alone', () => {
    const shipped = loadStaticCatalogs().get('anthropic') ?? [];
    expect(withCurrentPrices(shipped)).toBe(withCurrentPrices(shipped));
    setRefreshedPrices(refreshedAt('2099-01-01T00:00:00.000Z', 390));
    const priced = withCurrentPrices(shipped);
    expect(withCurrentPrices(shipped)).toBe(priced);
    expect(
      shipped.find((entry) => entry.id === 'claude-opus-5-5')?.pricing
        ?.inputCentsPerMillion,
    ).toBe(400);
  });
});

describe('a system tree without a snapshot', () => {
  let root = '';
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'tale-prices-'));
    mkdirSync(path.join(root, 'models/anthropic'), { recursive: true });
    writeFileSync(
      path.join(root, 'models/anthropic/models.yml'),
      [
        '- id: claude-opus-5-5',
        '  provider: anthropic',
        '  tags: [chat]',
        '  supportsTools: true',
        '  supportsVision: true',
        '  contextWindow: 1000000',
        '  pricing:',
        '    inputCentsPerMillion: 7',
        '    outputCentsPerMillion: 8',
        '',
      ].join('\n'),
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps the prices its catalogs carry', () => {
    expect(currentPriceSnapshot({ root })).toBeUndefined();
    const entries = loadStaticCatalogs({ root }).get('anthropic') ?? [];
    expect(withCurrentPrices(entries, { root })).toBe(entries);
  });
});

describe('withPricing (bun run prices:update)', () => {
  const file = [
    '# The header stays.',
    '- id: one',
    '  tags:',
    '    - chat',
    '  pricing:',
    '    inputCentsPerMillion: 1',
    '    outputCentsPerMillion: 2',
    '    tiers:',
    '      - abovePromptTokens: 5',
    '        inputCentsPerMillion: 9',
    '# A note on two.',
    '- id: two',
    '  contextWindow: 5',
    '',
  ].join('\n');

  it('replaces one entry’s price block and nothing else', () => {
    expect(
      withPricing(file, 'one', {
        inputCentsPerMillion: 3,
        outputCentsPerMillion: 4,
        cacheReadCentsPerMillion: 0.3,
      }),
    ).toBe(
      file.replace(
        /inputCentsPerMillion: 1[\s\S]*inputCentsPerMillion: 9/,
        'inputCentsPerMillion: 3\n    outputCentsPerMillion: 4\n    cacheReadCentsPerMillion: 0.3',
      ),
    );
  });

  it('adds a block to an entry without one', () => {
    expect(
      withPricing(file, 'two', {
        inputCentsPerMillion: 3,
        outputCentsPerMillion: 4,
      }),
    ).toBe(
      `${file.trimEnd()}\n  pricing:\n    inputCentsPerMillion: 3\n    outputCentsPerMillion: 4\n`,
    );
    expect(() =>
      withPricing(file, 'three', {
        inputCentsPerMillion: 3,
        outputCentsPerMillion: 4,
      }),
    ).toThrow(/no entry "three"/);
  });
});
