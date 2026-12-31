import { utcDay } from '@tale/ui/metrics/metrics-range';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';

import type { MetricsPageInput } from '../components/metrics-page';
import { metricsScopeOf, type MetricsSearch } from '../metrics-search';

const section = getRouteApi('/dashboard/$id/settings/metrics');

/**
 * What a metrics page needs of its address: the organization, the days and the
 * filter it names, and a way to change them. A change replaces the entry in
 * the history — a page tried with five filters is one step back, not five —
 * but for opening a project, which reads as going somewhere.
 */
export function useMetricsRoute(): MetricsPageInput {
  const { id: organizationId } = section.useParams();
  const search = section.useSearch();
  const navigate = useNavigate();
  const onSearch = useCallback(
    (patch: Partial<MetricsSearch>) => {
      void navigate({
        to: '.',
        search: (previous) => ({ ...previous, ...patch }),
        replace: !('project' in patch),
      });
    },
    [navigate],
  );
  const today = utcDay(Date.now());
  const scope = useMemo(() => metricsScopeOf(search, today), [search, today]);
  return { organizationId, search, onSearch, today, scope };
}
