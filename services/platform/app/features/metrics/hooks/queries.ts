import type { UseQueryResult } from '@tanstack/react-query';

import { useBackendQuery } from '@/app/hooks/use-backend-query';
import type { ArgsOf, ReturnsOf } from '@/app/lib/backend/contract';
import type { MetricsReadArgs } from '@/app/lib/backend/contract/metrics';
import {
  metricsFilterParams,
  pickFacets,
  PROJECT_FACETS,
  type MetricsFacet,
} from '@/lib/shared/metrics-filter';

import type { MetricsScope } from '../metrics-search';

/** The reads a metrics page may ask for the days and the filter it shows. */
type FilteredRead =
  | 'metrics/queries:getUsage'
  | 'metrics/queries:getChats'
  | 'metrics/queries:getRuns';

/** What a read is asked for: the days, and the part of the filter it can
 * answer for. */
export function readArgsOf(
  organizationId: string,
  scope: Pick<MetricsScope, 'range' | 'filter'>,
  facets: readonly MetricsFacet[],
): MetricsReadArgs {
  return {
    organizationId,
    ...scope.range,
    ...metricsFilterParams(pickFacets(scope.filter, facets)),
  };
}

/**
 * One page's figures. While other days or another filter are being read, the
 * figures shown stay — the result says they are a placeholder — so a page
 * changes in place instead of falling back to its skeleton.
 */
export function useFilteredMetrics<Name extends FilteredRead>(
  name: Name,
  args: MetricsReadArgs,
): UseQueryResult<ReturnsOf<Name>> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the three reads take the very same arguments
  return useBackendQuery(name, args as ArgsOf<Name>, {
    placeholderData: (previous) => previous,
  });
}

export function useProjectListMetrics(
  organizationId: string,
  scope: Pick<MetricsScope, 'range' | 'filter'>,
) {
  return useBackendQuery(
    'metrics/queries:getProjects',
    readArgsOf(organizationId, scope, PROJECT_FACETS),
    { placeholderData: (previous) => previous },
  );
}

export function useProjectMetrics(
  organizationId: string,
  projectId: string,
  { range }: Pick<MetricsScope, 'range'>,
) {
  return useBackendQuery(
    'metrics/queries:getProject',
    { organizationId, projectId, ...range },
    {
      // Another project's figures are no stand-in for this one's.
      placeholderData: (previous) =>
        previous?.project.id === projectId ? previous : undefined,
    },
  );
}

export function useMetricsOptions(
  organizationId: string,
  { range }: Pick<MetricsScope, 'range'>,
) {
  return useBackendQuery(
    'metrics/queries:getOptions',
    { organizationId, ...range },
    { placeholderData: (previous) => previous },
  );
}
