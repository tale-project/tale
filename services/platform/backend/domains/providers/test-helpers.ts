import type { ModelPricing } from '@tale/shared/schemas/providers';

import type { PriceSnapshot } from '../../../lib/shared/pricing/price-book.ts';

/** One price as OpenRouter writes it: dollars per token, as text, for every
 * kind of token that has a price. */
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

/**
 * OpenRouter's public list as it was when `models` was read from it, but for
 * the ones whose input price `moved` names. Every price is in it: a list that
 * lacks one says that those tokens are charged as plain input.
 */
export function openRouterListing(
  models: PriceSnapshot['models'],
  moved: Readonly<Record<string, number>> = {},
) {
  return {
    data: Object.entries(models).map(([id, price]) => {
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
