import { utcDay } from '@tale/ui/metrics/metrics-range';

import { ensureOrgSettingsQuery } from '@/app/lib/loader-preload';
import type { RouterContext } from '@/app/router';
import {
  AGENT_RUN_FACETS,
  CHAT_FACETS,
  PROJECT_FACETS,
  USAGE_FACETS,
} from '@/lib/shared/metrics-filter';

import type { ReportSection } from './download-report';
import { readArgsOf } from './hooks/queries';
import { metricsScopeOf, type MetricsSearch } from './metrics-search';

/**
 * Start the reads a page will make, with the days and the filter its address
 * names, so a visit paints its figures instead of its skeleton. The database
 * adds them up and answers within the transition; a failure is the page's to
 * show, never the transition's.
 */
export async function warmMetrics(
  context: RouterContext,
  organizationId: string,
  search: MetricsSearch,
  pages: readonly ReportSection[],
): Promise<void> {
  const scope = metricsScopeOf(search, utcDay(Date.now()));
  const reads: Record<ReportSection, () => Promise<unknown>> = {
    usage: () =>
      ensureOrgSettingsQuery(
        context,
        organizationId,
        'metrics/queries:getUsage',
        readArgsOf(organizationId, scope, USAGE_FACETS),
      ),
    chats: () =>
      ensureOrgSettingsQuery(
        context,
        organizationId,
        'metrics/queries:getChats',
        readArgsOf(organizationId, scope, CHAT_FACETS),
      ),
    runs: () =>
      ensureOrgSettingsQuery(
        context,
        organizationId,
        'metrics/queries:getRuns',
        readArgsOf(organizationId, scope, AGENT_RUN_FACETS),
      ),
    projects: () => {
      const [projectId, ...others] = scope.filter.project ?? [];
      return projectId !== undefined && others.length === 0
        ? ensureOrgSettingsQuery(
            context,
            organizationId,
            'metrics/queries:getProject',
            { organizationId, projectId, ...scope.range },
          )
        : ensureOrgSettingsQuery(
            context,
            organizationId,
            'metrics/queries:getProjects',
            readArgsOf(organizationId, scope, PROJECT_FACETS),
          );
    },
  };
  const settle = (read: Promise<unknown>, what: string) =>
    read.catch((error: unknown) => {
      console.warn(`Failed to preload the ${what}`, error);
    });
  await Promise.all([
    ...pages.map((page) => settle(reads[page](), `${page} metrics`)),
    settle(
      ensureOrgSettingsQuery(
        context,
        organizationId,
        'metrics/queries:getOptions',
        { organizationId, ...scope.range },
      ),
      'choices of the metrics filter',
    ),
  ]);
}
