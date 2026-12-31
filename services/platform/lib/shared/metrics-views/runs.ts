import {
  bucketPoints,
  utcDay,
  type MetricsGranularity,
} from '@tale/ui/metrics/metrics-range';

import {
  successShare,
  type AgentRunMetrics,
  type AutomationRunMetrics,
  type RunFigures,
  type RunMetrics,
  type RunPoint,
} from '../run-metrics.ts';
import {
  changeFrom,
  tableView,
  type MetricsCard,
  type MetricsChartView,
  type MetricsNames,
  type MetricsSeries,
  type MetricsTableRow,
  type MetricsTableView,
  type MetricsWords,
} from './types.ts';

const NO_RUNS: RunFigures = {
  runs: 0,
  succeeded: 0,
  failed: 0,
  timedOut: 0,
  cancelled: 0,
};

/** Runs that are not over: at work, or waiting for something. */
function openRuns(figures: RunFigures): number {
  return (
    figures.runs -
    figures.succeeded -
    figures.failed -
    figures.timedOut -
    figures.cancelled
  );
}

function runsCard(
  { t, format }: MetricsWords,
  now: RunFigures,
  before: RunFigures | undefined,
): MetricsCard {
  return {
    id: 'runs',
    label: t('runs.cards.runs'),
    value: format.count(now.runs),
    change: changeFrom(now.runs, before?.runs, format.count),
  };
}

function successCard(
  { t, format }: MetricsWords,
  now: RunFigures,
  before: RunFigures | undefined,
): MetricsCard {
  return {
    id: 'success',
    label: t('runs.cards.success'),
    hint: t('runs.cards.successHint'),
    value: format.rate(successShare(now)),
    change: changeFrom(
      successShare(now),
      before === undefined ? undefined : successShare(before),
      format.rate,
      { share: true, better: 'more' },
    ),
  };
}

/** How the agents' turns went. */
export function agentRunCards(
  words: MetricsWords,
  data: AgentRunMetrics | undefined,
): MetricsCard[] {
  const { t, format } = words;
  const now = data?.summary ?? {
    ...NO_RUNS,
    resumed: 0,
    medianMs: null,
    p95Ms: null,
  };
  const before = data?.previous;
  return [
    {
      ...runsCard(words, now, before),
      ...(now.resumed > 0
        ? {
            detail: t('runs.cards.resumed', {
              count: format.count(now.resumed),
            }),
          }
        : {}),
    },
    {
      ...successCard(words, now, before),
      detail: t('runs.cards.failedDetail', {
        failed: format.count(now.failed),
      }),
    },
    {
      id: 'timedOut',
      label: t('runs.cards.timedOut'),
      hint: t('runs.cards.timedOutHint'),
      value: format.count(now.timedOut),
      detail: t('runs.cards.cancelledDetail', {
        cancelled: format.count(now.cancelled),
      }),
      change: changeFrom(now.timedOut, before?.timedOut, format.count, {
        better: 'less',
      }),
    },
    {
      id: 'median',
      label: t('runs.cards.median'),
      hint: t('runs.cards.medianHint'),
      value: format.duration(now.medianMs),
      ...(now.p95Ms === null
        ? {}
        : {
            detail: t('runs.cards.p95Detail', {
              duration: format.duration(now.p95Ms),
            }),
          }),
      change: changeFrom(now.medianMs, before?.medianMs, format.duration, {
        better: 'less',
      }),
    },
  ];
}

/** How the automations' runs went. */
export function automationRunCards(
  words: MetricsWords,
  data: AutomationRunMetrics | undefined,
): MetricsCard[] {
  const { t, format } = words;
  const now = data?.summary ?? { ...NO_RUNS, averageMs: null };
  const before = data?.previous;
  const open = openRuns(now);
  return [
    {
      ...runsCard(words, now, before),
      ...(open > 0
        ? { detail: t('runs.cards.open', { count: format.count(open) }) }
        : {}),
    },
    successCard(words, now, before),
    {
      id: 'failed',
      label: t('runs.cards.failed'),
      value: format.count(now.failed),
      detail: t('runs.cards.cancelledDetail', {
        cancelled: format.count(now.cancelled),
      }),
      change: changeFrom(now.failed, before?.failed, format.count, {
        better: 'less',
      }),
    },
    {
      id: 'average',
      label: t('runs.cards.average'),
      value: format.duration(now.averageMs),
      change: changeFrom(now.averageMs, before?.averageMs, format.duration, {
        better: 'less',
      }),
    },
  ];
}

/** How the runs of a day ended. An automation's run has no time limit, so its
 * chart has no part for one. */
function runChart(
  { t, format }: MetricsWords,
  value: 'agents' | 'automations',
  points: readonly RunPoint[],
): MetricsChartView {
  const limited = value === 'agents';
  const part = (
    key: string,
    label: string,
    tone: MetricsSeries['tone'],
  ): MetricsSeries => ({ key, label, tone, stackId: 'runs' });
  return {
    value,
    label: t(`runs.show.${value}`),
    whole: true,
    format: format.count,
    bars: (granularity: MetricsGranularity) =>
      bucketPoints(points, granularity).map((point) => ({
        day: point.day,
        succeeded: point.succeeded,
        failed: point.failed,
        timedOut: point.timedOut,
        other: point.cancelled + openRuns(point),
      })),
    series: [
      part('succeeded', t('runs.outcomes.succeeded'), 'success'),
      part('failed', t('runs.outcomes.failed'), 'failure'),
      ...(limited
        ? [part('timedOut', t('runs.outcomes.timedOut'), 'warning')]
        : []),
      part(
        'other',
        limited
          ? t('runs.outcomes.cancelled')
          : t('runs.outcomes.cancelledOrOpen'),
        'neutral',
      ),
    ],
    empty: {
      title: t('runs.empty.title'),
      description: t('runs.empty.description'),
    },
  };
}

/** The agents' runs, and the automations' unless the page is narrowed to
 * something a run of theirs has none of. */
export function runCharts(
  words: MetricsWords,
  data: RunMetrics | undefined,
): readonly [MetricsChartView, ...MetricsChartView[]] {
  return [
    runChart(words, 'agents', data?.agents.series ?? []),
    ...(data?.automations === null
      ? []
      : [runChart(words, 'automations', data?.automations.series ?? [])]),
  ];
}

/** Runs by agent, agent runtime and automation: how many, how they went, how
 * long they took. */
export function runTables(
  words: MetricsWords,
  data: RunMetrics | undefined,
  names: MetricsNames,
): [MetricsTableView, ...MetricsTableView[]] {
  const { t, format } = words;
  const table = <Row extends RunFigures & { lastRunAt?: number }>(
    value: 'agents' | 'runtimes' | 'automations',
    nameHeader: string,
    rows: readonly Row[],
    describe: (row: Row) => Omit<MetricsTableRow, 'share' | 'cells'>,
    duration: { header: string; of: (row: Row) => number | null },
  ) =>
    tableView({
      value,
      label: t(`runs.tabs.${value}`),
      nameHeader,
      rows,
      describe,
      weight: (row) => row.runs,
      columns: [
        {
          id: 'runs',
          header: t('runs.columns.runs'),
          width: 96,
          sortBy: (row) => row.runs,
          text: (row) => format.count(row.runs),
        },
        {
          id: 'success',
          header: t('runs.columns.success'),
          sortBy: (row) => successShare(row) ?? -1,
          text: (row) => format.rate(successShare(row)),
        },
        {
          id: 'failed',
          header: t('runs.columns.failed'),
          sortBy: (row) => row.failed,
          text: (row) => format.count(row.failed),
        },
        ...(value === 'automations'
          ? []
          : [
              {
                id: 'timedOut',
                header: t('runs.columns.timedOut'),
                sortBy: (row: Row) => row.timedOut,
                text: (row: Row) => format.count(row.timedOut),
              },
            ]),
        {
          id: 'duration',
          header: duration.header,
          width: 128,
          sortBy: (row) => duration.of(row) ?? -1,
          text: (row) => format.duration(duration.of(row)),
        },
        ...(value === 'runtimes'
          ? []
          : [
              {
                id: 'last',
                header: t('runs.columns.last'),
                width: 128,
                sortBy: (row: Row) => row.lastRunAt ?? 0,
                text: (row: Row) =>
                  row.lastRunAt === undefined
                    ? '—'
                    : format.day(utcDay(row.lastRunAt)),
              },
            ]),
      ],
      empty: {
        title: t('runs.empty.title'),
        description: t('runs.empty.description'),
      },
    });
  const typical = {
    header: t('runs.columns.median'),
    of: (row: { medianMs: number | null }) => row.medianMs,
  };
  return [
    table(
      'agents',
      t('runs.columns.agent'),
      data?.agents.agents ?? [],
      (row) => ({
        id: `${String(row.automation)}\n${row.agent ?? ''}`,
        name: row.displayName ?? row.agent ?? t('sources.unknown'),
        detail: row.automation
          ? t('runs.columns.inAutomation')
          : t('runs.columns.onTasks'),
        ...(row.agent === null ? {} : { narrows: { agent: row.agent } }),
      }),
      typical,
    ),
    table(
      'runtimes',
      t('runs.columns.runtime'),
      data?.agents.runtimes ?? [],
      (row) => ({
        id: row.runtime ?? '',
        name:
          row.runtime === null
            ? t('sources.unknown')
            : names.runtime(row.runtime),
        ...(row.runtime === null ? {} : { narrows: { runtime: row.runtime } }),
      }),
      typical,
    ),
    ...(data?.automations === null
      ? []
      : [
          table(
            'automations',
            t('runs.columns.automation'),
            data?.automations.automations ?? [],
            (row) => ({ id: row.name, name: row.name, automation: row.name }),
            {
              header: t('runs.columns.average'),
              of: (row) => row.averageMs,
            },
          ),
        ]),
  ];
}
