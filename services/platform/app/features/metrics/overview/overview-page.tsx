'use client';

import {
  MetricsRanking,
  type MetricsRankingItem,
} from '@tale/ui/metrics/metrics-ranking';
import { StatCardGrid } from '@tale/ui/stat-card-grid';
import { Link } from '@tanstack/react-router';
import { useMemo, type ReactNode } from 'react';

import { useT } from '@/lib/i18n/client';
import {
  AGENT_RUN_FACETS,
  CHAT_FACETS,
  narrowsBeyond,
  PROJECT_FACETS,
  USAGE_FACETS,
} from '@/lib/shared/metrics-filter';
import {
  overviewCards,
  troublesOf,
  type OverviewData,
} from '@/lib/shared/metrics-views/overview';
import {
  projectName,
  teamName,
  usageCharts,
  usageWorth,
} from '@/lib/shared/metrics-views/usage';
import type { UsageFigures } from '@/lib/shared/usage-metrics';

import { MetricCard } from '../components/metric-card';
import { MetricsChart } from '../components/metrics-chart';
import { MetricsPage, type MetricsPageInput } from '../components/metrics-page';
import {
  readArgsOf,
  useFilteredMetrics,
  useMetricsOptions,
  useProjectListMetrics,
} from '../hooks/queries';
import { useMetricsNames, useMetricsWords } from '../hooks/use-metrics-words';
import { Attention } from './attention';

const TOP = 5;
const TROUBLES = 6;

/**
 * Everything at a glance: one card per question the other pages answer in
 * full, the usage over time, who and what used most, and what went wrong. It
 * reads what those pages read, so opening one of them from here is instant.
 */
export function OverviewPage(input: MetricsPageInput) {
  const { organizationId, scope, search, onSearch } = input;
  const { t } = useT('metrics');
  const words = useMetricsWords();
  const usage = useFilteredMetrics(
    'metrics/queries:getUsage',
    readArgsOf(organizationId, scope, USAGE_FACETS),
  );
  const chats = useFilteredMetrics(
    'metrics/queries:getChats',
    readArgsOf(organizationId, scope, CHAT_FACETS),
  );
  const runs = useFilteredMetrics(
    'metrics/queries:getRuns',
    readArgsOf(organizationId, scope, AGENT_RUN_FACETS),
  );
  const projects = useProjectListMetrics(organizationId, scope);
  const { data: options } = useMetricsOptions(organizationId, scope);
  const names = useMetricsNames(options);

  const { filter } = scope;
  const shows = {
    chats: !narrowsBeyond(filter, CHAT_FACETS),
    runs: !narrowsBeyond(filter, AGENT_RUN_FACETS),
    projects: !narrowsBeyond(filter, PROJECT_FACETS),
  };
  const data: OverviewData = {
    usage: usage.data,
    chats: shows.chats ? chats.data : null,
    runs: shows.runs ? runs.data : null,
    projects: shows.projects ? projects.data : null,
  };
  const charts = useMemo(() => {
    const [tokens, cost] = usageCharts(words, usage.data?.series ?? []);
    return [tokens, cost] as const;
  }, [words, usage.data]);

  const ranking = <Row extends UsageFigures>(
    rows: readonly Row[] | undefined,
    nameOf: (row: Row) => string,
  ): MetricsRankingItem[] =>
    (rows ?? []).slice(0, TOP).map((row, index) => ({
      key: `${index}-${nameOf(row)}`,
      label: nameOf(row),
      value: usageWorth(row),
      text: words.format.cost(usageWorth(row)),
    }));
  const panel = (by: 'team' | 'project' | 'provider' | 'model') => {
    const items = {
      team: () => ranking(data.usage?.teams, (row) => teamName(words, row)),
      project: () =>
        ranking(data.usage?.projects, (row) => projectName(words, row)),
      provider: () =>
        ranking(data.usage?.providers, (row) => names.provider(row.provider)),
      model: () => ranking(data.usage?.models, (row) => row.model),
    }[by]();
    return (
      <Panel
        title={t(`overview.top.${by}`)}
        organizationId={organizationId}
        by={by}
      >
        <MetricsRanking items={items} empty={t('usage.empty.description')} />
      </Panel>
    );
  };

  return (
    <MetricsPage
      {...input}
      title={t('groups.overview')}
      facets={USAGE_FACETS}
      reads={[
        usage,
        ...(shows.chats ? [chats] : []),
        ...(shows.runs ? [runs] : []),
        ...(shows.projects ? [projects] : []),
      ]}
      sections={['usage', 'chats', 'runs', 'projects']}
    >
      <StatCardGrid cols={4}>
        {overviewCards(words, data).map(({ page, ...card }) => (
          <MetricCard
            key={card.id}
            {...card}
            page={{ organizationId, name: page }}
          />
        ))}
      </StatCardGrid>

      <MetricsChart
        title={t('usage.chart.title')}
        range={scope.range}
        views={charts}
        search={search}
        onSearch={onSearch}
      />

      <div className="@container">
        <div className="grid gap-4 @2xl:grid-cols-2">
          {panel('team')}
          {panel('project')}
          {panel('provider')}
          {shows.chats || shows.runs ? (
            <section className="border-border flex min-w-0 flex-col gap-4 rounded-lg border p-4">
              <h3 className="text-foreground text-sm font-semibold">
                {t('overview.attention.title')}
              </h3>
              <Attention
                organizationId={organizationId}
                troubles={troublesOf(words, data, TROUBLES)}
              />
            </section>
          ) : (
            panel('model')
          )}
        </div>
      </div>
      <p className="text-muted-foreground text-xs">{t('overview.top.note')}</p>
    </MetricsPage>
  );
}

/** A short ranking with the way to its whole table. */
function Panel({
  title,
  organizationId,
  by,
  children,
}: {
  title: string;
  organizationId: string;
  by: string;
  children: ReactNode;
}) {
  const { t } = useT('metrics');
  return (
    <section className="border-border flex min-w-0 flex-col gap-4 rounded-lg border p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-foreground min-w-0 truncate text-sm font-semibold">
          {title}
        </h3>
        <Link
          to="/dashboard/$id/settings/metrics/usage"
          params={{ id: organizationId }}
          search={{ by }}
          aria-label={t('overview.top.allOf', { title })}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring shrink-0 rounded-sm text-xs hover:underline focus-visible:ring-2 focus-visible:outline-none"
        >
          {t('overview.top.all')}
        </Link>
      </div>
      {children}
    </section>
  );
}
