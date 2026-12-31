import { bucketPoints } from '@tale/ui/metrics/metrics-range';

import type { ChatFigures, ChatMetrics } from '../chat-metrics.ts';
import {
  changeFrom,
  tableView,
  type MetricsCard,
  type MetricsChartView,
  type MetricsEmpty,
  type MetricsNames,
  type MetricsTableRow,
  type MetricsTableView,
  type MetricsWords,
} from './types.ts';
import { assistantName } from './usage.ts';

const NO_CHATS: ChatFigures = {
  replies: 0,
  failed: 0,
  blocked: 0,
  helpful: 0,
  notHelpful: 0,
};

const ratings = (figures: ChatFigures): number =>
  figures.helpful + figures.notHelpful;

/** The share of the ratings that were a thumbs up; `null` without any. */
function helpfulShare(figures: ChatFigures | undefined): number | null {
  return figures === undefined || ratings(figures) === 0
    ? null
    : figures.helpful / ratings(figures);
}

function failedShare(figures: ChatFigures): number | null {
  return figures.replies === 0 ? null : figures.failed / figures.replies;
}

function helpfulCard(
  { t, format }: MetricsWords,
  now: ChatFigures = NO_CHATS,
  before?: ChatFigures,
): MetricsCard {
  return {
    id: 'helpful',
    label: t('chats.cards.helpful'),
    hint: t('chats.cards.helpfulHint'),
    value: format.rate(helpfulShare(now)),
    detail: t('chats.cards.ofRatings', {
      count: format.count(now.helpful),
      total: format.count(ratings(now)),
    }),
    change: changeFrom(
      helpfulShare(now),
      before === undefined ? undefined : helpfulShare(before),
      format.rate,
      { share: true, better: 'more' },
    ),
  };
}

export function chatCards(
  words: MetricsWords,
  data: ChatMetrics | undefined,
): MetricsCard[] {
  const { t, format } = words;
  const now = data?.summary ?? NO_CHATS;
  const before = data?.previous;
  const guardrails = data?.guardrails;
  return [
    {
      id: 'replies',
      label: t('chats.cards.replies'),
      value: format.count(now.replies),
      change: changeFrom(now.replies, before?.replies, format.count),
    },
    {
      id: 'failed',
      label: t('chats.cards.failed'),
      value: format.rate(failedShare(now)),
      detail: t('chats.cards.ofReplies', {
        count: format.count(now.failed),
        total: format.count(now.replies),
      }),
      change: changeFrom(
        failedShare(now),
        before === undefined ? undefined : failedShare(before),
        format.rate,
        { share: true, better: 'less' },
      ),
    },
    helpfulCard(words, now, before),
    {
      id: 'guardrails',
      label: t('chats.cards.guardrails'),
      hint: t('chats.cards.guardrailsHint'),
      ...(guardrails === null
        ? { value: '—', detail: t('chats.cards.guardrailsNotFiltered') }
        : {
            value: format.count(guardrails?.total ?? 0),
            detail: t('chats.cards.guardrailsDetail', {
              blocked: format.count(guardrails?.blocked ?? 0),
            }),
            change: changeFrom(
              guardrails?.total ?? 0,
              guardrails?.previousTotal,
              format.count,
            ),
          }),
    },
  ];
}

/** What the chats chart can show: how replies ended, how people rated them
 * and, unless the page is narrowed to a provider, what the guardrails saw. */
export function chatCharts(
  { t, format }: MetricsWords,
  data: Pick<ChatMetrics, 'series' | 'guardrails'> | undefined,
): readonly [MetricsChartView, ...MetricsChartView[]] {
  const series = data?.series ?? [];
  const counts = { format: format.count, whole: true };
  const replies: MetricsChartView = {
    ...counts,
    value: 'replies',
    label: t('chats.show.replies'),
    empty: {
      title: t('chats.empty.title'),
      description: t('chats.empty.description'),
    },
    bars: (granularity) =>
      bucketPoints(series, granularity).map((point) => ({
        day: point.day,
        // A failed or withheld reply is a reply too: the rest of the bar is
        // what went well, and the bar as a whole is every reply.
        ok: Math.max(0, point.replies - point.failed - point.blocked),
        failed: point.failed,
        blocked: point.blocked,
      })),
    series: [
      {
        key: 'ok',
        label: t('chats.chart.ok'),
        tone: 'success',
        stackId: 'replies',
      },
      {
        key: 'failed',
        label: t('chats.chart.failed'),
        tone: 'failure',
        stackId: 'replies',
      },
      {
        key: 'blocked',
        label: t('chats.chart.blocked'),
        tone: 'warning',
        stackId: 'replies',
      },
    ],
  };
  const rated: MetricsChartView = {
    ...counts,
    value: 'ratings',
    label: t('chats.show.ratings'),
    empty: {
      title: t('chats.ratings.emptyTitle'),
      description: t('chats.ratings.emptyDescription'),
    },
    bars: (granularity) =>
      bucketPoints(series, granularity).map(({ day, helpful, notHelpful }) => ({
        day,
        helpful,
        notHelpful,
      })),
    series: [
      {
        key: 'helpful',
        label: t('chats.chart.helpful'),
        tone: 'success',
        stackId: 'ratings',
      },
      {
        key: 'notHelpful',
        label: t('chats.chart.notHelpful'),
        tone: 'failure',
        stackId: 'ratings',
      },
    ],
  };
  const events = data?.guardrails?.series;
  if (events === undefined) return [replies, rated];
  return [
    replies,
    rated,
    {
      ...counts,
      value: 'guardrails',
      label: t('chats.show.guardrails'),
      empty: {
        title: t('chats.guardrails.emptyTitle'),
        description: t('chats.guardrails.emptyDescription'),
      },
      bars: (granularity) => bucketPoints(events, granularity),
      series: [
        {
          key: 'detected',
          label: t('chats.chart.detected'),
          tone: 'primary',
          stackId: 'events',
        },
        {
          key: 'blocked',
          label: t('chats.chart.withheld'),
          tone: 'warning',
          stackId: 'events',
        },
        {
          key: 'errors',
          label: t('chats.chart.filterErrors'),
          tone: 'failure',
          stackId: 'events',
        },
      ],
    },
  ];
}

/** Replies by assistant and model, and what failed, was caught and was
 * compared. */
export function chatTables(
  words: MetricsWords,
  data: ChatMetrics | undefined,
  names: MetricsNames,
): [MetricsTableView, ...MetricsTableView[]] {
  const { t, named, format } = words;
  const replies = <Row extends ChatFigures>(
    value: 'assistants' | 'models',
    nameHeader: string,
    rows: readonly Row[],
    describe: (row: Row) => Omit<MetricsTableRow, 'share' | 'cells'>,
  ) =>
    tableView({
      value,
      label: t(`chats.tabs.${value}`),
      nameHeader,
      rows,
      describe,
      weight: (row) => row.replies,
      columns: [
        {
          id: 'replies',
          header: t('chats.columns.replies'),
          sortBy: (row) => row.replies,
          text: (row) => format.count(row.replies),
        },
        {
          id: 'failed',
          header: t('chats.columns.failed'),
          sortBy: (row) => failedShare(row) ?? 0,
          text: (row) => format.rate(failedShare(row)),
        },
        {
          id: 'helpful',
          header: t('chats.columns.helpful'),
          // Without a rating there is no share: it sorts below the lowest one.
          sortBy: (row) => helpfulShare(row) ?? -1,
          text: (row) => format.rate(helpfulShare(row)),
        },
        {
          id: 'ratings',
          header: t('chats.columns.ratings'),
          sortBy: ratings,
          text: (row) => format.count(ratings(row)),
        },
        {
          id: 'blocked',
          header: t('chats.columns.blocked'),
          sortBy: (row) => (row.replies === 0 ? 0 : row.blocked / row.replies),
          text: (row) => format.share(row.blocked, row.replies),
        },
      ],
      empty: {
        title: t('chats.empty.title'),
        description: t('chats.empty.description'),
      },
    });
  /** Something counted, by what it was. */
  const counted = (
    value: 'errors' | 'guardrails',
    headers: { name: string; count: string },
    rows: readonly { id: string; name: string; count: number }[],
    empty: MetricsEmpty,
  ) => {
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    return tableView({
      value,
      label: t(`chats.tabs.${value}`),
      nameHeader: headers.name,
      rows,
      describe: ({ id, name }) => ({ id, name }),
      weight: (row) => row.count,
      columns: [
        {
          id: 'count',
          header: headers.count,
          sortBy: (row) => row.count,
          text: (row) => format.count(row.count),
        },
        {
          id: 'share',
          header: t('table.share'),
          sortBy: (row) => row.count,
          text: (row) => format.share(row.count, total),
        },
      ],
      empty,
    });
  };
  return [
    replies(
      'assistants',
      t('chats.columns.assistant'),
      data?.assistants ?? [],
      (row) => ({
        id: row.agent ?? '',
        name:
          row.displayName ??
          (row.agent === null
            ? t('sources.unknown')
            : assistantName(words, row.agent)),
        ...(row.agent === null ? {} : { narrows: { agent: row.agent } }),
      }),
    ),
    replies('models', t('chats.columns.model'), data?.models ?? [], (row) => ({
      id: `${row.provider}\n${row.model}`,
      name: row.model,
      narrows: { model: row.model },
      ...(row.provider === '' ? {} : { detail: names.provider(row.provider) }),
    })),
    counted(
      'errors',
      { name: t('chats.columns.error'), count: t('chats.columns.replies') },
      (data?.errors ?? []).map(({ code, count }) => ({
        id: code,
        name: t(`chats.errors.${code}`),
        count,
      })),
      {
        title: t('chats.recentErrors.emptyTitle'),
        description: t('chats.recentErrors.emptyDescription'),
      },
    ),
    ...(data?.guardrails === null
      ? []
      : [
          counted(
            'guardrails',
            {
              name: t('chats.columns.guardrail'),
              count: t('chats.columns.events'),
            },
            // What the guardrails did, and which of them did it, in one list.
            (data?.guardrails.events ?? []).map(({ filter, kind, count }) => ({
              id: `${filter}\n${kind}`,
              name: t('chats.guardrailEvent', {
                guardrail: named('guardrail', filter),
                event: named('guardrailEvent', kind),
              }),
              count,
            })),
            {
              title: t('chats.guardrails.emptyTitle'),
              description: t('chats.guardrails.emptyDescription'),
            },
          ),
        ]),
    tableView({
      value: 'comparisons',
      label: t('chats.tabs.comparisons'),
      nameHeader: t('chats.comparisons.pair'),
      rows: data?.comparisons.matchups ?? [],
      describe: (row) => ({
        id: `${row.modelLeft}\n${row.modelRight}`,
        name: row.modelLeft,
        detail: row.modelRight,
      }),
      columns: [
        {
          id: 'score',
          header: t('chats.comparisons.score'),
          text: (row) =>
            `${format.count(row.leftWins)} : ${format.count(row.rightWins)}`,
        },
        {
          id: 'ties',
          header: t('chats.comparisons.ties'),
          sortBy: (row) => row.ties,
          text: (row) => format.count(row.ties),
        },
        {
          id: 'bothBad',
          header: t('chats.comparisons.bothBad'),
          sortBy: (row) => row.bothBad,
          text: (row) => format.count(row.bothBad),
        },
        {
          id: 'total',
          header: t('chats.comparisons.total'),
          sortBy: (row) => row.total,
          text: (row) => format.count(row.total),
        },
      ],
      note: [
        t('chats.comparisons.note'),
        // Two copies of one model compare nothing.
        ...((data?.comparisons.sameModel ?? 0) > 0
          ? [
              t('chats.comparisons.sameModel', {
                count: format.count(data?.comparisons.sameModel ?? 0),
              }),
            ]
          : []),
      ].join(' '),
      empty: {
        title: t('chats.comparisons.emptyTitle'),
        description: t('chats.comparisons.emptyDescription'),
      },
    }),
  ];
}
