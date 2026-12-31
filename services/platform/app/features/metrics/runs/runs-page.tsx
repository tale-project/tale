'use client';

import { useMemo, type ReactNode } from 'react';

import { useT } from '@/lib/i18n/client';
import { AGENT_RUN_FACETS } from '@/lib/shared/metrics-filter';
import {
  agentRunCards,
  automationRunCards,
  runCharts,
  runTables,
} from '@/lib/shared/metrics-views/runs';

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

interface RunsPageProps extends MetricsPageInput {
  /** Opens an automation from its row. */
  onOpenAutomation: (name: string) => void;
}

/** How the work done without a person went: the agents' turns, and the
 * automations' runs. */
export function RunsPage({ onOpenAutomation, ...input }: RunsPageProps) {
  const { organizationId, scope, search, onSearch } = input;
  const { t } = useT('metrics');
  const words = useMetricsWords();
  const runs = useFilteredMetrics(
    'metrics/queries:getRuns',
    readArgsOf(organizationId, scope, AGENT_RUN_FACETS),
  );
  const { data } = runs;
  const { data: options } = useMetricsOptions(organizationId, scope);
  const names = useMetricsNames(options);
  const charts = useMemo(() => runCharts(words, data), [words, data]);
  const tables = useMemo(
    () => runTables(words, data, names),
    [words, data, names],
  );
  return (
    <MetricsPage
      {...input}
      title={t('groups.runs')}
      facets={AGENT_RUN_FACETS}
      reads={[runs]}
      sections={['runs']}
    >
      <CardGroup title={t('runs.agents.title')}>
        <MetricCards cards={agentRunCards(words, data?.agents)} />
      </CardGroup>
      {/* Left out where the filter names something an automation's run has
          none of. */}
      {data?.automations !== null && (
        <CardGroup title={t('runs.automations.title')}>
          <MetricCards cards={automationRunCards(words, data?.automations)} />
        </CardGroup>
      )}
      <MetricsChart
        title={t('runs.chart.title')}
        range={scope.range}
        views={charts}
        search={search}
        onSearch={onSearch}
      />
      <MetricsBreakdown
        title={t('runs.tabs.title')}
        tables={tables}
        isLoading={runs.isLoading}
        search={search}
        onSearch={onSearch}
        onOpenAutomation={onOpenAutomation}
      />
    </MetricsPage>
  );
}

function CardGroup({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-foreground text-base font-semibold">{title}</h3>
      {children}
    </section>
  );
}
