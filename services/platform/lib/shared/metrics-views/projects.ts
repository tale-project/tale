import { bucketOf, bucketPoints } from '@tale/ui/metrics/metrics-range';

import {
  averageCycleMs,
  interventionShare,
  type DeliveryFigures,
  type ProjectDay,
  type ProjectFigures,
  type ProjectListMetrics,
  type ProjectMetrics,
} from '../project-metrics.ts';
import {
  changeFrom,
  tableView,
  type MetricsCard,
  type MetricsChartView,
  type MetricsTableView,
  type MetricsWords,
} from './types.ts';
import { costCards, usageCharts, usageColumns } from './usage.ts';

const NO_WORK: ProjectFigures = {
  created: 0,
  completed: 0,
  completedByAgents: 0,
  cancelled: 0,
  cycleMs: 0,
  cycleCount: 0,
  agentRuns: 0,
  agentRunsFailed: 0,
  reviewsPassed: 0,
  changesRequested: 0,
  questions: 0,
};

const HOUR_MS = 60 * 60 * 1000;

/** What was finished and filed, how fast, and what agents did of it. */
export function deliveryCards(
  { t, format }: MetricsWords,
  now: DeliveryFigures = NO_WORK,
  before?: DeliveryFigures,
): [
  completed: MetricsCard,
  created: MetricsCard,
  cycle: MetricsCard,
  agentRuns: MetricsCard,
] {
  return [
    {
      id: 'completed',
      label: t('projects.cards.completed'),
      value: format.count(now.completed),
      detail: t('projects.cards.completedDetail', {
        count: format.count(now.completedByAgents),
      }),
      change: changeFrom(now.completed, before?.completed, format.count, {
        better: 'more',
      }),
    },
    {
      id: 'created',
      label: t('projects.cards.created'),
      value: format.count(now.created),
      change: changeFrom(now.created, before?.created, format.count),
    },
    {
      id: 'cycle',
      label: t('projects.cards.cycle'),
      hint: t('projects.cards.cycleHint'),
      value: format.duration(averageCycleMs(now)),
      change: changeFrom(
        averageCycleMs(now),
        before === undefined ? undefined : averageCycleMs(before),
        format.duration,
        { better: 'less' },
      ),
    },
    {
      id: 'agentRuns',
      label: t('projects.cards.agentRuns'),
      value: format.count(now.agentRuns),
      detail: t('runs.cards.failedDetail', {
        failed: format.count(now.agentRunsFailed),
      }),
      change: changeFrom(now.agentRuns, before?.agentRuns, format.count),
    },
  ];
}

/** One project: its delivery, how often people had to step in, and what it
 * used of AI. */
export function projectCards(
  words: MetricsWords,
  data: ProjectMetrics | undefined,
): MetricsCard[] {
  const { t, format } = words;
  const now = data?.summary ?? NO_WORK;
  return [
    ...deliveryCards(words, now, data?.previous),
    {
      id: 'intervention',
      label: t('projects.cards.intervention'),
      hint: t('projects.cards.interventionHint'),
      value: format.rate(interventionShare(now)),
      detail: t('projects.cards.interventionDetail', {
        changes: format.count(now.changesRequested),
        questions: format.count(now.questions),
      }),
      change: changeFrom(
        interventionShare(now),
        data === undefined ? undefined : interventionShare(data.previous),
        format.rate,
        { share: true, better: 'less' },
      ),
    },
    ...costCards(words, data?.usage.current, data?.usage.previous),
  ];
}

/** Tasks filed and finished. */
export function deliveryChart(
  { t, format }: MetricsWords,
  series: ProjectListMetrics['series'],
): MetricsChartView {
  return {
    value: 'tasks',
    label: t('projects.show.tasks'),
    whole: true,
    format: format.count,
    bars: (granularity) =>
      bucketPoints(series, granularity).map(({ day, created, completed }) => ({
        day,
        created,
        completed,
      })),
    series: [
      { key: 'created', label: t('projects.chart.created'), tone: 'primary' },
      {
        key: 'completed',
        label: t('projects.chart.completed'),
        tone: 'success',
      },
    ],
    empty: {
      title: t('projects.empty.title'),
      description: t('projects.empty.description'),
    },
  };
}

const OPEN_STATUSES = [
  ['backlog', 'first'],
  ['todo', 'second'],
  ['in_progress', 'third'],
  ['in_review', 'fourth'],
] as const;

/** One project over time: its tasks, its board, how long tasks took, and what
 * it used of AI. */
export function projectCharts(
  words: MetricsWords,
  data: ProjectMetrics | undefined,
): readonly [MetricsChartView, ...MetricsChartView[]] {
  const { t, named, format } = words;
  const series = data?.series ?? [];
  const [tokens] = usageCharts(words, data?.usage.series ?? []);
  return [
    deliveryChart(words, series),
    {
      value: 'board',
      label: t('projects.show.board'),
      shape: 'area',
      whole: true,
      format: format.count,
      // A bar of several days shows the board as its last day ended: a level
      // does not add up.
      bars: (granularity) => {
        const lastDays = new Map<string, ProjectDay>();
        for (const day of series) {
          lastDays.set(bucketOf(day.day, granularity), day);
        }
        return [...lastDays].map(([day, { open }]) => ({ day, ...open }));
      },
      series: OPEN_STATUSES.map(([status, tone]) => ({
        key: status,
        label: named('taskStatus', status),
        tone,
        stackId: 'open',
      })),
      empty: {
        title: t('projects.empty.title'),
        description: t('projects.empty.board'),
      },
    },
    {
      value: 'cycle',
      label: t('projects.show.cycle'),
      shape: 'line',
      format: (hours) => format.duration(hours * HOUR_MS),
      axis: format.hours,
      // An average, so it is worked out per bar, and one in which nothing was
      // finished is a gap.
      bars: (granularity) =>
        bucketPoints(series, granularity).map((point) => {
          const average = averageCycleMs(point);
          return {
            day: point.day,
            hours: average === null ? null : average / HOUR_MS,
          };
        }),
      series: [
        { key: 'hours', label: t('projects.cards.cycle'), tone: 'primary' },
      ],
      empty: {
        title: t('projects.empty.title'),
        description: t('projects.empty.cycle'),
      },
    },
    { ...tokens, label: t('projects.show.usage') },
  ];
}

/** Every project side by side. */
export function projectTable(
  words: MetricsWords,
  data: ProjectListMetrics | undefined,
): MetricsTableView {
  const { t, format } = words;
  const [tokens, cost, listCost] = usageColumns(
    words,
    (row: ProjectListMetrics['projects'][number]) => row.usage,
  );
  return tableView({
    value: 'projects',
    label: t('projects.list.title'),
    nameHeader: t('projects.columns.project'),
    rows: data?.projects ?? [],
    describe: (row) => ({
      id: row.projectId,
      name: row.name,
      narrows: { project: row.projectId },
      ...(row.archived ? { detail: t('projects.archived') } : {}),
    }),
    weight: (row) => row.completed,
    columns: [
      {
        id: 'completed',
        header: t('projects.columns.completed'),
        sortBy: (row) => row.completed,
        text: (row) => format.count(row.completed),
      },
      {
        id: 'byAgents',
        header: t('projects.columns.byAgents'),
        sortBy: (row) =>
          row.completed === 0 ? -1 : row.completedByAgents / row.completed,
        text: (row) => format.share(row.completedByAgents, row.completed),
      },
      {
        id: 'cycle',
        header: t('projects.columns.cycle'),
        width: 124,
        sortBy: (row) => averageCycleMs(row) ?? -1,
        text: (row) => format.duration(averageCycleMs(row)),
      },
      ...[tokens, cost, listCost].filter((column) => column !== undefined),
      {
        id: 'created',
        header: t('projects.columns.created'),
        sortBy: (row) => row.created,
        text: (row) => format.count(row.created),
      },
      {
        id: 'agentRuns',
        header: t('projects.columns.agentRuns'),
        sortBy: (row) => row.agentRuns,
        text: (row) => format.count(row.agentRuns),
      },
    ],
    empty: {
      title: t('projects.none.title'),
      description: t('projects.none.description'),
    },
  });
}
