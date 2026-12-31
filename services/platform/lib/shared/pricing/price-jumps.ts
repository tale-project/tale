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
 * What moves is what a call is CHARGED, so a price that is missing from the
 * reading counts as well: without its price for cached input a model charges
 * every cached token in full, and a list that dropped that one field would
 * make every long conversation several times as dear.
 *
 * Pure: the snapshots are handed in.
 */

import type { ModelPricing } from '@tale/shared/schemas/providers';

import type { BookedPrice, PriceSnapshot } from './price-book';
import { chargedPrices, type ChargedPrices } from './token-cost';

/** A price this many times as dear is doubted, and one that fell further than
 * that. The furthest move seen between two readings is a cut to a fifth
 * (2026-12). Cached input most often sells at a tenth, so a model that loses
 * its price for it is charged ten times as much, which is doubted, and one
 * that is given such a price a tenth, which is believed. */
const FURTHEST_MOVE = 10;
/** Prices are decimals: 0.7 over 0.07 is a little less than ten. */
const ROUNDING = 1e-9;
/** With more of the known models doubted than this, the list is broken. */
const MOST_DOUBTED = 0.1;

const PRICES = [
  'inputCentsPerMillion',
  'outputCentsPerMillion',
  'cacheReadCentsPerMillion',
  'cacheWriteCentsPerMillion',
  'cacheWrite1hCentsPerMillion',
] as const satisfies readonly (keyof ChargedPrices)[];

/** A free model may get any price. */
function tooDear(was: number, is: number): boolean {
  return was > 0 && is / was > FURTHEST_MOVE - ROUNDING;
}

/** A paid model never turns free by itself. */
function tooCheap(was: number, is: number): boolean {
  return was > 0 && is / was < 1 / FURTHEST_MOVE - ROUNDING;
}

/** Whether a prompt of any length would be charged at a price to doubt. */
function doubtful(
  was: ModelPricing,
  is: ModelPricing,
  doubt: (was: ChargedPrices, is: ChargedPrices) => boolean,
): boolean {
  const lengths = [was, is].flatMap((pricing) =>
    (pricing.tiers ?? []).map((tier) => tier.abovePromptTokens + 1),
  );
  return [0, ...lengths].some((promptTokens) =>
    doubt(chargedPrices(was, promptTokens), chargedPrices(is, promptTokens)),
  );
}

function moved(was: ModelPricing, is: ModelPricing): boolean {
  return doubtful(was, is, (before, after) =>
    PRICES.some(
      (price) =>
        tooDear(before[price], after[price]) ||
        tooCheap(before[price], after[price]),
    ),
  );
}

/** By its input and its output alone: a host that sells no cached input asks
 * the full price for it, which can be fifty times the vendor's. */
function farAbove(price: ModelPricing, other: ModelPricing): boolean {
  return doubtful(
    other,
    price,
    (its, own) =>
      tooDear(its.inputCentsPerMillion, own.inputCentsPerMillion) ||
      tooDear(its.outputCentsPerMillion, own.outputCentsPerMillion),
  );
}

/**
 * Whether one of an entry's prices is to be doubted. The vendor's own is
 * written down only where OpenRouter sells below it.
 *
 * The listed price is that of whichever host heads OpenRouter's list that
 * day. Some ask a fifteenth of what the vendor does, and tomorrow another one
 * is there, so it is held against the vendor's price rather than against
 * yesterday's, and doubted only far above it. One far below does little harm:
 * a call through OpenRouter is booked at what OpenRouter says it charged.
 */
function jumped(was: BookedPrice, is: BookedPrice): boolean {
  const listed = is.listedPricing;
  return (
    moved(was.pricing, is.pricing) ||
    moved(was.vendorPricing ?? was.pricing, is.vendorPricing ?? is.pricing) ||
    (listed !== undefined &&
      farAbove(listed, is.pricing) &&
      farAbove(listed, was.listedPricing ?? was.pricing))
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
      `OpenRouter's list moved ${doubted.length} of ${known} prices ${FURTHEST_MOVE} times over or further; keeping the prices there are`,
    );
  }
  return { snapshot: { ...reading, models }, doubted };
}
