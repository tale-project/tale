/**
 * What a model call's tokens cost — the ONE formula. The usage ledger, the
 * figure stamped on a chat message, every hold taken before a call and the
 * price the same tokens have on OpenRouter all come from here, so no two of
 * them can drift.
 *
 * Counts follow one convention everywhere: `inputTokens` is ALL input and
 * `outputTokens` ALL output. The cache figures are shares of the input, the
 * reasoning figure a share of the output; vendors that count them apart
 * (Anthropic's `input_tokens`, Gemini's `candidatesTokenCount`) are brought
 * to it where their reply is read.
 *
 * Pure: no I/O, no clock.
 */

import type { ModelPricing } from '@tale/shared/schemas/providers';

/** The tokens of one model call, or of several added up. */
export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  /** Prompt-cache hits: the share of `inputTokens` read from the cache. */
  cachedInputTokens?: number;
  /** The share of `inputTokens` the vendor wrote to its cache. */
  cacheWriteInputTokens?: number;
  /** The share of `cacheWriteInputTokens` kept for an hour, which Anthropic
   * prices apart from the five-minute default. */
  cacheWrite1hInputTokens?: number;
  /** Reasoning: a share of `outputTokens`, priced like the rest of it. */
  reasoningTokens?: number;
}

type TokenPrices = Omit<ModelPricing, 'tiers' | 'imageInputCentsPerMillion'>;

/** What each kind of token is charged, with no price left open. */
export type ChargedPrices = Required<TokenPrices>;

/** The prices of a call with this many prompt tokens: the base ones, with
 * whatever the longest tier the prompt reaches changes. */
function pricesForPrompt(
  pricing: ModelPricing,
  promptTokens: number,
): TokenPrices {
  let reached: NonNullable<ModelPricing['tiers']>[number] | undefined;
  for (const tier of pricing.tiers ?? []) {
    if (promptTokens <= tier.abovePromptTokens) continue;
    if (
      reached === undefined ||
      tier.abovePromptTokens > reached.abovePromptTokens
    ) {
      reached = tier;
    }
  }
  if (reached === undefined) return pricing;
  const { abovePromptTokens: _above, ...prices } = reached;
  return { ...pricing, ...prices };
}

/** What a call with this many prompt tokens is charged, kind by kind. A share
 * with no price of its own bills at the input rate; an hour-long write with
 * none bills as an ordinary write. */
export function chargedPrices(
  pricing: ModelPricing,
  promptTokens: number,
): ChargedPrices {
  const prices = pricesForPrompt(pricing, promptTokens);
  const input = prices.inputCentsPerMillion;
  const write = prices.cacheWriteCentsPerMillion ?? input;
  return {
    inputCentsPerMillion: input,
    outputCentsPerMillion: prices.outputCentsPerMillion,
    cacheReadCentsPerMillion: prices.cacheReadCentsPerMillion ?? input,
    cacheWriteCentsPerMillion: write,
    cacheWrite1hCentsPerMillion: prices.cacheWrite1hCentsPerMillion ?? write,
  };
}

/** A count as the formula may use it: a payload that reports a negative or
 * unreadable share must not bill negative tokens. */
function share(value: number | undefined, whole: number): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), whole);
}

function centsAt(tokens: TokenCounts, prices: ChargedPrices): number {
  const cached = share(tokens.cachedInputTokens, tokens.inputTokens);
  const written = share(
    tokens.cacheWriteInputTokens,
    tokens.inputTokens - cached,
  );
  const writtenForAnHour = share(tokens.cacheWrite1hInputTokens, written);
  const cents =
    ((tokens.inputTokens - cached - written) * prices.inputCentsPerMillion +
      cached * prices.cacheReadCentsPerMillion +
      (written - writtenForAnHour) * prices.cacheWriteCentsPerMillion +
      writtenForAnHour * prices.cacheWrite1hCentsPerMillion +
      tokens.outputTokens * prices.outputCentsPerMillion) /
    1_000_000;
  // Rounded to a millionth of a cent: the doubles the rates produce carry
  // binary noise (`0.042601999999999994`) that reached the wire and the
  // ledger alike, and a booked figure means a fixed scale.
  return Math.round(cents * 1e6) / 1e6;
}

/**
 * The cost of ONE call, in fractional cents so a sub-cent call keeps its
 * precision. A long prompt is priced at the tier it reaches. A model without
 * a price costs zero rather than a guessed rate: an under-count is honest
 * where a fabricated figure is not, and the caller that must tell "free"
 * from "unknown" looks at the price itself.
 */
export function tokenCostCents(
  tokens: TokenCounts,
  pricing: ModelPricing | undefined,
): number {
  if (pricing === undefined) return 0;
  return centsAt(tokens, chargedPrices(pricing, tokens.inputTokens));
}

/** One call, with what its provider said it charged for it. */
export interface CallUsage extends TokenCounts {
  /** In US dollars, when the reply reported one (`reported-charge.ts`). */
  chargedUsd?: number;
}

/** Bills each call by itself, in US dollars, and says with the answer how
 * much: routing, fees and discounts are in it, which no price list shows. */
const BILLS_EACH_CALL = 'openrouter';

/**
 * What ONE call cost the organization, in cents. OpenRouter's own charge is
 * the cost. At any other provider it is the call's tokens at the price the
 * provider has here, and a charge the reply reports is taken only where there
 * is no such price: an endpoint may count in credits of its own, or in another
 * currency, and a price somebody set is what they mean to be charged. A
 * reported zero is believed only where no price says otherwise: a gateway that
 * knows no price for a model reports 0 for every call of it.
 */
export function callCostCents(
  call: CallUsage,
  pricing: ModelPricing | undefined,
  provider: string,
): number {
  const priced = tokenCostCents(call, pricing);
  const charged = call.chargedUsd;
  if (charged === undefined || (charged === 0 && priced > 0)) return priced;
  if (pricing !== undefined && provider !== BILLS_EACH_CALL) return priced;
  return Math.round(charged * 100 * 1e6) / 1e6;
}

/** What several calls to one provider cost the organization, each at its own
 * price. */
export function sumCallCostCents(
  calls: readonly CallUsage[],
  pricing: ModelPricing | undefined,
  provider: string,
): number {
  const cents = calls.reduce(
    (sum, call) => sum + callCostCents(call, pricing, provider),
    0,
  );
  return Math.round(cents * 1e6) / 1e6;
}

/**
 * The cost of several calls known only by their sum. No single prompt is
 * known, so no tier applies: the sum of twenty short prompts is not one long
 * one. Price each call with {@link tokenCostCents} wherever it is known.
 */
export function summedTokenCostCents(
  tokens: TokenCounts,
  pricing: ModelPricing | undefined,
): number {
  if (pricing === undefined) return 0;
  return centsAt(tokens, chargedPrices(pricing, 0));
}

/** Two sets of counts added up; a share neither side knows stays unknown. */
export function addTokenCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  const sum: TokenCounts = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  for (const key of [
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'cacheWrite1hInputTokens',
    'reasoningTokens',
  ] as const) {
    if (a[key] !== undefined || b[key] !== undefined) {
      sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
    }
  }
  return sum;
}
