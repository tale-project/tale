import { bucketPoints, utcDay } from '@tale/ui/metrics/metrics-range';

import {
  CHAT_ASSISTANT_SLUG,
  IMPROVE_AGENT_SLUG,
  isAutomationSubject,
  isDirectApiSlug,
  isEmbeddingSlug,
  isSyntheticAgentSlug,
  isTranscriptionSlug,
  isTtsSlug,
  TITLE_AGENT_SLUG,
  USAGE_SOURCES,
} from '../constants/usage.ts';
import type { MetricsFacet, MetricsFilter } from '../metrics-filter.ts';
import type {
  OrgUsageMetrics,
  UsageApiKeyIdentity,
  UsageFigures,
  UsagePoint,
  UsagePrices,
  UsageProjectRow,
  UsageTeamRow,
} from '../usage-metrics.ts';
import {
  changeFrom,
  narrowedToOne,
  tableView,
  type FigureColumn,
  type MetricsCard,
  type MetricsChartView,
  type MetricsNames,
  type MetricsTableRow,
  type MetricsTableView,
  type MetricsWords,
} from './types.ts';

const NO_USAGE: UsageFigures = {
  requests: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  tokens: 0,
  costCents: 0,
  listCostCents: 0,
};

type Named = Omit<MetricsTableRow, 'share' | 'cells'>;

/** What a source is called: the part of the product that asked, by the name
 * the product gives it. Usage from before sources were recorded has none. */
export function sourceName(
  { t }: Pick<MetricsWords, 't'>,
  source: string | null,
): string {
  const known = USAGE_SOURCES.find((entry) => entry === source);
  return known === undefined
    ? (source ?? t('sources.unknown'))
    : t(`sources.${known}`);
}

export function teamName(
  { t }: Pick<MetricsWords, 't'>,
  { teamId, name }: Pick<UsageTeamRow, 'teamId' | 'name'>,
): string {
  if (name !== null) return name;
  return teamId === null ? t('usage.tabs.team.none') : t('filter.gone.team');
}

export function projectName(
  { t }: Pick<MetricsWords, 't'>,
  { projectId, name }: Pick<UsageProjectRow, 'projectId' | 'name'>,
): string {
  if (name !== null) return name;
  return projectId === null
    ? t('usage.tabs.project.none')
    : t('filter.gone.project');
}

/** What a slug is called that is no project agent's: Tale's own assistant, the
 * work Tale does itself, and calls without an assistant. An automation's name
 * and a slug nothing knows stand as they are. */
export function assistantName(
  { t }: Pick<MetricsWords, 't'>,
  slug: string,
): string {
  if (slug === CHAT_ASSISTANT_SLUG) return t('usage.assistants.chat');
  if (slug === TITLE_AGENT_SLUG) return t('usage.assistants.titles');
  if (slug === IMPROVE_AGENT_SLUG) return t('usage.assistants.inbox');
  if (isDirectApiSlug(slug)) return t('usage.assistants.api');
  if (isTranscriptionSlug(slug)) return t('usage.assistants.transcription');
  if (isTtsSlug(slug)) return t('usage.assistants.voice');
  if (isEmbeddingSlug(slug)) return t('usage.assistants.knowledge');
  return slug;
}

/** Whose an API key that is no person's is, as its row's second line. */
function keyDetail({ t }: MetricsWords, key: UsageApiKeyIdentity): string {
  switch (key.kind) {
    case 'team':
      return t('usage.keys.team', { name: key.teamName ?? '—' });
    case 'project':
      return t('usage.keys.project', { name: key.projectName ?? '—' });
    case 'organization':
      return t('usage.keys.organization');
  }
}

/** What a row is ranked and drawn by: its worth at OpenRouter's prices, the
 * one figure that compares work on a subscription with metered work, or its
 * cost where there is no such price. */
export function usageWorth(figures: UsageFigures): number {
  return Math.max(figures.listCostCents, figures.costCents);
}

/** What was used and what it cost, on the usage page and on a project's. */
export function costCards(
  { t, format }: MetricsWords,
  now: UsageFigures = NO_USAGE,
  before?: UsageFigures,
): [tokens: MetricsCard, cost: MetricsCard, listCost: MetricsCard] {
  return [
    {
      id: 'tokens',
      label: t('usage.cards.tokens'),
      value: format.count(now.tokens),
      detail: t('usage.cards.tokensDetail', {
        input: format.compact(now.inputTokens),
        output: format.compact(now.outputTokens),
      }),
      change: changeFrom(now.tokens, before?.tokens, format.count),
    },
    {
      id: 'cost',
      label: t('usage.cards.cost'),
      hint: t('usage.cards.costHint'),
      value: format.cost(now.costCents),
      change: changeFrom(now.costCents, before?.costCents, format.cost, {
        better: 'less',
      }),
    },
    {
      id: 'listCost',
      label: t('usage.cards.listCost'),
      hint: t('usage.cards.listCostHint'),
      value: format.cost(now.listCostCents),
      change: changeFrom(now.listCostCents, before?.listCostCents, format.cost),
    },
  ];
}

export function usageCards(
  words: MetricsWords,
  data: OrgUsageMetrics | undefined,
): MetricsCard[] {
  const { t, format } = words;
  const now = data?.summary ?? { ...NO_USAGE, activeUsers: 0 };
  const before = data?.previous;
  const cachedShare = (figures: UsageFigures) =>
    figures.inputTokens === 0
      ? null
      : figures.cachedInputTokens / figures.inputTokens;
  const [tokens, cost, listCost] = costCards(words, now, before);
  const onSubscriptions = data?.summary.subscriptionListCostCents ?? 0;
  return [
    tokens,
    cost,
    {
      ...listCost,
      ...(onSubscriptions > 0
        ? {
            detail: t('usage.cards.subscriptionDetail', {
              cost: format.cost(onSubscriptions),
            }),
          }
        : {}),
    },
    {
      id: 'requests',
      label: t('usage.cards.requests'),
      value: format.count(now.requests),
      change: changeFrom(now.requests, before?.requests, format.count),
    },
    {
      id: 'cached',
      label: t('usage.cards.cached'),
      hint: t('usage.cards.cachedHint'),
      value: format.share(now.cachedInputTokens, now.inputTokens),
      change: changeFrom(
        cachedShare(now),
        before === undefined ? undefined : cachedShare(before),
        format.rate,
        { share: true, better: 'more' },
      ),
    },
    {
      id: 'people',
      label: t('usage.cards.people'),
      hint: t('usage.cards.peopleHint'),
      value: format.count(now.activeUsers),
      change: changeFrom(now.activeUsers, before?.activeUsers, format.count),
    },
  ];
}

/** What the usage chart can show: tokens by their price, cost, and requests. */
export function usageCharts(
  { t, format }: MetricsWords,
  series: readonly UsagePoint[],
): readonly [
  tokens: MetricsChartView,
  cost: MetricsChartView,
  requests: MetricsChartView,
] {
  const bars: MetricsChartView['bars'] = (granularity) =>
    bucketPoints(series, granularity).map((point) => ({
      day: point.day,
      // The two parts of the input cost different prices, so they are two
      // parts of the bar.
      newInput: point.inputTokens - point.cachedInputTokens,
      cachedInput: point.cachedInputTokens,
      output: point.outputTokens,
      cost: point.costCents,
      listCost: point.listCostCents,
      requests: point.requests,
    }));
  const empty = {
    title: t('usage.empty.title'),
    description: t('usage.empty.description'),
  };
  return [
    {
      value: 'tokens',
      label: t('usage.show.tokens'),
      bars,
      empty,
      whole: true,
      format: format.count,
      series: [
        {
          key: 'newInput',
          label: t('usage.chart.newInput'),
          tone: 'primary',
          stackId: 'tokens',
        },
        {
          key: 'cachedInput',
          label: t('usage.chart.cachedInput'),
          tone: 'neutral',
          stackId: 'tokens',
        },
        {
          key: 'output',
          label: t('usage.chart.output'),
          tone: 'success',
          stackId: 'tokens',
        },
      ],
    },
    {
      value: 'cost',
      label: t('usage.show.cost'),
      bars,
      empty,
      format: format.cost,
      axis: format.cost,
      series: [
        { key: 'cost', label: t('usage.cards.cost'), tone: 'warning' },
        { key: 'listCost', label: t('usage.cards.listCost'), tone: 'primary' },
      ],
    },
    {
      value: 'requests',
      label: t('usage.show.requests'),
      bars,
      empty,
      whole: true,
      format: format.count,
      series: [
        { key: 'requests', label: t('usage.show.requests'), tone: 'primary' },
      ],
    },
  ];
}

/** The figures every usage table ends in, so a token and a cent are counted,
 * named and set the same way in each of them, the most telling first. */
export function usageColumns<Row>(
  { t, format }: MetricsWords,
  figuresOf: (row: Row) => UsageFigures,
): FigureColumn<Row>[] {
  const column = (
    id: string,
    header: string,
    value: (figures: UsageFigures) => number,
    width: number,
    text: (value: number) => string = format.count,
  ): FigureColumn<Row> => ({
    id,
    header,
    width,
    sortBy: (row) => value(figuresOf(row)),
    text: (row) => text(value(figuresOf(row))),
  });
  return [
    column('tokens', t('usage.columns.tokens'), (row) => row.tokens, 128),
    column(
      'cost',
      t('usage.columns.cost'),
      (row) => row.costCents,
      104,
      format.cost,
    ),
    column(
      'listCost',
      t('usage.columns.listCost'),
      (row) => row.listCostCents,
      112,
      format.cost,
    ),
    column('requests', t('usage.columns.requests'), (row) => row.requests, 104),
    column('input', t('usage.columns.input'), (row) => row.inputTokens, 124),
    column(
      'cached',
      t('usage.columns.cached'),
      (row) => row.cachedInputTokens,
      124,
    ),
    column('output', t('usage.columns.output'), (row) => row.outputTokens, 116),
  ];
}

const itself = <Row extends UsageFigures>(row: Row): UsageFigures => row;

/** The same usage by team, project, person, provider, model, source and
 * assistant. */
export function usageTables(
  words: MetricsWords,
  data: OrgUsageMetrics | undefined,
  { filter, names }: { filter: MetricsFilter; names: MetricsNames },
): MetricsTableView[] {
  const { t, format } = words;
  const empty = {
    title: t('usage.empty.title'),
    description: t('usage.empty.description'),
  };
  const table = <Row extends UsageFigures>(
    facet: MetricsFacet,
    rows: readonly Row[],
    describe: (row: Row) => Named,
    note?: string,
  ): MetricsTableView[] =>
    // Narrowed to one team, a table of teams would list that one and the
    // others its people are in too; the same for a project. A source has its
    // agent runtimes to tell apart.
    narrowedToOne(filter, facet) && facet !== 'source'
      ? []
      : [
          tableView({
            value: facet,
            label: t(`usage.tabs.${facet}.label`),
            nameHeader: t(`usage.tabs.${facet}.name`),
            rows,
            describe,
            weight: usageWorth,
            columns: usageColumns(words, itself<Row>),
            empty,
            ...(note === undefined ? {} : { note }),
          }),
        ];
  const voices = data?.voiceModels ?? [];
  return [
    ...table(
      'team',
      data?.teams ?? [],
      (row) => ({
        id: row.teamId ?? '',
        name: teamName(words, row),
        ...(row.teamId === null ? {} : { narrows: { team: row.teamId } }),
      }),
      t('usage.tabs.team.note'),
    ),
    ...table(
      'project',
      data?.projects ?? [],
      (row) => ({
        id: row.projectId ?? '',
        name: projectName(words, row),
        ...(row.projectId === null
          ? {}
          : { narrows: { project: row.projectId } }),
      }),
      t('usage.tabs.project.note'),
    ),
    ...table(
      'person',
      data?.people ?? [],
      (row) => ({
        id: row.userId,
        name: isAutomationSubject(row.userId)
          ? t('usage.tabs.person.automations')
          : row.displayName,
        narrows: { person: row.userId },
        ...(row.apiKey === undefined
          ? {}
          : { detail: keyDetail(words, row.apiKey) }),
      }),
      t('usage.tabs.person.note'),
    ),
    ...table('provider', data?.providers ?? [], (row) => ({
      id: row.provider,
      name: names.provider(row.provider),
      narrows: { provider: row.provider },
    })),
    ...table('model', data?.models ?? [], (row) => ({
      id: `${row.provider}\n${row.model}`,
      name: row.model,
      detail: names.provider(row.provider),
      narrows: { model: row.model },
    })),
    ...table(
      'source',
      data?.sources ?? [],
      (row) => ({
        id: `${row.source ?? ''}\n${row.runtime ?? ''}`,
        name: sourceName(words, row.source),
        ...(row.runtime === null ? {} : { detail: names.runtime(row.runtime) }),
        // A row is a source on a runtime: narrowing to it sets both.
        ...(row.source === null
          ? {}
          : {
              narrows: {
                source: row.source,
                runtime: row.runtime ?? undefined,
              },
            }),
      }),
      t('usage.tabs.source.note'),
    ),
    ...table('agent', data?.assistants ?? [], (row) => ({
      id: row.agentSlug,
      name: row.displayName ?? assistantName(words, row.agentSlug),
      ...(isSyntheticAgentSlug(row.agentSlug)
        ? {}
        : { narrows: { agent: row.agentSlug } }),
    })),
    // The models that read aloud are counted in characters, not tokens.
    ...(voices.length === 0
      ? []
      : [
          tableView({
            value: 'voice',
            label: t('usage.tabs.voice.label'),
            nameHeader: t('usage.tabs.model.name'),
            rows: voices,
            describe: (row) => ({
              id: `${row.provider}\n${row.model}`,
              name: row.model,
              detail: names.provider(row.provider),
              narrows: { model: row.model },
            }),
            weight: (row) => row.characters,
            columns: [
              {
                id: 'characters',
                header: t('usage.columns.characters'),
                width: 128,
                sortBy: (row) => row.characters,
                text: (row) => format.count(row.characters),
              },
              {
                id: 'cost',
                header: t('usage.columns.cost'),
                sortBy: (row) => row.costCents,
                text: (row) => format.cost(row.costCents),
              },
              {
                id: 'requests',
                header: t('usage.columns.requests'),
                sortBy: (row) => row.requests,
                text: (row) => format.count(row.requests),
              },
            ],
            empty,
          }),
        ]),
  ];
}

/** What the figures leave out or count themselves, since when the newer
 * measures are recorded, and what a day is: every line only when there is
 * something to say. */
export function usageNotes(
  { t, format }: MetricsWords,
  { summary, olderUsage }: Pick<OrgUsageMetrics, 'summary' | 'olderUsage'>,
): string[] {
  return [
    ...(summary.unpricedTokens > 0
      ? [
          t('usage.notes.unpriced', {
            tokens: format.count(summary.unpricedTokens),
          }),
        ]
      : []),
    ...(summary.estimatedTokens > 0
      ? [
          t('usage.notes.estimated', {
            tokens: format.count(summary.estimatedTokens),
          }),
        ]
      : []),
    ...(olderUsage === undefined
      ? []
      : [
          olderUsage.detailedSince === null
            ? t('usage.notes.olderOnly')
            : t('usage.notes.older', {
                date: format.day(olderUsage.detailedSince),
              }),
        ]),
    t('usage.notes.days'),
  ];
}

/** How old the prices behind the OpenRouter figures are. */
export function priceNote(
  { t, format }: MetricsWords,
  prices: UsagePrices,
): string {
  return [
    prices.capturedAt === null
      ? t('usage.prices.none')
      : t('usage.prices.asOf', {
          date: format.day(utcDay(Date.parse(prices.capturedAt))),
        }),
    // A deployment that must not call out is not failing to.
    ...(prices.automatic
      ? prices.failed
        ? [t('usage.prices.failed')]
        : []
      : [t('usage.prices.off')]),
  ].join(' ');
}
