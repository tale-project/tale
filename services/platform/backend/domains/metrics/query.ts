import {
  elapsedRange,
  isMetricsRange,
  MAX_METRICS_RANGE_DAYS,
  resolveMetricsRange,
  utcDay,
  type MetricsRange,
} from '@tale/ui/metrics/metrics-range';
import type { Context } from 'hono';

import {
  facetProblem,
  METRICS_FACETS,
  metricsFilterOf,
  splitFacet,
  type MetricsFacet,
  type MetricsFilter,
} from '../../../lib/shared/metrics-filter.ts';
import type { MetricsQuery } from './scope.ts';

/** The parts a report may have, in its order. */
export const REPORT_SECTIONS = ['usage', 'chats', 'runs', 'projects'] as const;

export type ReportSection = (typeof REPORT_SECTIONS)[number];

export interface ReportQuery {
  range: MetricsRange;
  filter: MetricsFilter;
  sections: ReportSection[];
  locale: string;
}

/** One thing wrong with a request's query. */
export interface QueryIssue {
  path: string;
  message: string;
}

/**
 * The days a request asks for: both ends, or the last 30 days without either.
 * What lies ahead is cut off (`elapsedRange`), so a report on the running
 * month may name its last day.
 */
export function readRange(
  params: { from?: string | undefined; to?: string | undefined },
  now: number = Date.now(),
): MetricsRange | QueryIssue {
  const today = utcDay(now);
  const { from, to } = params;
  if (from === undefined && to === undefined) {
    return resolveMetricsRange({}, today);
  }
  if (from === undefined || to === undefined) {
    return {
      path: from === undefined ? 'from' : 'to',
      message: 'is needed: a range has both a first and a last day',
    };
  }
  if (!isMetricsRange({ from, to })) {
    return {
      path: 'to',
      message: `must be a day (YYYY-MM-DD) on or after \`from\`, at most ${MAX_METRICS_RANGE_DAYS} days in all`,
    };
  }
  return elapsedRange({ from, to }, today);
}

/** What a request narrows the metrics to, or what is wrong with it. */
export function readFilter(
  params: Partial<Record<MetricsFacet, string | undefined>>,
): MetricsFilter | QueryIssue {
  for (const facet of METRICS_FACETS) {
    const problem = facetProblem(facet, splitFacet(params[facet] ?? ''));
    if (problem !== undefined) return { path: facet, message: problem };
  }
  return metricsFilterOf(params);
}

export function isIssue(value: object): value is QueryIssue {
  return 'message' in value && 'path' in value;
}

function refuse(c: Context, issue: QueryIssue): Response {
  return c.json(
    {
      error: 'INVALID_QUERY',
      message: `"${issue.path}" ${issue.message}`,
      issues: [issue],
    },
    400,
  );
}

/** The query of one metrics page, or the refusal to answer. */
export function readPageQuery(
  c: Context,
): (MetricsQuery & { filter: MetricsFilter }) | Response {
  const range = readRange({ from: c.req.query('from'), to: c.req.query('to') });
  if (isIssue(range)) return refuse(c, range);
  const filter = readFilter(
    Object.fromEntries(
      METRICS_FACETS.map((facet) => [facet, c.req.query(facet)]),
    ),
  );
  if (isIssue(filter)) return refuse(c, filter);
  return { range, filter };
}

/** Which parts of the report were asked for: all of them unless named. */
export function readSections(
  value: string | undefined,
): ReportSection[] | QueryIssue {
  if (value === undefined) return [...REPORT_SECTIONS];
  const asked = splitFacet(value);
  const stranger = asked.find(
    (name) => !REPORT_SECTIONS.some((section) => section === name),
  );
  if (stranger !== undefined || asked.length === 0) {
    return {
      path: 'sections',
      message: `takes one or more of ${REPORT_SECTIONS.join(', ')}`,
    };
  }
  return REPORT_SECTIONS.filter((section) => asked.includes(section));
}

/** The query of the app's report, or the refusal to answer. */
export function readReportQuery(c: Context): ReportQuery | Response {
  const query = readPageQuery(c);
  if (query instanceof Response) return query;
  const sections = readSections(c.req.query('sections'));
  if (!Array.isArray(sections)) return refuse(c, sections);
  return { ...query, sections, locale: c.req.query('locale') ?? 'en' };
}
