/**
 * Reads OpenRouter's public prices into a {@link PriceSnapshot}: the model
 * list for every model's listed price, and a model's own endpoint list for
 * what its vendor charges there (`price-book.ts` says why both are needed).
 * The one reader behind `bun run prices:update`, which writes the snapshot
 * that ships, and the daily refresh of a running deployment.
 *
 * Only public data is read, and nothing is sent but the model ids in the
 * request paths. The transport is the caller's.
 */

import type { ModelPricing } from '@tale/shared/schemas/providers';

import { isRecord } from '../../utils/type-utils';
import { readTokenPricing } from '../providers/catalog_normalize';
import type { BookedPrice, PriceSnapshot } from './price-book';

const MODELS_URL = 'https://openrouter.ai/api/v1/models';
/** The default list leaves embedding models out. */
const EMBEDDINGS_URL = `${MODELS_URL}?output_modalities=embeddings`;

/** The endpoint provider that is the model author itself, where OpenRouter
 * does not name the two alike. */
const VENDOR_ENDPOINT: Readonly<Record<string, string>> = {
  google: 'google-ai-studio',
  mistralai: 'mistral',
  qwen: 'alibaba',
  'x-ai': 'xai',
};

/** Endpoint lists asked for at once. */
const CONCURRENCY = 6;
/** Fewer priced models than this is a broken answer, not a price list. */
const MIN_MODELS = 50;

/** An id that names a model's ordinary service: not a variant
 * (`…:free`, `…:batch`) and not a moving alias (`~anthropic/…-latest`). */
function isPlainId(id: string): boolean {
  return !id.includes(':') && !id.startsWith('~') && id.includes('/');
}

function rowsOf(payload: unknown): Record<string, unknown>[] {
  const data = isRecord(payload) ? payload.data : undefined;
  return Array.isArray(data) ? data.filter(isRecord) : [];
}

/** Every plain model of a model list with a price per token, by id. */
export function readListedPrices(payload: unknown): Map<string, ModelPricing> {
  const prices = new Map<string, ModelPricing>();
  for (const row of rowsOf(payload)) {
    if (typeof row.id !== 'string' || !isPlainId(row.id)) continue;
    const pricing = readTokenPricing(row.pricing);
    if (pricing !== undefined) prices.set(row.id, pricing);
  }
  return prices;
}

/** A price raised back to what it was before a discount. */
function beforeDiscount(pricing: ModelPricing, discount: number): ModelPricing {
  const raise = <T extends object>(prices: T): T => ({
    ...prices,
    ...Object.fromEntries(
      Object.entries(prices).flatMap(([key, value]) =>
        key.endsWith('CentsPerMillion') && typeof value === 'number'
          ? [[key, Math.round((value / (1 - discount)) * 1e6) / 1e6]]
          : [],
      ),
    ),
  });
  return {
    ...raise(pricing),
    ...(pricing.tiers !== undefined ? { tiers: pricing.tiers.map(raise) } : {}),
  };
}

/** What the vendor of `modelId` charges on OpenRouter, and — where
 * OpenRouter sells below it — its own price. `undefined` when the vendor
 * does not serve the model there. */
export function readVendorPrice(
  payload: unknown,
  modelId: string,
): Pick<BookedPrice, 'pricing' | 'vendorPricing'> | undefined {
  const author = modelId.slice(0, modelId.indexOf('/'));
  const vendor = VENDOR_ENDPOINT[author] ?? author;
  const data = isRecord(payload) ? payload.data : undefined;
  const endpoints = isRecord(data) ? data.endpoints : undefined;
  if (!Array.isArray(endpoints)) return undefined;
  const own = endpoints
    .filter(isRecord)
    .filter(
      (endpoint) =>
        typeof endpoint.tag === 'string' &&
        endpoint.tag.split('/')[0] === vendor &&
        // Flex, priority and the like are sold at prices of their own.
        (endpoint.service_tier === null || endpoint.service_tier === undefined),
    )
    // A tag names the provider, then what sets the endpoint apart — a
    // region, a retention promise. The shortest is the ordinary one.
    .toSorted((a, b) => String(a.tag).length - String(b.tag).length);
  for (const endpoint of own) {
    const pricing = readTokenPricing(endpoint.pricing);
    if (pricing === undefined) continue;
    const raw = isRecord(endpoint.pricing)
      ? Number(endpoint.pricing.discount)
      : Number.NaN;
    return raw > 0 && raw < 1
      ? { pricing, vendorPricing: beforeDiscount(pricing, raw) }
      : { pricing };
  }
  return undefined;
}

function samePricing(a: ModelPricing, b: ModelPricing): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function booked(
  listed: ModelPricing,
  vendor: Pick<BookedPrice, 'pricing' | 'vendorPricing'> | undefined,
): BookedPrice {
  if (vendor === undefined) return { pricing: listed };
  return {
    ...vendor,
    vendorServed: true,
    ...(samePricing(vendor.pricing, listed) ? {} : { listedPricing: listed }),
  };
}

export interface PriceReading {
  snapshot: PriceSnapshot;
  /** Models whose endpoint list did not answer: they keep the price the
   * previous snapshot had, or take the listed one. */
  unanswered: string[];
}

/**
 * Read OpenRouter's prices now. With a `previous` snapshot, a model whose
 * listed price did not move keeps its entry without a request of its own —
 * except the ones in `askAgain`, whose vendor may have moved alone — and a
 * model OpenRouter no longer lists keeps its last price, since calls booked
 * on it may still be read. Throws when the list is not a price list.
 */
export async function readOpenRouterPrices(options: {
  fetchJson: (url: string) => Promise<unknown>;
  now: Date;
  previous?: PriceSnapshot;
  askAgain?: ReadonlySet<string>;
}): Promise<PriceReading> {
  const [models, embeddings] = await Promise.all([
    options.fetchJson(MODELS_URL),
    options.fetchJson(EMBEDDINGS_URL),
  ]);
  const listed = new Map([
    ...readListedPrices(embeddings),
    ...readListedPrices(models),
  ]);
  const known = options.previous?.models ?? {};
  if (listed.size < MIN_MODELS) {
    throw new Error(
      `OpenRouter's model list named ${listed.size} priced models; keeping the prices there are`,
    );
  }

  const prices = new Map<string, BookedPrice>(Object.entries(known));
  const unanswered: string[] = [];
  const toAsk: [string, ModelPricing][] = [];
  for (const [id, price] of listed) {
    const before = known[id];
    const moved =
      before === undefined ||
      !samePricing(before.listedPricing ?? before.pricing, price);
    if (moved || options.askAgain?.has(id) === true) toAsk.push([id, price]);
  }
  const queue = toAsk.values();
  const worker = async (): Promise<void> => {
    for (const [id, price] of queue) {
      try {
        const endpoints = await options.fetchJson(
          `${MODELS_URL}/${id.split('/').map(encodeURIComponent).join('/')}/endpoints`,
        );
        prices.set(id, booked(price, readVendorPrice(endpoints, id)));
      } catch (error) {
        console.warn(
          `[prices] OpenRouter did not answer for the endpoints of ${id}:`,
          error instanceof Error ? error.message : error,
        );
        unanswered.push(id);
        if (known[id] === undefined) prices.set(id, { pricing: price });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return {
    snapshot: {
      source: 'openrouter',
      capturedAt: options.now.toISOString(),
      models: Object.fromEntries(
        [...prices].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
    },
    unanswered,
  };
}
