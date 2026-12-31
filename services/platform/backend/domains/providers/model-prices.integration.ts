/**
 * The deployment's own model prices on a real Postgres: what a reading, a
 * failed one and two readings at once leave in the one row, and that a
 * process prices with what it finds there. OpenRouter is a stub that answers
 * with the list the image shipped, one price of it moved.
 */

import type { Sql } from 'postgres';

import { loadPriceSnapshot } from '../../core/lib/providers/load_system_config.ts';
import {
  openRouterPriceOf,
  setRefreshedPrices,
} from '../../core/lib/providers/price_overlay.ts';
import {
  modelPriceStatus,
  refreshModelPrices,
  startModelPriceSync,
} from './model-prices.ts';
import { openRouterListing } from './test-helpers.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export async function checkModelPriceRefresh(
  sql: Sql,
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const shipped = loadPriceSnapshot()?.models ?? {};
  const moved =
    Object.keys(shipped).find((id) => id.startsWith('anthropic/')) ?? '';
  const price = () => openRouterPriceOf(undefined, moved)?.inputCentsPerMillion;
  const before = price();
  /** What the stub says it costs now. */
  const dearer = 2 * (before ?? 0);

  const switchedBefore = process.env.MODEL_PRICE_REFRESH;
  const realFetch = globalThis.fetch;
  let answers = false;
  /** A field the list has dropped, by OpenRouter's name for it. */
  let dropped: string | undefined;
  /** Runs while the list is being read, as another process would. */
  let meanwhile: (() => Promise<unknown>) | undefined;
  const openRouter = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.startsWith('https://openrouter.ai/api/v1/models')) {
      return realFetch(input, init);
    }
    if (!answers) return new Response('busy', { status: 503 });
    if (url.endsWith('/endpoints')) {
      return Response.json({ data: { endpoints: [] } });
    }
    if (url.includes('output_modalities=embeddings')) {
      return Response.json({ data: [] });
    }
    await meanwhile?.();
    return new Response(
      JSON.stringify(
        openRouterListing(shipped, { [moved]: dearer }),
        (key, value: unknown) => (key === dropped ? undefined : value),
      ),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const row = async () => {
    const [stored] = await sql<
      {
        capturedAtMs: number | null;
        kind: string | null;
        input: number | null;
        error: string | null;
      }[]
    >`
      SELECT captured_at_ms::float8 AS "capturedAtMs",
             jsonb_typeof(snapshot) AS "kind",
             (snapshot #>> ${['models', moved, 'pricing', 'inputCentsPerMillion']}::text[])::float8
               AS "input",
             error
      FROM app.model_price_snapshots WHERE source = 'openrouter'
    `;
    return stored;
  };
  /** The last reading, moved back past the wait before the next. */
  const age = () => sql`
    UPDATE app.model_price_snapshots
    SET captured_at_ms = captured_at_ms - ${DAY}
  `;

  await sql`DELETE FROM app.model_price_snapshots`;
  globalThis.fetch = Object.assign(openRouter, {
    preconnect: realFetch.preconnect,
  });
  try {
    const failedFirst = await refreshModelPrices(sql, { manual: true });
    const none = await row();
    const statusNone = await modelPriceStatus(sql);
    record(
      'model prices: a first reading that fails is kept as one, and the shipped prices stay in use [PROV-R7]',
      failedFirst === 'failed' &&
        none?.capturedAtMs === null &&
        none.kind === null &&
        none.error?.includes('503') === true &&
        statusNone.failed &&
        statusNone.origin === 'shipped' &&
        before !== undefined &&
        price() === before,
      JSON.stringify({ failedFirst, none, statusNone, before }),
    );

    answers = true;
    const read = await refreshModelPrices(sql, { manual: true });
    const first = await row();
    const statusRead = await modelPriceStatus(sql);
    record(
      'model prices: a reading is kept whole and prices calls from then on [PROV-R7]',
      read === 'refreshed' &&
        first?.kind === 'object' &&
        first.input === dearer &&
        first.error === null &&
        price() === dearer &&
        !statusRead.failed &&
        statusRead.origin === 'refreshed' &&
        statusRead.capturedAt ===
          new Date(first.capturedAtMs ?? 0).toISOString(),
      JSON.stringify({ read, first, statusRead, price: price() }),
    );

    answers = false;
    await age();
    const failedLater = await refreshModelPrices(sql, { manual: true });
    const kept = await row();
    record(
      'model prices: a later reading that fails leaves the last good one in use [PROV-R7]',
      failedLater === 'failed' &&
        kept?.capturedAtMs === (first?.capturedAtMs ?? 0) - DAY &&
        kept.input === dearer &&
        kept.error !== null &&
        price() === dearer &&
        (await modelPriceStatus(sql)).failed,
      JSON.stringify({ failedLater, kept, price: price() }),
    );

    answers = true;
    dropped = 'input_cache_read';
    const refused = await refreshModelPrices(sql, { manual: true });
    dropped = undefined;
    const keptAgain = await row();
    record(
      'model prices: a list without its prices for cached input is not believed, and the last good one stays in use [PROV-R7]',
      refused === 'failed' &&
        keptAgain?.capturedAtMs === kept?.capturedAtMs &&
        keptAgain?.input === dearer &&
        /moved \d+ of \d+ prices/.test(keptAgain.error ?? '') &&
        price() === dearer,
      JSON.stringify({ refused, keptAgain, price: price() }),
    );

    // Another process stores a reading an hour newer while this one reads.
    const newer = Date.now() + HOUR;
    meanwhile = () => sql`
      UPDATE app.model_price_snapshots
      SET captured_at_ms = ${newer}, error = NULL,
          snapshot = jsonb_set(
            snapshot,
            ${['models', moved, 'pricing', 'inputCentsPerMillion']}::text[],
            '777')
    `;
    await refreshModelPrices(sql, { manual: true });
    const raced = await row();
    const sync = await startModelPriceSync(sql);
    sync.stop();
    record(
      'model prices: the newer of two readings stays, and every process takes it over [PROV-R7]',
      raced?.capturedAtMs === newer && raced.input === 777 && price() === 777,
      JSON.stringify({ raced, newer, price: price() }),
    );

    // Switched off, a deployment is back on what its image brought.
    process.env.MODEL_PRICE_REFRESH = 'off';
    (await startModelPriceSync(sql)).stop();
    const statusOff = await modelPriceStatus(sql);
    record(
      'model prices: switched off, the shipped prices are in use, whatever was read before',
      price() === before && statusOff.origin === 'shipped',
      JSON.stringify({ price: price(), before, statusOff }),
    );
  } finally {
    globalThis.fetch = realFetch;
    if (switchedBefore === undefined) delete process.env.MODEL_PRICE_REFRESH;
    else process.env.MODEL_PRICE_REFRESH = switchedBefore;
    await sql`DELETE FROM app.model_price_snapshots`;
    setRefreshedPrices(undefined);
  }
}
