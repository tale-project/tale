/**
 * `metrics` — what the metrics pages read: one entry per page, each for whole
 * UTC days and narrowed by the same facets. The answers are the shapes the
 * backend folds, declared once in `lib/shared/*-metrics.ts` for the server,
 * the pages and the PDF report; the rows in `../metrics.ts` serve them.
 */

import type { ChatMetrics } from '@/lib/shared/chat-metrics';
import type { MetricsFacet, MetricsOptions } from '@/lib/shared/metrics-filter';
import type {
  ProjectListMetrics,
  ProjectMetrics,
} from '@/lib/shared/project-metrics';
import type { RunMetrics } from '@/lib/shared/run-metrics';
import type { UsageReportResponse } from '@/lib/shared/usage-metrics';

/** Whole UTC days, both ends included. */
export type MetricsDays = {
  organizationId: string;
  from: string;
  to: string;
};

/** The days and what they are narrowed to: each facet's values as `a,b`. */
export type MetricsReadArgs = MetricsDays &
  Partial<Record<MetricsFacet, string>>;

export interface MetricsContract {
  'metrics/queries:getUsage': {
    kind: 'query';
    args: MetricsReadArgs;
    returns: UsageReportResponse;
  };
  'metrics/queries:getChats': {
    kind: 'query';
    args: MetricsReadArgs;
    returns: ChatMetrics;
  };
  'metrics/queries:getRuns': {
    kind: 'query';
    args: MetricsReadArgs;
    returns: RunMetrics;
  };
  'metrics/queries:getProjects': {
    kind: 'query';
    args: MetricsReadArgs;
    returns: ProjectListMetrics;
  };
  'metrics/queries:getProject': {
    kind: 'query';
    args: MetricsDays & { projectId: string };
    returns: ProjectMetrics;
  };
  'metrics/queries:getOptions': {
    kind: 'query';
    args: MetricsDays;
    returns: MetricsOptions;
  };
}
