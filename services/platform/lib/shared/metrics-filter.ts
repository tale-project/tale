import { z } from 'zod';

import { USAGE_SOURCES, type UsageSource } from './constants/usage.ts';

/**
 * What the metrics are narrowed to, the same for the pages, the PDF report and
 * the API: whose and where the work was (team, project, person), what asked
 * for it (source, agent runtime, agent) and who served it (AI provider,
 * model, billing). Values of one facet widen each other, facets narrow each
 * other: `provider: [openai, anthropic], team: [growth]` is what Growth used
 * of either.
 */
export const METRICS_FACETS = [
  'team',
  'project',
  'person',
  'source',
  'runtime',
  'provider',
  'model',
  'agent',
  'billing',
] as const;

export type MetricsFacet = (typeof METRICS_FACETS)[number];

/** A facet that narrows nothing is absent, never an empty list. */
export type MetricsFilter = Partial<Record<MetricsFacet, readonly string[]>>;

/** How a call was paid for: by its use, or by a plan or a sign-in that costs
 * nothing per call. */
export const USAGE_BILLINGS = ['metered', 'subscription'] as const;

/** The most values one facet takes. */
const MAX_FACET_VALUES = 50;
const MAX_VALUE_LENGTH = 300;

/** The facets that know their values; any other takes what it is given, and a
 * value nothing carries narrows to nothing. */
const KNOWN_VALUES: Partial<Record<MetricsFacet, readonly string[]>> = {
  source: USAGE_SOURCES,
  billing: USAGE_BILLINGS,
};

/** `openai,anthropic` as its values: trimmed, each once, in a steady order so
 * one filter is one address and one cache entry. */
export function splitFacet(value: string): string[] {
  return [
    ...new Set(
      value
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== ''),
    ),
  ].toSorted();
}

/** Why a facet's values cannot be taken, or nothing. */
export function facetProblem(
  facet: MetricsFacet,
  values: readonly string[],
): string | undefined {
  if (values.length > MAX_FACET_VALUES) {
    return `takes at most ${MAX_FACET_VALUES} values`;
  }
  if (values.some((value) => value.length > MAX_VALUE_LENGTH)) {
    return `takes values of at most ${MAX_VALUE_LENGTH} characters`;
  }
  const known = KNOWN_VALUES[facet];
  const stranger =
    known === undefined
      ? undefined
      : values.find((value) => !known.includes(value));
  return stranger === undefined
    ? undefined
    : `"${stranger}" is not one of ${known?.join(', ')}`;
}

/** One facet of a page's address. The router reads a bare `?project=42` as a
 * number; a value the facet does not know is left out, so a link never opens
 * the error page. */
function facetParam(facet: MetricsFacet) {
  return z.coerce
    .string()
    .transform((value) => {
      const known = KNOWN_VALUES[facet];
      const values = splitFacet(value).filter(
        (entry) =>
          entry.length <= MAX_VALUE_LENGTH &&
          (known === undefined || known.includes(entry)),
      );
      return values.slice(0, MAX_FACET_VALUES).join(',') || undefined;
    })
    .optional()
    .catch(undefined);
}

/** The filter in a page's address: each facet as `a,b`. */
export const metricsFilterSearchSchema = z.object({
  team: facetParam('team'),
  project: facetParam('project'),
  person: facetParam('person'),
  source: facetParam('source'),
  runtime: facetParam('runtime'),
  provider: facetParam('provider'),
  model: facetParam('model'),
  agent: facetParam('agent'),
  billing: facetParam('billing'),
} satisfies Record<MetricsFacet, z.ZodType>);

export type MetricsFilterSearch = Partial<
  Record<MetricsFacet, string | undefined>
>;

/** An address's or a request's facets as a filter. */
export function metricsFilterOf(search: MetricsFilterSearch): MetricsFilter {
  const filter: MetricsFilter = {};
  for (const facet of METRICS_FACETS) {
    const values = splitFacet(search[facet] ?? '');
    if (values.length > 0) filter[facet] = values;
  }
  return filter;
}

/** The other way round: what the address, or the request, carries. */
export function metricsFilterParams(
  filter: MetricsFilter,
): Partial<Record<MetricsFacet, string>> {
  const params: Partial<Record<MetricsFacet, string>> = {};
  for (const facet of METRICS_FACETS) {
    const values = filter[facet];
    if (values !== undefined && values.length > 0) {
      params[facet] = splitFacet(values.join(',')).join(',');
    }
  }
  return params;
}

/** The facets of a filter a surface can answer for: chats have no billing,
 * and a task has no provider. */
export function pickFacets(
  filter: MetricsFilter,
  facets: readonly MetricsFacet[],
): MetricsFilter {
  return Object.fromEntries(
    facets.flatMap((facet) => {
      const values = filter[facet];
      return values === undefined || values.length === 0
        ? []
        : [[facet, values]];
    }),
  );
}

/** Whether a filter asks for something `facets` cannot answer. */
export function narrowsBeyond(
  filter: MetricsFilter,
  facets: readonly MetricsFacet[],
): boolean {
  return METRICS_FACETS.some(
    (facet) => !facets.includes(facet) && (filter[facet]?.length ?? 0) > 0,
  );
}

/** One choice of a facet, with the name a person knows it by. */
export interface MetricsOption {
  value: string;
  label: string;
}

/**
 * What the facets offer for a range: every team and project there is, and of
 * the rest what was used in it. A source and a billing are named by the page,
 * in the reader's language.
 */
export interface MetricsOptions {
  team: MetricsOption[];
  project: MetricsOption[];
  person: MetricsOption[];
  source: UsageSource[];
  runtime: MetricsOption[];
  provider: MetricsOption[];
  model: MetricsOption[];
  agent: MetricsOption[];
}

/** What each part of the metrics can be narrowed by. */
export const USAGE_FACETS = METRICS_FACETS;
export const CHAT_FACETS = [
  'team',
  'project',
  'person',
  'provider',
  'model',
  'agent',
] as const satisfies readonly MetricsFacet[];
export const AGENT_RUN_FACETS = [
  'team',
  'project',
  'person',
  'runtime',
  'provider',
  'model',
  'agent',
] as const satisfies readonly MetricsFacet[];
export const AUTOMATION_RUN_FACETS = [
  'team',
  'project',
  'person',
  'agent',
] as const satisfies readonly MetricsFacet[];
export const PROJECT_FACETS = [
  'project',
] as const satisfies readonly MetricsFacet[];
