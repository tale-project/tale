import type { Sql } from 'postgres';

import { readOpenRouterPrices } from '../../../lib/shared/pricing/openrouter-prices.ts';
import {
  priceSnapshotSchema,
  type PriceSnapshot,
} from '../../../lib/shared/pricing/price-book.ts';
import { withoutPriceJumps } from '../../../lib/shared/pricing/price-jumps.ts';
import type { UsagePrices } from '../../../lib/shared/usage-metrics.ts';
import { fetchListingPayload } from '../../core/lib/providers/catalog_fetch.ts';
import {
  loadPriceSnapshot,
  loadStaticCatalogs,
} from '../../core/lib/providers/load_system_config.ts';
import {
  currentPriceBook,
  currentPriceSnapshot,
  OPENROUTER_PROVIDER,
  setRefreshedPrices,
} from '../../core/lib/providers/price_overlay.ts';
import { jsonParam } from '../../db/sql.ts';

/**
 * The deployment's model prices between two releases. An image ships the
 * prices of the day it was built; vendors move theirs whenever they like. So a
 * worker reads OpenRouter's public price list once a day, and the reading is
 * kept in `app.model_price_snapshots` and handed to every process
 * (`core/lib/providers/price_overlay.ts`), where it prices chats, holds,
 * agent turns and the "at OpenRouter's prices" figures of the usage page.
 *
 * What goes out is the request for the public list, and for the price pages of
 * the models Tale ships and of the ones whose listed price moved: never which
 * models an organization uses. `MODEL_PRICE_REFRESH=off` puts a deployment
 * that must not call out, or whose readings went wrong, on the prices its
 * image brought, whatever it had read before.
 */

/** A reading younger than this is current. */
export const MODEL_PRICE_MAX_AGE_MS = 24 * 60 * 60_000;
/** After a reading that failed, the next is tried this much later. */
const RETRY_AFTER_MS = 60 * 60_000;
/** Pressing the button again sooner changes nothing. */
const MANUAL_COOLDOWN_MS = 5 * 60_000;
/** How often a process looks whether another one read newer prices. */
const SYNC_INTERVAL_MS = 10 * 60_000;

/** Whether this deployment reads prices from OpenRouter at all. */
export function modelPriceRefreshEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.MODEL_PRICE_REFRESH?.trim().toLowerCase() !== 'off';
}

interface StoredReading {
  capturedAtMs: number | null;
  checkedAtMs: number;
  error: string | null;
}

async function readStored(sql: Sql): Promise<StoredReading | undefined> {
  const [row] = await sql<StoredReading[]>`
    SELECT captured_at_ms::float8 AS "capturedAtMs",
           checked_at_ms::float8 AS "checkedAtMs", error
    FROM app.model_price_snapshots WHERE source = 'openrouter'
  `;
  return row;
}

/** The reading this process works with, by the moment it was made. */
let loadedAtMs: number | null = null;

/** Take over a newer reading another process stored. */
async function syncModelPrices(sql: Sql): Promise<void> {
  const stored = await readStored(sql);
  const capturedAtMs = stored?.capturedAtMs ?? null;
  if (capturedAtMs === null || capturedAtMs === loadedAtMs) return;
  const [row] = await sql<{ snapshot: unknown }[]>`
    SELECT snapshot FROM app.model_price_snapshots WHERE source = 'openrouter'
  `;
  const parsed = priceSnapshotSchema.safeParse(row?.snapshot);
  // Remembered either way: an unreadable one, written by another release,
  // reads no better in ten minutes.
  loadedAtMs = capturedAtMs;
  if (!parsed.success) {
    console.warn(
      '[prices] the stored model prices cannot be read; the shipped ones stay in use:',
      parsed.error.issues[0]?.message,
    );
    return;
  }
  setRefreshedPrices(parsed.data);
}

/**
 * Put the deployment's own prices to work in this process, now and whenever a
 * later reading arrives — or the image's alone, where the reading is switched
 * off. A database that does not answer leaves the prices there are; nothing
 * here fails a boot.
 */
export async function startModelPriceSync(
  sql: Sql,
): Promise<{ stop: () => void }> {
  if (!modelPriceRefreshEnabled()) {
    setRefreshedPrices(undefined);
    loadedAtMs = null;
    return { stop: () => undefined };
  }
  const sync = () =>
    syncModelPrices(sql).catch((error: unknown) => {
      console.warn(
        '[prices] could not look for newer model prices:',
        error instanceof Error ? error.message : error,
      );
    });
  await sync();
  const timer = setInterval(() => void sync(), SYNC_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

/** The shipped models by OpenRouter's name: asked for by name at every
 * reading, since a vendor can move its own price while the listed one, some
 * other host's, stays. A fixed list, so it says nothing about who uses what. */
function shippedModelIds(): Set<string> {
  const book = currentPriceBook();
  const ids = new Set<string>();
  if (book === undefined) return ids;
  for (const [provider, entries] of loadStaticCatalogs()) {
    if (provider === OPENROUTER_PROVIDER) continue;
    for (const entry of entries) {
      const id = book.match(provider, entry.id);
      if (id !== undefined) ids.add(id);
    }
  }
  return ids;
}

async function storeReading(sql: Sql, snapshot: PriceSnapshot): Promise<void> {
  const capturedAtMs = Date.parse(snapshot.capturedAt);
  await sql`
    INSERT INTO app.model_price_snapshots AS stored (
      source, captured_at_ms, snapshot, checked_at_ms, error
    ) VALUES (
      'openrouter', ${capturedAtMs}, ${jsonParam(sql, snapshot)},
      ${capturedAtMs}, NULL
    )
    ON CONFLICT (source) DO UPDATE SET
      captured_at_ms = EXCLUDED.captured_at_ms, snapshot = EXCLUDED.snapshot,
      checked_at_ms = EXCLUDED.checked_at_ms, error = NULL
    WHERE coalesce(stored.captured_at_ms, 0) < EXCLUDED.captured_at_ms
  `;
}

async function storeFailure(
  sql: Sql,
  now: number,
  error: unknown,
): Promise<void> {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).slice(0, 500);
  await sql`
    INSERT INTO app.model_price_snapshots AS stored (
      source, checked_at_ms, error
    ) VALUES ('openrouter', ${now}, ${message})
    ON CONFLICT (source) DO UPDATE SET
      checked_at_ms = greatest(stored.checked_at_ms, EXCLUDED.checked_at_ms),
      error = EXCLUDED.error
  `;
}

export type ModelPriceRefresh =
  /** New prices were read and are in use. */
  | 'refreshed'
  /** The last reading is recent enough. */
  | 'current'
  /** This deployment does not read prices (`MODEL_PRICE_REFRESH=off`). */
  | 'off'
  /** OpenRouter gave no usable answer; the prices there are stay in use. */
  | 'failed';

/** A reading under way in this process: a second caller waits for it. */
let reading: Promise<ModelPriceRefresh> | undefined;

/**
 * Read OpenRouter's prices, when the last reading is a day old — or, for
 * somebody who asked (`manual`), a few minutes. A failure is kept beside the
 * last good reading and logged, never thrown: old prices are still prices.
 */
export async function refreshModelPrices(
  sql: Sql,
  options: { manual?: boolean } = {},
): Promise<ModelPriceRefresh> {
  if (!modelPriceRefreshEnabled()) return 'off';
  reading ??= readAndStore(sql, options.manual === true).finally(() => {
    reading = undefined;
  });
  return reading;
}

async function readAndStore(
  sql: Sql,
  manual: boolean,
): Promise<ModelPriceRefresh> {
  const now = Date.now();
  const stored = await readStored(sql);
  const age = now - (stored?.capturedAtMs ?? 0);
  if (age < (manual ? MANUAL_COOLDOWN_MS : MODEL_PRICE_MAX_AGE_MS)) {
    await syncModelPrices(sql);
    return 'current';
  }
  if (
    !manual &&
    stored?.error != null &&
    now - stored.checkedAtMs < RETRY_AFTER_MS
  ) {
    return 'failed';
  }
  try {
    const previous = currentPriceSnapshot()?.snapshot;
    const { snapshot: read, unanswered } = await readOpenRouterPrices({
      now: new Date(now),
      ...(previous !== undefined ? { previous } : {}),
      askAgain: shippedModelIds(),
      // One attempt when somebody waits for the answer.
      fetchJson: (url) =>
        fetchListingPayload(url, 'openrouter prices', manual ? 1 : 3),
    });
    const { snapshot, doubted } =
      previous === undefined
        ? { snapshot: read, doubted: [] }
        : withoutPriceJumps(read, previous, loadPriceSnapshot());
    if (doubted.length > 0) {
      console.warn(
        `[prices] ${doubted.length} model(s) keep the price they had: the one read moved more than any vendor moves one, and waits for a new version of Tale: ${doubted.join(', ')}`,
      );
    }
    await storeReading(sql, snapshot);
    setRefreshedPrices(snapshot);
    loadedAtMs = Date.parse(snapshot.capturedAt);
    console.log(
      `[prices] read ${Object.keys(snapshot.models).length} model prices from OpenRouter${unanswered.length > 0 ? ` (${unanswered.length} without an answer keep their last price)` : ''}`,
    );
    return 'refreshed';
  } catch (error) {
    console.warn(
      '[prices] could not read model prices from OpenRouter; the ones there are stay in use:',
      error instanceof Error ? error.message : error,
    );
    await storeFailure(sql, now, error);
    return 'failed';
  }
}

/** What the usage page says about the prices its figures come from. */
export async function modelPriceStatus(sql: Sql): Promise<UsagePrices> {
  if (!modelPriceRefreshEnabled()) {
    return {
      capturedAt: loadPriceSnapshot()?.capturedAt ?? null,
      origin: 'shipped',
      failed: false,
      automatic: false,
    };
  }
  const stored = await readStored(sql);
  // Whatever another process read a moment ago is in use here too.
  if (stored?.capturedAtMs != null && stored.capturedAtMs !== loadedAtMs) {
    await syncModelPrices(sql);
  }
  const current = currentPriceSnapshot();
  return {
    capturedAt: current?.snapshot.capturedAt ?? null,
    origin: current?.origin ?? 'shipped',
    failed: stored?.error != null,
    automatic: true,
  };
}
