import {
  elapsedRange,
  metricsRangeSearchSchema,
  previousRange,
  resolveMetricsRange,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import { z } from 'zod';

import {
  METRICS_FACETS,
  metricsFilterOf,
  metricsFilterSearchSchema,
  type MetricsFilter,
} from '@/lib/shared/metrics-filter';

/**
 * What the address of a metrics page carries. The days and the filter are the
 * same on every page and stay as the reader moves between them; `show`, `by`
 * and `bars` are the open page's own: what its chart shows, what its table is
 * broken down by, and how many days a bar holds.
 */
export const metricsSearchSchema = z.object({
  ...metricsRangeSearchSchema.shape,
  ...metricsFilterSearchSchema.shape,
  show: z.coerce.string().max(40).optional().catch(undefined),
  by: z.coerce.string().max(40).optional().catch(undefined),
  bars: z.enum(['day', 'week', 'month']).optional().catch(undefined),
});

export type MetricsSearch = z.infer<typeof metricsSearchSchema>;

/** What a link to another metrics page takes along. */
export const SHARED_SEARCH = [
  'period',
  'from',
  'to',
  ...METRICS_FACETS,
] as const satisfies readonly (keyof MetricsSearch)[];

export interface MetricsScope {
  range: MetricsRange;
  previous: MetricsRange;
  filter: MetricsFilter;
}

/** The days and the filter an address names, on a given day. */
export function metricsScopeOf(
  search: MetricsSearch,
  today: string,
): MetricsScope {
  const range = elapsedRange(resolveMetricsRange(search, today), today);
  return {
    range,
    previous: previousRange(range),
    filter: metricsFilterOf(search),
  };
}

/** One of a page's own choices, or its first when the address names none of
 * them. */
export function choiceOf<Choice extends string>(
  value: string | undefined,
  choices: readonly [Choice, ...Choice[]],
): Choice {
  return choices.find((choice) => choice === value) ?? choices[0];
}
