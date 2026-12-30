/**
 * Which prices of a reading are not to be believed.
 *
 * A deployment reads OpenRouter's prices by itself, and they go straight into
 * what a call costs, what it may hold, the gateway's own meter and every cost
 * limit, with nobody looking. One price at zero, or a list in another unit,
 * would let an organization spend without a limit, or stop its work. So a
 * price that moves further than any vendor moves one waits for a person to
 * see it: the model keeps the price it had, and a new version of Tale brings
 * the new one (`bun run prices:update` shows every change it writes).
 *
 * Pure: the snapshots are handed in.
 */

import type { ModelPricing } from '@tale/shared/schemas/providers';

import type { BookedPrice, PriceSnapshot } from './price-book';

/** Further than this, up or down, a price is doubted. The furthest one seen
 * between two readings is a cut to a fifth (2026-12). */
const FURTHEST_MOVE = 10;
/** With more of the known models doubted than this, the list is broken. */
const MOST_DOUBTED = 0.1;

const PRICES = [
  'inputCentsPerMillion',
  'outputCentsPerMillion',
  'cacheReadCentsPerMillion',
  'cacheWriteCentsPerMillion',
  'cacheWrite1hCentsPerMillion',
] as const satisfies readonly (keyof ModelPricing)[];

type Prices = Pick<Partial<ModelPricing>, (typeof PRICES)[number]>;

/** A free model may get any price; a paid one never turns free by itself. */
function tooFar(before: Prices, after: Prices): boolean {
  return PRICES.some((price) => {
    const was = before[price];
    const is = after[price];
    if (was === undefined || is === undefined || was === 0) return false;
    return is > was * FURTHEST_MOVE || is < was / FURTHEST_MOVE;
  });
}

function jumped(before: BookedPrice, after: BookedPrice): boolean {
  return (['pricing', 'vendorPricing', 'listedPricing'] as const).some(
    (kind) => {
      const was = before[kind];
      const is = after[kind];
      if (was === undefined || is === undefined) return false;
      return (
        tooFar(was, is) ||
        (is.tiers ?? []).some((tier) => {
          const same = was.tiers?.find(
            (known) => known.abovePromptTokens === tier.abovePromptTokens,
          );
          return same !== undefined && tooFar(same, tier);
        })
      );
    },
  );
}

/**
 * A reading without the prices to doubt: those models keep the entry
 * `inUse` has. A price close to the one that `shipped` with this version is
 * believed, however far it is from the one in use — that is how a new version
 * brings a price that had been doubted. Throws when too many moved: then the
 * list is broken, and nothing of it is taken.
 */
export function withoutPriceJumps(
  reading: PriceSnapshot,
  inUse: PriceSnapshot,
  shipped?: PriceSnapshot,
): { snapshot: PriceSnapshot; doubted: string[] } {
  const doubted: string[] = [];
  let known = 0;
  const models = Object.fromEntries(
    Object.entries(reading.models).map(([id, price]) => {
      const before = inUse.models[id];
      if (before === undefined) return [id, price];
      known += 1;
      const vouched = shipped?.models[id];
      if (
        !jumped(before, price) ||
        (vouched !== undefined && !jumped(vouched, price))
      ) {
        return [id, price];
      }
      doubted.push(id);
      return [id, before];
    }),
  );
  if (doubted.length > known * MOST_DOUBTED) {
    throw new Error(
      `OpenRouter's list moved ${doubted.length} of ${known} prices more than ${FURTHEST_MOVE} times over; keeping the prices there are`,
    );
  }
  return { snapshot: { ...reading, models }, doubted };
}
