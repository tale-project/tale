/**
 * The price book: what each model's tokens cost through OpenRouter, and what
 * the model's own vendor charges for them. One snapshot of it ships with the
 * image (`configs/platform/system/pricing/openrouter.yml`, written by
 * `bun run prices:update`); a running deployment reads newer prices from
 * OpenRouter once a day and lays them over it.
 *
 * It answers two questions:
 *
 *  - what these tokens would have cost through OpenRouter
 *    ({@link openRouterPricing}) — asked of every call the platform books,
 *    whoever served it: a vendor's own API, a gateway, a subscription, a
 *    device's own sign-in;
 *  - what a vendor charges on its own API today ({@link vendorPricing}) —
 *    which keeps the shipped vendor catalogs' prices current.
 *
 * OpenRouter's model list shows ONE price per model, and for an open-weight
 * model that is often another host's: Kimi K3 is listed at a small host's
 * $0.19/$15.90 while Moonshot, its vendor, serves it there at $3/$15. So a
 * model is priced at its own vendor's endpoint wherever the vendor serves it
 * on OpenRouter, and at the listed price only where it does not.
 *
 * Pure: the snapshot is handed in.
 */

import {
  modelPricingSchema,
  type ModelPricing,
} from '@tale/shared/schemas/providers';
import { modelIdMatchKey } from '@tale/shared/utils/model-ref';
import { z } from 'zod/v4';

const bookedPriceSchema = z
  .object({
    /** What OpenRouter charges for the model: from the model's own vendor
     * where it serves it there, else the price OpenRouter lists. */
    pricing: modelPricingSchema,
    /** `pricing` is the vendor's own endpoint's. */
    vendorServed: z.literal(true).optional(),
    /** The vendor's own price, where OpenRouter sells below it. */
    vendorPricing: modelPricingSchema.optional(),
    /** The price OpenRouter's model list shows, where that is not
     * `pricing` — another host's. */
    listedPricing: modelPricingSchema.optional(),
  })
  .strict();
export type BookedPrice = z.infer<typeof bookedPriceSchema>;

/** One reading of OpenRouter's prices, by OpenRouter's model id. */
export const priceSnapshotSchema = z
  .object({
    source: z.literal('openrouter'),
    capturedAt: z.iso.datetime(),
    models: z
      .record(z.string().min(1).max(200), bookedPriceSchema)
      .refine((models) => Object.keys(models).length > 0, {
        message: 'a price snapshot names at least one model',
      }),
  })
  .strict();
export type PriceSnapshot = z.infer<typeof priceSnapshotSchema>;

/** The author OpenRouter files a shipped provider's own models under. A
 * provider that is not here — a gateway, an organization's own endpoint —
 * serves anybody's models, and its ids are matched by name alone. */
const AUTHOR_OF_PROVIDER: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  azure: 'openai',
  deepseek: 'deepseek',
  gemini: 'google',
  moonshot: 'moonshotai',
  openai: 'openai',
  qwen: 'qwen',
  xai: 'x-ai',
  zai: 'z-ai',
};

/** Claude Code marks the window it runs a model with: `claude-opus-5-5[1m]`. */
const WINDOW_MARKER = /\[[0-9a-z]+\]$/i;
/** A vendor's dated release of a model: `claude-haiku-4-5-20251001`,
 * `gpt-5.5-2026-04-12`. */
const DATE_STAMP = /-20\d{2}(?:\d{4}|-\d{2}-\d{2})$/;

export interface PriceBook {
  readonly capturedAtMs: number;
  /** The entry of one OpenRouter model id. */
  get(id: string): BookedPrice | undefined;
  /** OpenRouter's id for the model `provider` calls `modelId`, or
   * `undefined` when OpenRouter does not offer it — or offers two that the
   * name could mean, which is no answer to price by. */
  match(provider: string | undefined, modelId: string): string | undefined;
}

function authorOf(id: string): string {
  return id.slice(0, Math.max(0, id.indexOf('/')));
}

/** The vendor an id names itself: `anthropic/claude-haiku-4.5`, also behind
 * a gateway's own prefix (`openrouter/anthropic/claude-haiku-4.5`). */
function namedAuthor(modelId: string): string | undefined {
  const segments = modelId.split('/');
  return segments.length > 1 ? segments.at(-2)?.toLowerCase() : undefined;
}

/**
 * A price book over one snapshot. `aliases` names OpenRouter's id for a
 * provider's model whose name the two do not share (DeepSeek's
 * `deepseek-flash`), keyed `<provider>/<modelId>`.
 */
export function createPriceBook(
  snapshot: PriceSnapshot,
  aliases: ReadonlyMap<string, string> = new Map(),
): PriceBook {
  const models = new Map(Object.entries(snapshot.models));
  const byKey = new Map<string, string[]>();
  for (const id of models.keys()) {
    const key = modelIdMatchKey(id);
    const named = byKey.get(key);
    if (named === undefined) byKey.set(key, [id]);
    else named.push(id);
  }

  /** The one candidate the call can only mean. */
  const only = (
    candidates: readonly string[],
    authors: readonly (string | undefined)[],
  ): string | undefined => {
    for (const author of authors) {
      if (author === undefined) continue;
      const own = candidates.filter((id) => authorOf(id) === author);
      if (own.length === 1) return own[0];
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  };

  return {
    capturedAtMs: Date.parse(snapshot.capturedAt),
    get: (id) => models.get(id),
    match(provider, modelId) {
      const alias = aliases.get(`${provider ?? ''}/${modelId}`);
      if (alias !== undefined && models.has(alias)) return alias;
      const bare = modelId.trim().replace(WINDOW_MARKER, '');
      if (models.has(bare)) return bare;
      const authors = [
        namedAuthor(bare),
        provider !== undefined ? AUTHOR_OF_PROVIDER[provider] : undefined,
      ];
      // The id as it is first: some of OpenRouter's own ids carry a date.
      for (const spelling of [bare, bare.replace(DATE_STAMP, '')]) {
        const candidates = byKey.get(modelIdMatchKey(spelling));
        if (candidates === undefined) continue;
        const match = only(candidates, authors);
        if (match !== undefined) return match;
      }
      return undefined;
    },
  };
}

/** What the model's tokens cost through OpenRouter; `undefined` for a model
 * OpenRouter does not offer. */
export function openRouterPricing(
  book: PriceBook,
  provider: string | undefined,
  modelId: string,
): ModelPricing | undefined {
  const id = book.match(provider, modelId);
  return id === undefined ? undefined : book.get(id)?.pricing;
}

/** What the model's own vendor charges on its own API; `undefined` where
 * OpenRouter does not show it, because the vendor does not serve the model
 * there. */
export function vendorPricing(
  book: PriceBook,
  provider: string,
  modelId: string,
): ModelPricing | undefined {
  const id = book.match(provider, modelId);
  const price = id === undefined ? undefined : book.get(id);
  if (price?.vendorServed !== true) return undefined;
  // Another author's model served by this provider is not this vendor's.
  if (authorOf(id ?? '') !== AUTHOR_OF_PROVIDER[provider]) return undefined;
  return price.vendorPricing ?? price.pricing;
}

/** The price OpenRouter's own model list shows for one of its ids: what the
 * OpenRouter provider's catalog carries. */
export function listedPricing(
  book: PriceBook,
  openRouterId: string,
): ModelPricing | undefined {
  const price = book.get(openRouterId);
  return price?.listedPricing ?? price?.pricing;
}
