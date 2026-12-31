'use node';

/**
 * The prices this process works with: the snapshot that ships with the
 * image, or the newer one the deployment has read from OpenRouter since
 * (`backend/domains/providers/model-prices.ts` hands it over at boot, on a
 * timer and after a refresh). Held in memory, so a price can be asked for inside a
 * booking without a query, and a database that is away costs nobody a price.
 *
 * The shipped vendor catalogs' `pricing` is laid over from here, so a price
 * the vendor changed reaches every reader of a catalog — a chat's cost, a
 * hold before a call, the price pushed to the sandbox gateway — without a
 * new image.
 */

import {
  IMAGE_GENERATION_TAG,
  type ModelCatalogEntry,
  type ModelPricing,
} from '@tale/shared/schemas/providers';

import {
  createPriceBook,
  listedPricing,
  openRouterPricing,
  vendorPricing,
  type PriceBook,
  type PriceSnapshot,
} from '../../../../lib/shared/pricing/price-book';
import {
  loadModelPriceAliases,
  loadPriceSnapshot,
  type LoadSystemConfigOptions,
} from './load_system_config';

/** The shipped provider that IS OpenRouter: what it charged is the figure
 * every other provider's calls are compared with. */
export const OPENROUTER_PROVIDER = 'openrouter';

/** The deployment's own reading, when it has one. */
let refreshed: PriceSnapshot | undefined;

interface BuiltBook {
  snapshot: PriceSnapshot;
  aliases: string;
  book: PriceBook;
}
/** Per system config root: tests load trees of their own. */
const built = new Map<string, BuiltBook>();

/** Work with this reading from now on; `undefined` goes back to the shipped
 * prices. A reading older than the shipped snapshot is kept but not used: an
 * upgrade may bring newer prices than a deployment without a way out ever
 * read. */
export function setRefreshedPrices(snapshot: PriceSnapshot | undefined): void {
  refreshed = snapshot;
}

/** The snapshot in use, and where it came from. */
export function currentPriceSnapshot(
  options: LoadSystemConfigOptions = {},
): { snapshot: PriceSnapshot; origin: 'shipped' | 'refreshed' } | undefined {
  const shipped = loadPriceSnapshot(options);
  if (
    refreshed !== undefined &&
    (shipped === undefined ||
      Date.parse(refreshed.capturedAt) > Date.parse(shipped.capturedAt))
  ) {
    return { snapshot: refreshed, origin: 'refreshed' };
  }
  return shipped === undefined
    ? undefined
    : { snapshot: shipped, origin: 'shipped' };
}

/** The price book over the snapshot in use, or `undefined` when there is
 * none (a tree without a snapshot, before the first reading). */
export function currentPriceBook(
  options: LoadSystemConfigOptions = {},
): PriceBook | undefined {
  const current = currentPriceSnapshot(options);
  if (current === undefined) return undefined;
  const aliases = loadModelPriceAliases(options);
  const aliasKey = [...aliases].join('\n');
  const root = options.root ?? '';
  const known = built.get(root);
  if (known?.snapshot === current.snapshot && known.aliases === aliasKey) {
    return known.book;
  }
  const book = createPriceBook(current.snapshot, aliases);
  built.set(root, { snapshot: current.snapshot, aliases: aliasKey, book });
  return book;
}

/** Whether a model's shipped price is one the price book knows: a price per
 * text token. Image generators price text and image tokens apart, speech
 * models bill by the minute or the character. */
function pricedByToken(entry: ModelCatalogEntry): boolean {
  return (
    !entry.tags.includes(IMAGE_GENERATION_TAG) &&
    entry.tts === undefined &&
    entry.transcription === undefined
  );
}

/**
 * What a shipped catalog entry costs by the price book: OpenRouter's own
 * catalog carries what OpenRouter lists, a vendor's what the vendor charges.
 * `undefined` where the book cannot say, and the shipped price stands.
 */
export function shippedPriceOf(
  book: PriceBook,
  entry: ModelCatalogEntry,
): ModelPricing | undefined {
  if (!pricedByToken(entry)) return undefined;
  return entry.provider === OPENROUTER_PROVIDER
    ? listedPricing(book, entry.id)
    : vendorPricing(book, entry.provider, entry.id);
}

const overlaid = new WeakMap<
  readonly ModelCatalogEntry[],
  { book: PriceBook; entries: readonly ModelCatalogEntry[] }
>();

/** A shipped catalog at the prices in use. The same catalog under the same
 * prices answers the same array, as the loader does. */
export function withCurrentPrices(
  entries: readonly ModelCatalogEntry[],
  options: LoadSystemConfigOptions = {},
): readonly ModelCatalogEntry[] {
  const book = currentPriceBook(options);
  if (book === undefined) return entries;
  const known = overlaid.get(entries);
  if (known?.book === book) return known.entries;
  const priced = entries.map((entry) => {
    const pricing = shippedPriceOf(book, entry);
    return pricing === undefined ? entry : { ...entry, pricing };
  });
  overlaid.set(entries, { book, entries: priced });
  return priced;
}

/** What a model's tokens cost through OpenRouter at the prices in use;
 * `undefined` for a model OpenRouter does not offer, or none at all. */
export function openRouterPriceOf(
  provider: string | undefined,
  model: string | undefined,
): ModelPricing | undefined {
  const book = model === undefined ? undefined : currentPriceBook();
  if (book === undefined || model === undefined) return undefined;
  return openRouterPricing(book, provider, model);
}
