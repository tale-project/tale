'use client';

import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import { USAGE_FACETS } from '@/lib/shared/metrics-filter';
import {
  usageCards,
  usageCharts,
  usageTables,
} from '@/lib/shared/metrics-views/usage';

import { MetricCards } from '../components/metric-cards';
import { MetricsBreakdown } from '../components/metrics-breakdown';
import { MetricsChart } from '../components/metrics-chart';
import { MetricsPage, type MetricsPageInput } from '../components/metrics-page';
import {
  readArgsOf,
  useFilteredMetrics,
  useMetricsOptions,
} from '../hooks/queries';
import { useMetricsNames, useMetricsWords } from '../hooks/use-metrics-words';
import { UsageNotes } from './usage-notes';

/** What the organization's AI use adds up to: tokens and what they cost, over
 * time and by whoever and whatever used them. */
export function UsagePage(input: MetricsPageInput) {
  const { organizationId, scope, search, onSearch } = input;
  const { t } = useT('metrics');
  const words = useMetricsWords();
  const usage = useFilteredMetrics(
    'metrics/queries:getUsage',
    readArgsOf(organizationId, scope, USAGE_FACETS),
  );
  const { data } = usage;
  const { data: options } = useMetricsOptions(organizationId, scope);
  const names = useMetricsNames(options);
  const charts = useMemo(
    () => usageCharts(words, data?.series ?? []),
    [words, data],
  );
  const tables = useMemo(
    () => usageTables(words, data, { filter: scope.filter, names }),
    [words, data, scope.filter, names],
  );
  return (
    <MetricsPage
      {...input}
      title={t('groups.usage')}
      facets={USAGE_FACETS}
      reads={[usage]}
      sections={['usage']}
    >
      <MetricCards cols={3} cards={usageCards(words, data)} />
      <MetricsChart
        title={t('usage.chart.title')}
        range={scope.range}
        views={charts}
        search={search}
        onSearch={onSearch}
      />
      <MetricsBreakdown
        title={t('usage.tabs.title')}
        tables={tables}
        isLoading={usage.isLoading}
        search={search}
        onSearch={onSearch}
      />
      {data !== undefined && (
        <UsageNotes organizationId={organizationId} metrics={data} />
      )}
    </MetricsPage>
  );
}
