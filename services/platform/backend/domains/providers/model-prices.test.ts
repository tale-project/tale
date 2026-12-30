// @vitest-environment node
/**
 * The daily reading of OpenRouter's prices: what goes out, what is kept, and
 * which prices are in use afterwards. Over the real price reader, with only
 * the wire and the one table row replaced.
 */

import type { ModelPricing } from '@tale/shared/schemas/providers';
import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PriceSnapshot } from '../../../lib/shared/pricing/price-book.ts';
import { loadPriceSnapshot } from '../../core/lib/providers/load_system_config.ts';

const wire = vi.hoisted(() => ({ fetchListingPayload: vi.fn() }));
vi.mock('../../core/lib/providers/catalog_fetch.ts', async (original) => ({
  ...(await original<
    typeof import('../../core/lib/providers/catalog_fetch.ts')
  >()),
  ...wire,
}));

const HOUR = 60 * 60_000;
/** After the snapshot any image ships, so a reading made now is the newer. */
const NOW = Date.parse('2100-01-01T12:00:00.000Z');

interface Row {
  captured_at_ms: number | null;
  snapshot: unknown;
  checked_at_ms: number;
  error: string | null;
}

/** The one-row table, answering the module's four statements. */
function table(initial: Partial<Row> | null = null) {
  const state = {
    row:
      initial === null
        ? null
        : {
            captured_at_ms: null,
            snapshot: null,
            checked_at_ms: NOW,
            error: null,
            ...initial,
          },
    down: false,
  };
  const run = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<unknown[]> => {
    if (state.down) throw new Error('the database is away');
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (text.startsWith('SELECT captured_at_ms')) {
      return state.row === null
        ? []
        : [
            {
              capturedAtMs: state.row.captured_at_ms,
              checkedAtMs: state.row.checked_at_ms,
              error: state.row.error,
            },
          ];
    }
    if (text.startsWith('SELECT snapshot')) {
      return state.row === null ? [] : [{ snapshot: state.row.snapshot }];
    }
    if (text.includes('snapshot, checked_at_ms, error )')) {
      state.row = {
        captured_at_ms: values[0] as number,
        snapshot: JSON.parse(values[1] as string),
        checked_at_ms: values[2] as number,
        error: null,
      };
      return [];
    }
    if (text.includes('source, checked_at_ms, error )')) {
      state.row = {
        captured_at_ms: state.row?.captured_at_ms ?? null,
        snapshot: state.row?.snapshot ?? null,
        checked_at_ms: values[0] as number,
        error: values[1] as string,
      };
      return [];
    }
    throw new Error(`unexpected statement: ${text}`);
  };
  const sql = Object.assign(run, { json: (value: unknown) => value });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the module uses the tag and `json` alone
  return { sql: sql as unknown as Sql, state };
}

const shipped = loadPriceSnapshot() as PriceSnapshot;
/** One price as OpenRouter writes it: dollars per token, as text. */
function listedAs(pricing: ModelPricing): Record<string, unknown> {
  const fields = (prices: Partial<ModelPricing>) =>
    Object.fromEntries(
      (
        [
          ['prompt', prices.inputCentsPerMillion],
          ['completion', prices.outputCentsPerMillion],
          ['input_cache_read', prices.cacheReadCentsPerMillion],
          ['input_cache_write', prices.cacheWriteCentsPerMillion],
          ['input_cache_write_1h', prices.cacheWrite1hCentsPerMillion],
        ] as const
      ).flatMap(([key, cents]) =>
        cents === undefined ? [] : [[key, (cents / 1e8).toFixed(16)]],
      ),
    );
  return {
    ...fields(pricing),
    overrides: (pricing.tiers ?? []).map((tier) =>
      Object.assign(
        { min_prompt_tokens: tier.abovePromptTokens },
        fields(tier),
      ),
    ),
  };
}
/** OpenRouter's list as it was when the image was built, but for the models
 * whose input price `moved` names. */
function listing(moved: Record<string, number> = {}) {
  return {
    data: Object.entries(shipped.models).map(([id, price]) => {
      const pricing = price.listedPricing ?? price.pricing;
      const input = moved[id];
      return {
        id,
        pricing: listedAs(
          input === undefined
            ? pricing
            : { ...pricing, inputCentsPerMillion: input },
        ),
      };
    }),
  };
}

/** Answers both lists, and no endpoint page: those keep their prices. */
function answerListing(moved: Record<string, number> = {}) {
  wire.fetchListingPayload.mockImplementation(async (url: string) => {
    if (url.endsWith('/endpoints')) return { data: { endpoints: [] } };
    return url.includes('embeddings') ? { data: [] } : listing(moved);
  });
}

/** A process of its own, with no reading in use yet. */
async function loadModule() {
  vi.resetModules();
  const { currentPriceSnapshot } =
    await import('../../core/lib/providers/price_overlay.ts');
  return { ...(await import('./model-prices.ts')), currentPriceSnapshot };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  wire.fetchListingPayload.mockReset();
  answerListing();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('refreshModelPrices', () => {
  it('reads the prices, keeps them and puts them to use [PROV-R7]', async () => {
    const { refreshModelPrices, modelPriceStatus } = await loadModule();
    const { sql, state } = table();
    await expect(refreshModelPrices(sql)).resolves.toBe('refreshed');
    expect(state.row).toMatchObject({ captured_at_ms: NOW, error: null });
    await expect(modelPriceStatus(sql)).resolves.toEqual({
      capturedAt: new Date(NOW).toISOString(),
      origin: 'refreshed',
      failed: false,
      automatic: true,
    });
  });

  it('asks once a day, and again an hour after a reading that failed [PROV-R7]', async () => {
    const { refreshModelPrices } = await loadModule();
    const { sql, state } = table({
      captured_at_ms: NOW - 23 * HOUR,
      snapshot: shipped,
    });
    await expect(refreshModelPrices(sql)).resolves.toBe('current');
    expect(wire.fetchListingPayload).not.toHaveBeenCalled();

    vi.setSystemTime(NOW + 2 * HOUR);
    wire.fetchListingPayload.mockRejectedValue(new Error('no route'));
    await expect(refreshModelPrices(sql)).resolves.toBe('failed');
    const asked = wire.fetchListingPayload.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    // The last good reading stays, with why the newest one failed.
    expect(state.row).toMatchObject({
      captured_at_ms: NOW - 23 * HOUR,
      error: 'no route',
    });

    vi.setSystemTime(NOW + 2 * HOUR + 59 * 60_000);
    await expect(refreshModelPrices(sql)).resolves.toBe('failed');
    expect(wire.fetchListingPayload).toHaveBeenCalledTimes(asked);

    vi.setSystemTime(NOW + 3 * HOUR);
    answerListing();
    await expect(refreshModelPrices(sql)).resolves.toBe('refreshed');
    expect(state.row).toMatchObject({ error: null });
  });

  it('asks OpenRouter for the public list and the models Tale ships, never for what is used here [PROV-R8]', async () => {
    const { refreshModelPrices } = await loadModule();
    const moved = Object.keys(shipped.models).find((id) =>
      id.startsWith('mistralai/'),
    ) as string;
    answerListing({ [moved]: 12_345 });
    await refreshModelPrices(table().sql);

    const urls = wire.fetchListingPayload.mock.calls.map(([url]) =>
      String(url),
    );
    const pages = urls.filter((url) => url.endsWith('/endpoints'));
    expect(urls.length - pages.length).toBe(2);
    // The one whose listed price moved, and the shipped vendors' models.
    expect(pages.some((url) => url.includes(moved))).toBe(true);
    expect(pages.length).toBeGreaterThan(20);
    expect(pages.length).toBeLessThan(Object.keys(shipped.models).length / 2);
    for (const url of urls) {
      expect(url).toMatch(/^https:\/\/openrouter\.ai\/api\/v1\/models/);
    }
  });

  it('reads again for somebody who asks, but not twice in five minutes', async () => {
    const { refreshModelPrices } = await loadModule();
    const { sql } = table({
      captured_at_ms: NOW - 4 * 60_000,
      snapshot: shipped,
    });
    await expect(refreshModelPrices(sql, { manual: true })).resolves.toBe(
      'current',
    );
    vi.setSystemTime(NOW + 2 * 60_000);
    await expect(refreshModelPrices(sql, { manual: true })).resolves.toBe(
      'refreshed',
    );
    // Nobody waits through three attempts.
    expect(wire.fetchListingPayload.mock.calls[0]?.[2]).toBe(1);
  });

  it('answers two askers with one reading', async () => {
    const { refreshModelPrices } = await loadModule();
    const { sql } = table();
    await Promise.all([refreshModelPrices(sql), refreshModelPrices(sql)]);
    const lists = wire.fetchListingPayload.mock.calls.filter(
      ([url]) => !String(url).endsWith('/endpoints'),
    );
    expect(lists).toHaveLength(2);
  });

  it('calls nobody where the operator switched it off [PROV-R8]', async () => {
    vi.stubEnv('MODEL_PRICE_REFRESH', 'off');
    const { refreshModelPrices, modelPriceStatus } = await loadModule();
    const { sql } = table();
    await expect(refreshModelPrices(sql, { manual: true })).resolves.toBe(
      'off',
    );
    expect(wire.fetchListingPayload).not.toHaveBeenCalled();
    await expect(modelPriceStatus(sql)).resolves.toEqual({
      capturedAt: shipped.capturedAt,
      origin: 'shipped',
      failed: false,
      automatic: false,
    });
  });

  it('works with the shipped prices where it was switched off, whatever it had read before', async () => {
    vi.stubEnv('MODEL_PRICE_REFRESH', 'off');
    const { startModelPriceSync, modelPriceStatus, currentPriceSnapshot } =
      await loadModule();
    // The last attempt before it was switched off had failed, too.
    const { sql } = table({
      captured_at_ms: NOW,
      snapshot: { ...shipped, capturedAt: new Date(NOW).toISOString() },
      error: 'no route',
    });
    const { stop } = await startModelPriceSync(sql);
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
    await expect(modelPriceStatus(sql)).resolves.toEqual({
      capturedAt: shipped.capturedAt,
      origin: 'shipped',
      failed: false,
      automatic: false,
    });
    stop();
  });

  it('does not believe a price that moved more than any vendor moves one [PROV-R7]', async () => {
    const { refreshModelPrices, currentPriceSnapshot } = await loadModule();
    const paid = Object.entries(shipped.models).filter(
      ([, { listedPricing, pricing }]) =>
        (listedPricing ?? pricing).inputCentsPerMillion > 0,
    );
    const [zeroed, dearer] = paid.map(([id]) => id) as [string, string];
    const was = shipped.models[dearer] as PriceSnapshot['models'][string];
    const twice = 2 * (was.listedPricing ?? was.pricing).inputCentsPerMillion;
    answerListing({ [zeroed]: 0, [dearer]: twice });
    await expect(refreshModelPrices(table().sql)).resolves.toBe('refreshed');
    const models = currentPriceSnapshot()?.snapshot.models;
    expect(models?.[zeroed]).toEqual(shipped.models[zeroed]);
    expect(models?.[dearer]?.pricing.inputCentsPerMillion).toBe(twice);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(`: ${zeroed}`),
    );
  });

  it('takes nothing of a list that is broken as a whole', async () => {
    const { refreshModelPrices, currentPriceSnapshot } = await loadModule();
    answerListing(
      Object.fromEntries(
        Object.entries(shipped.models).map(
          ([id, { listedPricing, pricing }]) => [
            id,
            1_000 * (listedPricing ?? pricing).inputCentsPerMillion,
          ],
        ),
      ),
    );
    const { sql, state } = table();
    await expect(refreshModelPrices(sql)).resolves.toBe('failed');
    expect(state.row?.error).toMatch(/moved \d+ of \d+ prices/);
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
  });

  it('takes no broken answer for a price list', async () => {
    const { refreshModelPrices, currentPriceSnapshot } = await loadModule();
    wire.fetchListingPayload.mockResolvedValue({ data: [] });
    const { sql, state } = table();
    await expect(refreshModelPrices(sql)).resolves.toBe('failed');
    expect(state.row).toMatchObject({ captured_at_ms: null });
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
  });
});

describe('startModelPriceSync', () => {
  const reading = (capturedAt: string): PriceSnapshot => ({
    ...shipped,
    capturedAt,
  });

  it('takes over what another process read, at the start and later [PROV-R7]', async () => {
    const { startModelPriceSync, currentPriceSnapshot } = await loadModule();
    const first = '2099-12-31T12:00:00.000Z';
    const { sql, state } = table({
      captured_at_ms: Date.parse(first),
      snapshot: reading(first),
    });
    const { stop } = await startModelPriceSync(sql);
    expect(currentPriceSnapshot()?.snapshot.capturedAt).toBe(first);

    const second = new Date(NOW).toISOString();
    state.row = {
      captured_at_ms: NOW,
      snapshot: reading(second),
      checked_at_ms: NOW,
      error: null,
    };
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(currentPriceSnapshot()?.snapshot.capturedAt).toBe(second);
    stop();
  });

  it('works on with the shipped prices over a database that is away, or a row it cannot read', async () => {
    const { startModelPriceSync, currentPriceSnapshot } = await loadModule();
    const away = table();
    away.state.down = true;
    (await startModelPriceSync(away.sql)).stop();
    expect(currentPriceSnapshot()?.origin).toBe('shipped');

    const foreign = table({
      captured_at_ms: NOW,
      snapshot: { source: 'openrouter', shape: 'of another release' },
    });
    (await startModelPriceSync(foreign.sql)).stop();
    expect(currentPriceSnapshot()?.origin).toBe('shipped');
  });

  it('keeps an image’s newer prices over an older reading', async () => {
    const { startModelPriceSync, currentPriceSnapshot } = await loadModule();
    const old = '2026-01-01T00:00:00.000Z';
    const { sql } = table({
      captured_at_ms: Date.parse(old),
      snapshot: reading(old),
    });
    (await startModelPriceSync(sql)).stop();
    expect(currentPriceSnapshot()).toMatchObject({
      origin: 'shipped',
      snapshot: { capturedAt: shipped.capturedAt },
    });
  });
});
