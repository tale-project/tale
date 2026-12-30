'use client';

import { useMemo } from 'react';

import { useT } from '@/lib/i18n/client';
import { CHAT_FACETS } from '@/lib/shared/metrics-filter';
import {
  chatCards,
  chatCharts,
  chatTables,
} from '@/lib/shared/metrics-views/chats';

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
import { RecentErrors } from './recent-errors';
import { RecentRatings } from './recent-ratings';

/** How the assistant's replies went: how many there were, which failed or were
 * withheld, and what people thought of them. */
export function ChatsPage(input: MetricsPageInput) {
  const { organizationId, scope, search, onSearch } = input;
  const { t } = useT('metrics');
  const words = useMetricsWords();
  const query = readArgsOf(organizationId, scope, CHAT_FACETS);
  const chats = useFilteredMetrics('metrics/queries:getChats', query);
  const { data } = chats;
  const { data: options } = useMetricsOptions(organizationId, scope);
  const names = useMetricsNames(options);
  const charts = useMemo(() => chatCharts(words, data), [words, data]);
  const tables = useMemo(
    () => chatTables(words, data, names),
    [words, data, names],
  );
  return (
    <MetricsPage
      {...input}
      title={t('groups.chats')}
      facets={CHAT_FACETS}
      reads={[chats]}
      sections={['chats']}
    >
      <MetricCards cards={chatCards(words, data)} />
      <MetricsChart
        title={t('chats.chart.title')}
        range={scope.range}
        views={charts}
        search={search}
        onSearch={onSearch}
      />
      <MetricsBreakdown
        title={t('chats.tabs.title')}
        tables={tables}
        isLoading={chats.isLoading}
        search={search}
        onSearch={onSearch}
      />
      {/* Side by side once the column holds both: the column, not the window,
          which the rail and the settings panel share. */}
      <div className="@container">
        <div className="grid gap-6 @4xl:grid-cols-5">
          <div className="min-w-0 @4xl:col-span-3">
            <RecentRatings query={query} />
          </div>
          <div className="min-w-0 @4xl:col-span-2">
            <RecentErrors errors={data?.recentErrors ?? []} />
          </div>
        </div>
      </div>
    </MetricsPage>
  );
}
