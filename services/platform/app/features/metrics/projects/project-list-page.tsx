'use client';

import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import { PROJECT_FACETS } from '@/lib/shared/metrics-filter';
import {
  deliveryCards,
  deliveryChart,
  projectTable,
} from '@/lib/shared/metrics-views/projects';

import { BreakdownTable } from '../components/breakdown-table';
import { MetricCards } from '../components/metric-cards';
import { MetricsChart } from '../components/metrics-chart';
import { MetricsPage, type MetricsPageInput } from '../components/metrics-page';
import { useProjectListMetrics } from '../hooks/queries';
import { useMetricsWords } from '../hooks/use-metrics-words';

/** Every project side by side: what was finished, how fast, by whom, and what
 * it used of AI. A row opens the project's own figures. */
export function ProjectListPage({
  arriving,
  ...input
}: MetricsPageInput & { arriving: boolean }) {
  const { organizationId, scope, search, onSearch } = input;
  const { t } = useT('metrics');
  const words = useMetricsWords();
  const projects = useProjectListMetrics(organizationId, scope);
  const { data } = projects;
  const chart = useMemo(
    () => deliveryChart(words, data?.series ?? []),
    [words, data],
  );
  const table = useMemo(() => projectTable(words, data), [words, data]);
  return (
    <MetricsPage
      {...input}
      title={t('groups.projects')}
      facets={PROJECT_FACETS}
      reads={[projects]}
      sections={['projects']}
      arriving={arriving}
    >
      <MetricCards
        cards={deliveryCards(words, data?.summary, data?.previous)}
      />
      <MetricsChart
        title={t('projects.chart.title')}
        range={scope.range}
        views={[chart]}
        search={search}
        onSearch={onSearch}
      />
      <section className="flex min-w-0 flex-col gap-3">
        <h3 className="text-foreground text-base font-semibold">
          {table.label}
        </h3>
        <BreakdownTable
          table={table}
          isLoading={projects.isLoading}
          onSearch={onSearch}
        />
      </section>
    </MetricsPage>
  );
}
