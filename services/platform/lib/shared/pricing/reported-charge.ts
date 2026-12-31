/**
 * What a provider says a reply cost, read off the reply's `usage`. OpenRouter
 * reports the amount it billed with every answer, and a gateway that prices
 * its calls (Bifrost) relays one. Which word is the cost is decided where the
 * call is priced (`callCostCents` in `token-cost.ts`).
 */

import { isRecord } from '../../utils/type-utils';

function usd(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * The charge in US dollars: `usage.cost`, a number as OpenRouter writes it,
 * or an object whose `total_cost` is the charge, as Bifrost relays it
 * (`{"total_cost": 0.039}`, 2026-11-03). With the organization's own key at
 * OpenRouter (`is_byok`) the cost is only OpenRouter's fee, and what the
 * vendor charges that key stands beside it; the call cost both.
 */
export function reportedChargeUsd(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  const cost = usd(isRecord(usage.cost) ? usage.cost.total_cost : usage.cost);
  if (cost === undefined || usage.is_byok !== true) return cost;
  const details = isRecord(usage.cost_details) ? usage.cost_details : {};
  return cost + (usd(details.upstream_inference_cost) ?? 0);
}
